#!/usr/bin/env node
// Read-only reachability measurement for Pi's cache warming, run before any `arm` roll.
//
// Question it answers: could the Pi session that owns this branch ever have reached
// `CacheWarmer.refresh()` -> `decide()`, which is the only path that asks the gate in
// extensions/cache-warm-policy.ts and the only thing that creates .pi/cache-warm/?
//
// Constants from the shipped package (pi-ai/dist/cache-warming.js, read 2026-11-30):
//   getCacheWarmingDelayMs(ttl) = max(1, floor(min(ttl*0.9, ttl - 10_000)))   -> 1620 s at ttl 1800
//   CACHE_WARMING_MAX_IDLE_AGE_MS = 30 min   CACHE_WARMING_MAX_AGE_MS = 60 min
// Pi re-arms on every model request: `CacheWarmer.start()` opens with `this.clearRun()`
// (cache-warmer.js:57) and sdk.js:269 calls it for every session request, so the decision
// timer is armed from the *last request start*, and it must survive to +delayMs.
//
// Usage: node hack/cache-warm-reachability.mjs [--ttl 1800] [--session <idFragment>] [--gaps]
// `--ttl 1200` models rooter's recommended short lifetime (warm at 18 min).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const ttlSec = Number(arg("ttl", 1800));
const onlySession = arg("session", "");
const showGaps = argv.includes("--gaps");
const delayMs = Math.max(1, Math.floor(Math.min(ttlSec * 1000 * 0.9, ttlSec * 1000 - 10_000)));
const root = "/root/.pi/agent/sessions";

const load = (file) => {
  const entries = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = Date.parse(entry.timestamp ?? "");
    if (!Number.isFinite(ts)) continue;
    const key = entry.type === "message" ? `msg:${entry.message?.role}` : entry.type;
    entries.push({ ts, key, entry });
  }
  return entries;
};

const sessions = [];
for (const dir of readdirSync(root)) {
  if (dir.startsWith("--tmp-")) continue; // vitest fixtures, not real sessions
  for (const file of readdirSync(join(root, dir))) {
    if (!file.endsWith(".jsonl")) continue;
    const id = file.slice(25, 61);
    if (onlySession && !id.includes(onlySession)) continue;
    const entries = load(join(root, dir, file));
    let lastAssistant = null;
    let turns = 0;
    let reachable = 0;
    let maxTurnMs = 0;
    const gaps = [];
    for (const e of entries) {
      if (e.key === "msg:user") {
        if (lastAssistant !== null) {
          const span = e.ts - lastAssistant.ts;
          if (span >= delayMs) gaps.push({ at: lastAssistant.ts, span, entries: entries.filter((x) => x.ts > lastAssistant.ts && x.ts < e.ts) });
        }
        lastAssistant = e;
      } else if (e.key === "msg:assistant") {
        turns++;
        if (lastAssistant !== null) {
          const turnMs = e.ts - lastAssistant.ts;
          if (turnMs > maxTurnMs) maxTurnMs = turnMs;
          // NOT diagnostic on its own: a turn contains many model requests and each one
          // re-arms from its own start, so a long turn only reaches the timer if a single
          // request ran that long. Read the idle intervals, not this counter.
          if (turnMs >= delayMs) reachable++;
        }
        lastAssistant = e;
      }
    }
    if (turns) sessions.push({ id, dir, turns, reachable, maxTurnMs, gaps });
  }
}

sessions.sort((a, b) => b.turns - a.turns);
const sum = (f) => sessions.reduce((n, s) => n + f(s), 0);
console.log(`ttl ${ttlSec} s -> decision timer armed ${Math.round(delayMs / 1000)} s after the last request start`);
console.log(`sessions ${sessions.length}  turns ${sum((s) => s.turns)}`);
console.log(`turns spanning >= the delay (non-diagnostic, see note above): ${sum((s) => s.reachable)}`);
console.log(`request-free intervals >= ${Math.round(delayMs / 1000)} s: ${sum((s) => s.gaps.length)} (a live armed process across such an interval would have written a row)`);
console.log("");
for (const s of sessions.slice(0, 10)) {
  console.log(`${s.id} turns=${s.turns} turnsOverDelay=${s.reachable} maxTurn=${(s.maxTurnMs / 60000).toFixed(1)} min idleIntervals=${s.gaps.length}`);
}

if (showGaps) {
  for (const s of sessions) {
    for (const g of s.gaps) {
      const kinds = {};
      for (const x of g.entries) kinds[x.key] = (kinds[x.key] ?? 0) + 1;
      const resumed = g.entries.some((x) => x.entry.customType === "auto-resume");
      console.log(
        `${s.id} ${new Date(g.at).toISOString().slice(0, 16)} idle=${(g.span / 60000).toFixed(0)}min` +
          ` compaction=${kinds.compaction ?? 0} assistantInside=${kinds["msg:assistant"] ?? 0}` +
          `${resumed ? " ENDED-BY-RESUME" : ""}`,
      );
    }
  }
}
