/**
 * Rooter route telemetry
 *
 * Rooter exposes the backend and route decision as response headers. Pi already receives those headers,
 * but the session transcript keeps usage and does not persist the response metadata. This extension writes
 * one small JSONL row per provider response so future cache observations can join a compaction/return pair
 * on the session id and distinguish a stable binding from a spill or rebind.
 *
 * This is deliberately read-only: it does not inspect or change the request payload, send a request, change
 * cache-warm mode, or add anything to the prompt. A missing rooter header is recorded as null rather than
 * guessed; non-rooter calls remain useful as explicit non-rooter rows.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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
}

function header(headers: Record<string, string>, wanted: string): string | null {
  const direct = headers[wanted];
  if (direct !== undefined && direct !== "") return direct;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === wanted && value !== "") return value;
  }
  return null;
}

function rowFrom(event: { status: number; headers: Record<string, string> }, sessionId: string, now = new Date()): RooterRouteRow {
  return {
    ts: now.toISOString(),
    sessionId,
    status: event.status,
    backend: header(event.headers ?? {}, HEADER_BACKEND),
    requestId: header(event.headers ?? {}, HEADER_REQUEST_ID),
    route: header(event.headers ?? {}, HEADER_ROUTE),
  };
}

export default function rooterRoute(pi: ExtensionAPI): void {
  pi.on("after_provider_response", async (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const row = rowFrom(event, sessionId);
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
