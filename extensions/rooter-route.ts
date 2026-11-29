/**
 * Rooter route telemetry
 *
 * Rooter exposes the backend and route decision as response headers. Pi already receives those headers,
 * but the session transcript keeps usage and does not persist the response metadata. This extension writes
 * one small JSONL row per provider response so future cache observations can join a compaction/return pair
 * on the session id and distinguish a stable binding from a spill or rebind.
 *
 * Each row also carries `catalyst`: what opened the turn the call belongs to (`chat`, `terminal`, `peer`), read off
 * the branch. Rooter has started recording the same label for the request side - it cannot infer it, which is why
 * it asked callers to send it (`docs/usage-attribution.md`, commit `d0cd9ce`) - and `cache-warm-policy` is the one
 * that stamps it on the way out, because it owns the warm decision and is the only extension that can tell a cache
 * refresh from a turn. This file stays on the response side and records what it can see from the transcript, so the
 * two logs join on a session id without either one needing the other's memory.
 *
 * The file is deliberately read-only: it does not inspect or change the request payload, send a request,
 * change cache-warm mode, or add anything to the prompt. A missing rooter header is recorded as null rather than
 * guessed; non-rooter calls remain useful as explicit non-rooter rows.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { latestRequestCatalyst, type Catalyst, type RhythmEntry } from "../lib/cache-warm.ts";

export const ROOTER_ROUTE_LOG = join(".pi", "rooter-route", "log.jsonl");

const HEADER_BACKEND = "x-rooter-backend";
const HEADER_REQUEST_ID = "x-rooter-request-id";
const HEADER_ROUTE = "x-rooter-route";

export interface RooterRouteRow {
  ts: string;
  sessionId: string;
  status: number;
  backend: string | null;
  requestId: string | null;
  route: string | null;
  /** What opened the turn this call belongs to, or `null` when the branch says nothing readable. */
  catalyst: Catalyst | null;
}

function header(headers: Record<string, string>, wanted: string): string | null {
  const direct = headers[wanted];
  if (direct !== undefined && direct !== "") return direct;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === wanted && value !== "") return value;
  }
  return null;
}

/**
 * What opened the turn this call belongs to, read off the branch.
 *
 * This is the same question `cache-warm-policy` answers on the request side, and it is answered here rather than
 * copied from a header because a Pi response hook has the transcript in front of it. A warm that Pi sends on its own
 * economics is not distinguishable from here - Pi repeats a request down the same path and marks nothing - so a warm
 * row carries the catalyst of the turn whose prefix it protected. `cache-warm/log.jsonl` says which sessions warmed
 * and when, and that is what the join is for.
 *
 * `unknown` is recorded as null rather than as a word that would read like an answer: an unattributable turn (a
 * harness nudge, a scheduled job, a background note) is exactly the case where nobody has claimed the prefix, and
 * "no label" and "label says nobody" should stay the same honest answer in the log too.
 */
function catalystOf(entries: unknown): Catalyst | null {
  try {
    const read = latestRequestCatalyst((entries ?? []) as RhythmEntry[]);
    return read.catalyst === "unknown" ? null : read.catalyst;
  } catch {
    return null;
  }
}

function rowFrom(
  event: { status: number; headers: Record<string, string> },
  sessionId: string,
  catalyst: Catalyst | null,
  now = new Date(),
): RooterRouteRow {
  return {
    ts: now.toISOString(),
    sessionId,
    status: event.status,
    backend: header(event.headers ?? {}, HEADER_BACKEND),
    requestId: header(event.headers ?? {}, HEADER_REQUEST_ID),
    route: header(event.headers ?? {}, HEADER_ROUTE),
    catalyst,
  };
}

export default function rooterRoute(pi: ExtensionAPI): void {
  pi.on("after_provider_response", async (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const row = rowFrom(event, sessionId, catalystOf(ctx.sessionManager.getBranch()));
    const path = join(ctx.cwd, ROOTER_ROUTE_LOG);
    try {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, `${JSON.stringify(row)}\n`, "utf8");
    } catch {
      // Telemetry must never turn a successful provider response into a failed turn.
    }
  });
}

/** Exported for focused tests; it has no runtime side effects. */
export const rooterRouteRow = rowFrom;
