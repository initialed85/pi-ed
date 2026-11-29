#!/usr/bin/env node
/**
 * Durable harvest of rooter's per-call event ring into this workspace.
 *
 * Why this exists: rooter's event ring is in memory and is wiped by every roll of the deployment - a
 * docs-only push rebuilds the image and gitops rolls it within ~3 minutes (rooter measured 515 -> 78 rows
 * and `boot_id eb484c9b9713 -> 2e8eb5623ac6` on 29 Nov 09:48:30Z). A cursor carried across that boundary is
 * dead: rooter answers 200 with an empty page and echoes the requested cursor back, which reads as "no new
 * events" forever. So the analysis window is only as good as the harvesting that ran before the wipe.
 *
 * Guards, both reported rather than silent:
 *   gap          - boot_id changed since the last read: re-read the fresh ring with no cursor.
 *   cursor_reset - stored cursor is greater than `available` (unsatisfiable against a short ring): re-read from 0.
 * Rows are deduped on `id` (`<boot_id>/<n>`, so the dedup key is already segment-scoped) and the seen set is
 * cleared at a gap. `dropped_total` is recorded on every read: it is the count of rows rooter lost before this
 * harvester reached them, which is the honest bound on any gap in the dataset.
 *
 * Read-only against rooter. Writes only under .pi/telemetry/.
 */

import { mkdir, readFile, appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = join(ROOT, ".pi", "telemetry");
const EVENTS_FILE = join(DIR, "events.jsonl");
const STATE_FILE = join(DIR, "state.json");
const MODELS_FILE = process.env.PI_ROOTER_MODELS ?? "/root/.pi/agent/models.json";
const ORIGIN = process.env.ROOTER_ORIGIN ?? "https://rooter.dev.initialed85.cc";
const PAGE_LIMIT = 500;

function fail(message) {
  console.error(`harvest: ${message}`);
  process.exitCode = 1;
}

async function readKey() {
  const raw = await readFile(MODELS_FILE, "utf8");
  const key = JSON.parse(raw)?.providers?.rooter?.apiKey;
  if (!key) throw new Error(`${MODELS_FILE} declares no providers.rooter.apiKey`);
  return key;
}

async function readState() {
  try {
    const s = JSON.parse(await readFile(STATE_FILE, "utf8"));
    if (Array.isArray(s.seenIds) === false) s.seenIds = [];
    return s;
  } catch {
    return { bootId: null, cursor: 0, seenIds: [], pulled: 0, gaps: 0, cursorResets: 0, droppedTotal: 0 };
  }
}

async function main() {
  const key = await readKey();
  const state = await readState();
  const events = [];
  const notes = [];

  let bootId = state.bootId;
  let cursor = Number.isInteger(state.cursor) ? state.cursor : 0;
  const seen = new Set(state.seenIds);
  let firstRead = true;
  let pageDropped = null;
  let restarted = false;

  for (let page = 0; page < 20; page += 1) {
    const url = `${ORIGIN}/rooter/events?limit=${PAGE_LIMIT}${cursor > 0 ? `&cursor=${cursor}` : ""}`;
    const res = await fetch(url, { headers: { authorization: `Bearer ${key}` } });
    if (!res.ok) {
      fail(`rooter events ${res.status} ${res.statusText} (cursor ${cursor})`);
      return;
    }
    const body = await res.json();
    const currentBoot = body.boot_id ?? null;

    if (firstRead) {
      if (bootId && currentBoot && bootId !== currentBoot) {
        notes.push(`gap: boot ${bootId} -> ${currentBoot}, re-reading without a cursor`);
        cursor = 0;
        restarted = true;
        seen.clear();
        state.gaps = (state.gaps ?? 0) + 1;
      } else if (cursor > (body.available ?? 0)) {
        notes.push(`cursor_reset: stored cursor ${cursor} > available ${body.available}, re-reading from 0`);
        cursor = 0;
        restarted = true;
        state.cursorResets = (state.cursorResets ?? 0) + 1;
      }
      bootId = currentBoot;
      firstRead = false;
    }

    if (Number.isInteger(body.dropped_total)) pageDropped = body.dropped_total;
    const rows = body.events ?? [];
    for (const row of rows) {
      const id = row?.id;
      if (typeof id !== "string" || seen.has(id)) continue;
      seen.add(id);
      events.push(row);
    }

    const next = Number.isInteger(body.cursor) ? body.cursor : cursor;
    // A cursor reset is discovered *after* the page that proved it dead, and that page is legitimately empty -
    // rooter answers 200 with nothing and echoes the stale cursor back. Breaking on it is how the harvester
    // silently stops appending: on 29 Nov it read the dead page, reset to 0, then broke on `rows.length <
    // PAGE_LIMIT` with 0 rows and never re-read the fresh ring (885 rows kept, 684 missed). So a page that
    // triggered a reset is re-fetched from the new cursor instead of ending the run.
    if (restarted) {
      restarted = false;
      continue;
    }
    // A page that returns nothing after a full ring means the cursor is spent; stop rather than spin.
    if (rows.length === 0 || next <= cursor) {
      cursor = Math.max(cursor, next);
      break;
    }
    cursor = next;
    if (rows.length < PAGE_LIMIT) break;
  }

  await mkdir(DIR, { recursive: true });
  if (events.length > 0) {
    await appendFile(EVENTS_FILE, events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  }

  // rooter's own count of rows it lost before any consumer reached them. The delta since the previous read is
  // the honest bound on rows this harvester can never recover, so it is reported rather than swallowed.
  const droppedSeen = Math.max(state.droppedTotalSeen ?? 0, pageDropped ?? 0);
  const droppedDelta = Math.max(0, (pageDropped ?? state.droppedTotalSeen ?? 0) - (state.droppedTotalSeen ?? 0));

  const next = {
    bootId,
    cursor,
    seenIds: [...seen].slice(-4000),
    pulled: (state.pulled ?? 0) + events.length,
    gaps: state.gaps ?? 0,
    cursorResets: state.cursorResets ?? 0,
    droppedTotalSeen: droppedSeen,
    droppedDelta,
    updatedAt: new Date().toISOString(),
  };
  const { writeFile, rename } = await import("node:fs/promises");
  await writeFile(`${STATE_FILE}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
  await rename(`${STATE_FILE}.tmp`, STATE_FILE);

  console.log(
    `harvest: appended ${events.length} (boot ${next.bootId ?? "unknown"} cursor ${next.cursor} ` +
      `pulled total ${next.pulled} gaps ${next.gaps} cursor_resets ${next.cursorResets} ` +
      `dropped_seen ${droppedSeen} dropped_delta ${droppedDelta})`,
  );
  for (const n of notes) console.log(`harvest: ${n}`);
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
