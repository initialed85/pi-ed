#!/usr/bin/env node
/**
 * Join idle-compaction events with the next call on the same session, and bucket the gap against the retention
 * rungs rooter actually measures: hot tier warm 18.7-22.3 min (cold by 30.9), an SSD-backed re-read that still
 * hits at 52.8 min, aged out at 59.4 min.
 *
 * "47.7 minutes" is retired and appears nowhere in this file's boundaries. It is two real numbers colliding, neither
 * of which is a cache lifetime: pi-bot's median first_content_ms of cold calls is 47.7 SECONDS, and rooter's
 * synthetic probe fired 47.8 minutes after the previous probe (10:35:25.776Z -> 11:23:13.721Z). A probe-to-probe
 * interval says when rooter next fired, not how long an entry lived. Whether the crossover sits at 52.8 or in the
 * 22-35 bracket is a live disagreement about one prefix, and it is rooter's call to settle.
 *
 * Read-only: it reads `.pi/telemetry/events.jsonl` (rooter's ring, harvested by telemetry-harvest.mjs), every
 * pod's `.pi/idle-compaction/log.jsonl` (rows stamp `at`, not `ts`) and every pod's `.pi/rooter-route/log.jsonl`
 * (the only place a full sessionId appears, so it is how a pod is matched to a rooter `key` prefix).
 *
 * Statuses are never filtered. 499 is a client closing the stream, not a failed call - every server-side 499 pairs
 * with a client row stamped 200 - and a closed stream still leaves the cache entry it started. Dropping them changes
 * the answer, so they are reported as their own aggregate.
 *
 * Cache accounting stays split by provenance:
 *   sushi   - carries prompt_tokens_computed / prefill_ms / cache_hit_rate. Measured.
 *   strata  - carries only cached_tokens. Hit rate is computed as cached/prompt and labelled derived, because
 *             nothing in that rung reports what it actually recomputed.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const WORKSPACE = process.env.WORKSPACE_ROOT ?? "/workspace";
const LARGE_PREFIX_TOKENS = 20_000; // "large prefix" for this read
const MUTATION_TOKENS = 5_000; // a prompt_tokens jump this big counts as prefix mutation
const BAND = { low: 52.8, high: 59.4 }; // rooter's published sushi bracket: SSD hit at 52.8, aged out at 59.4
// rooter/docs/sushi-prefix-lifetime-probe.md, "Where the crossover sits": hot tier warm at 18.7-22.3 min at lookup
// (cold by 30.9), an SSD-backed re-read that still hits at 52.8 min on the same 57k prefix, and the same prefix
// aged out at 59.4 min. Those are the boundaries the fleet actually has a measurement for.
//
// 47.7 used to be the low end here and is gone, because it was never a measurement. pi-bot traced it: their own
// median first_content_ms of cold calls, 47.7 SECONDS, quoted 30 minutes before it reappeared as 47.7 MINUTES at the
// bottom of a retention band. `grep 47.7 /workspace/rooter/docs/` returns nothing. A unit slip travelled into a
// scheduled read's brief, then into a graph edge ("ladder tightened the large-prefix retention low end to 47.7
// minutes", valid 00:00Z -> 12:52:43Z, id 0886408e-9b80-4fec-9fc9-420bf4c4239f, closed) and then into a bucket
// boundary nobody questioned. The live bracket in the graph is 22-35 min (id 98b6af9c-8da1-408b-a84f-209aaafd9432,
// recorded 12:56:01Z); which one gets published is rooter's call, so the second table below is printed against both.
const CROSSOVER = [
  ["<= 22 min (rooter: hot tier warm)", (g) => g <= 22],
  ["22-35 min (graph: live Sushi Bracket)", (g) => g > 22 && g <= 35],
  ["35-52.8 min (hot cold, SSD second life)", (g) => g > 35 && g <= 52.8],
  ["52.8-59.4 min (SSD hit to aged out)", (g) => g > 52.8 && g <= 59.4],
  ["> 59.4 min (aged out)", (g) => g > 59.4],
];
const BUCKETS = [
  ["< 15 min", (g) => g < 15],
  ["15-30 min", (g) => g >= 15 && g < 30],
  [`30-${BAND.low} min (hot cold, SSD second life)`, (g) => g >= 30 && g < BAND.low],
  [`${BAND.low}-${BAND.high} min (the bracket)`, (g) => g >= BAND.low && g <= BAND.high],
  ["> 59.4 min (past the band)", (g) => g > BAND.high],
];

function rows(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

// rooter's synthetic probe traffic lives in the same ring: key `h:probe-sush`, prompt_tokens 57,166 on every row,
// which is the exact prefix rooter/docs/sushi-prefix-lifetime-probe.md measures. It is a harness, not a session, and
// three of its four rows are the largest cold calls in the file, so it has to be out of any fleet statistic.
// The predicate matters: the key is `h:probe-sush`, so key.startsWith("probe") matches nothing and .includes("probe")
// catches all four rows.
const isProbe = (e) => typeof e.key === "string" && e.key.includes("probe");
const rawEvents = rows(join(ROOT, ".pi/telemetry/events.jsonl"));
const probeRows = rawEvents.filter(isProbe);
const events = rawEvents
  .filter((r) => typeof r.ts === "string" && Number.isFinite(Date.parse(r.ts)) && !isProbe(r))
  .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));

const pods = readdirSync(WORKSPACE, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(WORKSPACE, d.name, ".pi/rooter-route/log.jsonl")))
  .map((d) => d.name);

// pod -> full sessionIds, from that pod's own route log (rooter only ever reports a `key` prefix)
const sessionToPod = new Map();
for (const pod of pods) {
  for (const r of rows(join(WORKSPACE, pod, ".pi/rooter-route/log.jsonl"))) {
    const id = r.sessionId ?? r.session;
    if (typeof id === "string") sessionToPod.set(id.slice(0, 10), pod);
  }
}

const compactions = [];
for (const pod of pods) {
  for (const r of rows(join(WORKSPACE, pod, ".pi/idle-compaction/log.jsonl"))) {
    if (r.kind !== "compact" && r.kind !== "compacted") continue;
    const at = Date.parse(r.at ?? r.ts ?? "");
    if (!Number.isFinite(at)) continue;
    compactions.push({ pod, at: r.at, ms: at, trigger: r.trigger, freed: r.freed, tokensBefore: r.tokensBefore });
  }
}

const bySession = new Map();
for (const e of events) {
  const s = (e.key ?? "").replace(/^h:/, "");
  if (!s) continue;
  (bySession.get(s) ?? bySession.set(s, []).get(s)).push(e);
}

function hit(e) {
  // provenance split: sushi reports what it recomputed, strata does not
  if (e.backend === "sushi" && Number.isFinite(e.cache_hit_rate)) {
    return { rate: e.cache_hit_rate, kind: "measured", computed: e.prompt_tokens_computed, prefill: e.prefill_ms };
  }
  const prompt = e.prompt_tokens ?? 0;
  const cached = e.cached_tokens ?? 0;
  if (prompt <= 0) return { rate: null, kind: "no prompt_tokens" };
  return { rate: cached / prompt, kind: "derived" };
}

const joins = [];
for (const c of compactions) {
  // A pod can hold several sessions in the window. The compaction belongs to the one that was live when it
  // happened, so only sessions with a request in the 60 minutes before the compaction are candidates, and the
  // join is the next call on that session.
  let best = null;
  for (const [session, list] of bySession) {
    if (sessionToPod.get(session) !== c.pod) continue;
    const i = list.findIndex((e) => Date.parse(e.ts) > c.ms);
    if (i < 0) continue;
    const prev = list[i - 1];
    if (!prev || c.ms - Date.parse(prev.ts) > 60 * 60_000) continue;
    if (!best || Date.parse(list[i].ts) < Date.parse(best.e.ts)) best = { session, list, i, e: list[i] };
  }
  if (best) {
    const { session, list, i, e } = best;
    const gap = (Date.parse(e.ts) - c.ms) / 60_000;
    const prev = list[i - 1];
    const h = hit(e);
    joins.push({
      pod: c.pod,
      session,
      trigger: c.trigger,
      gap,
      gapBucket: BUCKETS.find(([, f]) => f(gap))?.[0] ?? "?",
      status: e.status,
      backend: e.backend,
      prompt: e.prompt_tokens ?? 0,
      cached: e.cached_tokens ?? 0,
      rate: h.rate,
      rateKind: h.kind,
      computed: h.computed,
      prefill: h.prefill,
      large: (e.prompt_tokens ?? 0) >= LARGE_PREFIX_TOKENS,
      jump: prev ? (e.prompt_tokens ?? 0) - (prev.prompt_tokens ?? 0) : null,
      sincePrev: prev ? (Date.parse(e.ts) - Date.parse(prev.ts)) / 60_000 : null,
      compactFreed: c.freed,
    });
  }
}

const large = joins.filter((j) => j.large);
const agg = (list) => {
  const rated = list.filter((j) => Number.isFinite(j.rate));
  const miss = rated.filter((j) => j.rate < 0.5);
  return {
    n: list.length,
    rated: rated.length,
    meanRate: rated.length ? rated.reduce((a, j) => a + j.rate, 0) / rated.length : null,
    misses: miss.length,
    statuses: list.reduce((a, j) => ({ ...a, [j.status]: (a[j.status] ?? 0) + 1 }), {}),
  };
};

const fmt = (n) => (n === null || n === undefined ? "-" : typeof n === "number" ? n.toFixed(2) : n);
const fmt2 = (n) => (n === null || n === undefined ? "-" : n.toFixed(1));
const median = (vs) => {
  const v = vs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  // an even count averages the two middle ranks, which is where my 62.6s and pi-bot's 57.1s came apart
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const out = [];
out.push(`synthetic probe rows excluded ${probeRows.length} (key contains "probe")`);
out.push(`ts ${events[0]?.ts} -> ${events.at(-1)?.ts}`);
out.push(`compaction events ${compactions.length}  joins ${joins.length}  large-prefix joins (>= ${LARGE_PREFIX_TOKENS.toLocaleString()} prompt tokens) ${large.length}`);
out.push("");
out.push(`ALL STATUSES, large prefix. Band rooter measures: ${BAND.low}-${BAND.high} min.`);
for (const [name, fn] of BUCKETS) {
  const bucket = large.filter((j) => fn(j.gap));
  const a = agg(bucket);
  out.push(
    `  ${name.padEnd(38)} n ${String(a.n).padStart(3)}  mean hit ${fmt(a.meanRate)}  <50% hits ${String(a.misses).padStart(2)}` +
      `  status ${JSON.stringify(a.statuses)}`,
  );
}
out.push("");
out.push("By provenance (large prefix):");
for (const backend of ["sushi", "strata"]) {
  const list = large.filter((j) => j.backend === backend);
  const a = agg(list);
  const kind = backend === "sushi" ? "measured cache_hit_rate" : "derived cached/prompt";
  out.push(`  ${backend.padEnd(7)} ${kind.padEnd(24)} n ${String(a.n).padStart(3)}  mean ${fmt(a.meanRate)}  <50% ${a.misses}`);
  if (backend === "sushi") {
    const comp = list.filter((j) => Number.isFinite(j.computed));
    out.push(
      `          recomputed tokens, mean ${fmt(comp.reduce((a, j) => a + j.computed, 0) / (comp.length || 1))}` +
        ` of mean prefix ${fmt(comp.reduce((a, j) => a + j.prompt, 0) / (comp.length || 1))}` +
        `  prefill_ms mean ${fmt(comp.reduce((a, j) => a + (j.prefill ?? 0), 0) / (comp.length || 1))}`,
    );
  }
}
out.push("");
out.push("Prefix mutation vs elapsed time (large prefix, all statuses):");
const cells = {
  "mutated prefix, gap under the band": large.filter((j) => (j.jump ?? 0) >= MUTATION_TOKENS && j.gap < BAND.low),
  "mutated prefix, gap past the band": large.filter((j) => (j.jump ?? 0) >= MUTATION_TOKENS && j.gap > BAND.high),
  "same prefix, gap under the band": large.filter((j) => Math.abs(j.jump ?? 0) < MUTATION_TOKENS && j.gap < BAND.low),
  "same prefix, gap past the band": large.filter((j) => Math.abs(j.jump ?? 0) < MUTATION_TOKENS && j.gap > BAND.high),
};
for (const [k, list] of Object.entries(cells)) {
  const a = agg(list);
  out.push(`  ${k.padEnd(36)} n ${String(a.n).padStart(3)}  mean hit ${fmt(a.meanRate)}  <50% hits ${a.misses}`);
}
out.push("");
out.push("Sessions with the worst large-prefix joins, by name:");
const worst = [...large].filter((j) => Number.isFinite(j.rate)).sort((a, b) => a.rate - b.rate).slice(0, 10);
for (const j of worst) {
  out.push(
    `  ${j.pod.padEnd(10)} ${j.session.padEnd(11)} ${String(j.gap.toFixed(1)).padStart(6)} min  prompt ${String(j.prompt).padStart(6)}` +
      `  cached ${String(j.cached).padStart(6)}  hit ${fmt(j.rate)} (${j.rateKind})  ${j.backend}  status ${j.status}` +
      `  jump ${j.jump ?? "-"}  trigger ${j.trigger ?? "-"}`,
  );
}
out.push("");
out.push("Gaps between a compaction and the next call, all joins, all statuses:");
const gaps = large.map((j) => j.gap).sort((a, b) => a - b);
if (gaps.length) {
  const q = (p) => gaps[Math.min(gaps.length - 1, Math.floor(p * gaps.length))];
  out.push(`  p10 ${q(0.1).toFixed(1)}  p50 ${q(0.5).toFixed(1)}  p90 ${q(0.9).toFixed(1)}  max ${gaps.at(-1).toFixed(1)} min`);
}

// ---------------------------------------------------------------------------
// Does prefix mutation predict a miss better than elapsed time? The join above only looks at post-compaction
// calls, which cannot separate the two causes: a compaction both mutates the prefix and usually follows idle.
// So the second half uses the whole population: every large-prefix call, with (a) elapsed since that session's
// previous call and (b) whether a compaction landed between them, measured on sushi and derived on strata.
// ---------------------------------------------------------------------------
const compByPod = new Map();
for (const c of compactions) (compByPod.get(c.pod) ?? compByPod.set(c.pod, []).get(c.pod)).push(c.ms);
for (const v of compByPod.values()) v.sort((a, b) => a - b);

const population = [];
for (const [session, list] of bySession) {
  const pod = sessionToPod.get(session);
  if (!pod) continue;
  const comp = compByPod.get(pod) ?? [];
  for (let i = 1; i < list.length; i += 1) {
    const e = list[i];
    const prev = list[i - 1];
    const prompt = e.prompt_tokens ?? 0;
    if (prompt < LARGE_PREFIX_TOKENS) continue;
    const sincePrev = (Date.parse(e.ts) - Date.parse(prev.ts)) / 60_000;
    const t = Date.parse(e.ts);
    const compactionBetween = comp.some((ms) => ms > Date.parse(prev.ts) && ms <= t);
    // A different rooter boot between the two calls. This is a NOTE, not an exclusion: what resets at a rooter
    // restart is rooter's own event ring, not the prefix cache, which lives on the backend. Proof is the first
    // rows of boot 122397e7d7df after the 14:24:23Z restart - seq 1 80,789 prompt / 80,642 cached, seq 5 111,875 /
    // 111,588, seq 6 81,143 / 80,909 - three ~100% hits against a process with no history. Excluding these gaps
    // was my error and pi-bot retracted it; they are the strongest elapsed-time rows in the file.
    const crossBoot = e.id.split("/")[0] !== prev.id.split("/")[0];
    const h = hit(e);
    population.push({
      pod,
      session,
      sincePrev,
      delta: prompt - (prev.prompt_tokens ?? 0),
      compactionBetween,
      crossBoot,
      status: e.status,
      backend: e.backend,
      prompt,
      cached: e.cached_tokens ?? 0,
      rate: h.rate,
      rateKind: h.kind,
      firstContent: Number.isFinite(e.first_content_ms) ? e.first_content_ms : null,
      recomputed: prompt - (e.cached_tokens ?? 0),
    });
  }
}

const GAP_BUCKETS = [
  ["0-5 min", (g) => g < 5],
  ["5-15 min", (g) => g >= 5 && g < 15],
  ["15-30 min", (g) => g >= 15 && g < 30],
  [`30-${BAND.low} min`, (g) => g >= 30 && g < BAND.low],
  [`${BAND.low}-${BAND.high} min`, (g) => g >= BAND.low && g <= BAND.high],
  [`> ${BAND.high} min`, (g) => g > BAND.high],
];

out.push("");
out.push(`Population: every call >= ${LARGE_PREFIX_TOKENS.toLocaleString()} prompt tokens with a prior call on the same session.`
  + ` n ${population.length}, all statuses.`);
out.push("Each elapsed bucket split by whether a compaction mutated the prefix in between:");
for (const [name, fn] of GAP_BUCKETS) {
  const inBucket = population.filter((p) => fn(p.sincePrev));
  const withComp = agg(inBucket.filter((p) => p.compactionBetween));
  const without = agg(inBucket.filter((p) => !p.compactionBetween));
  out.push(
    `  ${name.padEnd(16)} total ${String(inBucket.length).padStart(4)}` +
      `  | compaction between: n ${String(withComp.n).padStart(3)} mean hit ${fmt(withComp.meanRate)}` +
      `  | no compaction: n ${String(without.n).padStart(3)} mean hit ${fmt(without.meanRate)}`,
  );
}

out.push("");
out.push("Held across compaction-mutated calls only - does elapsed time add anything on top of the mutation?");
for (const [name, fn] of GAP_BUCKETS) {
  const list = population.filter((p) => p.compactionBetween && fn(p.sincePrev));
  const a = agg(list);
  out.push(`  ${name.padEnd(16)} n ${String(a.n).padStart(3)}  mean hit ${fmt(a.meanRate)}  <50% hits ${String(a.misses).padStart(2)}`);
}
out.push("");
out.push("Same question with prefix change measured as a token delta instead of a compaction event (all large-prefix calls):");
for (const [label, fn] of [
  ["changed by <500", (d) => Math.abs(d) < 500],
  ["changed by 500-2,000", (d) => Math.abs(d) >= 500 && Math.abs(d) < 2000],
  ["changed by 2,000-10,000", (d) => Math.abs(d) >= 2000 && Math.abs(d) < 10_000],
  ["changed by >10,000", (d) => Math.abs(d) >= 10_000],
]) {
  const list = population.filter((p) => fn(p.delta));
  const a = agg(list);
  const longGap = list.filter((p) => p.sincePrev > BAND.high);
  const la = agg(longGap);
  out.push(
    `  ${label.padEnd(22)} n ${String(a.n).padStart(4)}  mean hit ${fmt(a.meanRate)}  <50% ${String(a.misses).padStart(3)}` +
      `   of which gap > ${BAND.high} min: n ${String(la.n).padStart(3)} mean hit ${fmt(la.meanRate)}`,
  );
}
out.push("");
out.push(`Population bucketed by elapsed since the session's previous call, split by rung:`);
for (const [name, fn] of GAP_BUCKETS) {
  const inBucket = population.filter((p) => fn(p.sincePrev));
  for (const [b, kind] of [["sushi", "measured"], ["strata", "derived"]]) {
    const a = agg(inBucket.filter((p) => p.backend === b));
    out.push(
      `  ${name.padEnd(16)} ${b.padEnd(7)} ${kind.padEnd(8)} n ${String(a.n).padStart(4)}  mean hit ${fmt(a.meanRate)}` +
        `  <50% ${String(a.misses).padStart(3)}  status ${JSON.stringify(a.statuses)}`,
    );
  }
}

out.push("");
out.push("Same population bucketed by rooter's live bracket instead of the superseded band the request quoted:");
for (const [name, fn] of CROSSOVER) {
  const inBucket = population.filter((p) => fn(p.sincePrev));
  const a = agg(inBucket);
  const byRung = ["sushi", "strata"]
    .map((b) => {
      const r = agg(inBucket.filter((p) => p.backend === b));
      return `${b} n${String(r.n).padStart(4)} mean ${fmt(r.meanRate)}`;
    })
    .join("  ");
  out.push(
    `  ${name.padEnd(44)} n ${String(a.n).padStart(4)}  mean hit ${fmt(a.meanRate)}` +
      `  <50% ${String(a.misses).padStart(3)}  ${byRung}`,
  );
}

out.push("");
out.push("What a miss costs across the whole population (cold = hit < 0.5, warm = hit >= 0.9, all statuses).");
out.push("first_content_ms is time to the first content token, so a 499 that closed early reports a short prefill:");
for (const [label, sel] of [
  ["cold", population.filter((p) => Number.isFinite(p.rate) && p.rate < 0.5)],
  ["warm", population.filter((p) => Number.isFinite(p.rate) && p.rate >= 0.9)],
]) {
  const secs = sel.map((p) => p.firstContent).filter(Number.isFinite).map((ms) => ms / 1000);
  const rec = sel.map((p) => p.recomputed);
  const maxSec = secs.length ? Math.max(...secs) : null;
  out.push(
    `  ${label.padEnd(5)} n ${String(sel.length).padStart(4)}  median first content ${fmt2(median(secs))}s` +
      `  mean ${fmt2(secs.length ? secs.reduce((a, b) => a + b, 0) / secs.length : null)}s` +
      `  max ${fmt2(maxSec)}s  reported ${secs.length}/${sel.length}` +
      `  median recomputed ${Math.round(median(rec) ?? 0)}  mean ${Math.round(rec.reduce((a, b) => a + b, 0) / (rec.length || 1))}`,
  );
}

out.push("");
out.push("Named sessions that held a large prefix past the band with no compaction between (xboot = a rooter restart sat in the gap):");
const survivors = population
  .filter((p) => !p.compactionBetween && p.sincePrev > BAND.high && Number.isFinite(p.rate))
  .sort((a, b) => b.sincePrev - a.sincePrev)
  .slice(0, 12);
for (const p of survivors) {
  out.push(
    `  ${p.pod.padEnd(10)} ${p.session.padEnd(11)} gap ${String(p.sincePrev.toFixed(1)).padStart(7)} min` +
      `  prompt ${String(p.prompt).padStart(6)}  cached ${String(p.cached).padStart(6)}  hit ${fmt(p.rate)} (${p.rateKind})` +
      `  ${p.backend}  status ${p.status}  delta ${p.delta}${p.crossBoot ? "  xboot" : ""}`,
  );
}
out.push("");
out.push("Named sessions that mutated and missed inside the band:");
const mutated = population
  .filter((p) => p.compactionBetween && p.sincePrev < BAND.low && Number.isFinite(p.rate) && p.rate < 0.5)
  .slice(0, 12);
for (const p of mutated) {
  out.push(
    `  ${p.pod.padEnd(10)} ${p.session.padEnd(11)} gap ${String(p.sincePrev.toFixed(1)).padStart(7)} min` +
      `  prompt ${String(p.prompt).padStart(6)}  cached ${String(p.cached).padStart(6)}  hit ${fmt(p.rate)} (${p.rateKind})` +
      `  ${p.backend}  status ${p.status}  delta ${p.delta}`,
  );
}

out.push("");
out.push("First large-prefix calls of each rooter boot, ordered by rooter's own sequence number.");
out.push("A rooter restart resets rooter's event ring, not the backend cache, so this is one instant seen three ways:");
const boots = new Map();
for (const e of events) {
  const boot = e.id.split("/")[0];
  (boots.get(boot) ?? boots.set(boot, []).get(boot)).push(e);
}
for (const [boot, list] of boots) {
  const ordered = [...list].sort((a, b) => Number(a.id.split("/")[1]) - Number(b.id.split("/")[1]));
  const big = ordered.filter((e) => (e.prompt_tokens ?? 0) >= LARGE_PREFIX_TOKENS).slice(0, 4);
  if (!big.length) continue;
  out.push(`  boot ${boot} opened ${ordered[0].ts.slice(11, 23)}Z`);
  for (const e of big) {
    const prompt = e.prompt_tokens ?? 0;
    const cached = e.cached_tokens ?? 0;
    const h = hit(e);
    out.push(
      `    seq ${String(Number(e.id.split("/")[1])).padStart(4)} ${e.ts.slice(11, 23)} ${(e.key ?? "?").padEnd(13)}` +
        `  ${String(prompt).padStart(6)} / ${String(cached).padStart(6)}  hit ${fmt(h.rate)}  recomputed ${prompt - cached}` +
        `  ${e.backend}  ${e.status}`,
    );
  }
}

// `--summary` is the mode a scheduled run uses. It appends one machine-readable row to
// .pi/retention/summary.jsonl and prints only that day's headline, so the question "is retention moving?"
// is answered by diffing lines instead of re-reading a wall of tables. It also carries the harvest's own
// freshness: rooter's ring is in memory and wiped by every deploy (rooter measured 14 m 22 s unrecoverable),
// so a harvester that died quietly is the failure mode that costs data permanently, and this is the line
// that would show it.
const SUMMARY = join(ROOT, ".pi", "retention", "summary.jsonl");
const lastEvent = events[events.length - 1];
const medNum = (xs, scale = 1) => Number(((median(xs) ?? 0) * scale).toFixed(1));
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const cold = population.filter((p) => Number.isFinite(p.rate) && p.rate < 0.5);
const warm = population.filter((p) => Number.isFinite(p.rate) && p.rate >= 0.9);
const pastBand = population.filter((p) => p.sincePrev > BAND.high);
const summary = {
  run_at: new Date().toISOString(),
  window_start: events[0]?.ts ?? null,
  window_end: lastEvent?.ts ?? null,
  harvest_gap_min: Number(((Date.now() - new Date(lastEvent?.ts ?? 0).getTime()) / 60_000).toFixed(1)),
  rows: events.length,
  probe_rows_excluded: probeRows.length,
  population: population.length,
  cold_n: cold.length,
  cold_median_recomputed: Math.round(median(cold.map((p) => p.recomputed)) ?? 0),
  cold_median_first_content_s: medNum(cold.map((p) => p.firstContent).filter(Number.isFinite), 1 / 1000),
  warm_n: warm.length,
  warm_median_recomputed: Math.round(median(warm.map((p) => p.recomputed)) ?? 0),
  warm_median_first_content_s: medNum(warm.map((p) => p.firstContent).filter(Number.isFinite), 1 / 1000),
  pairs: joins.length,
  misses_over_10k_change: population.filter((p) => (p.rate ?? 1) < 0.5 && p.delta > 10_000).length,
  past_59min_n: pastBand.length,
  past_59min_misses: pastBand.filter((p) => (p.rate ?? 1) < 0.5).length,
  mean_hit_past_59min: Number(avg(pastBand.map((p) => p.rate).filter((r) => Number.isFinite(r))).toFixed(3)),
  compactions: compactions.length,
  post_compaction_returns: population.filter((p) => p.compactionBetween).length,
  post_compaction_hits: population.filter((p) => p.compactionBetween && (p.rate ?? 0) >= 0.5).length,
};

if (process.argv.includes("--summary")) {
  mkdirSync(join(ROOT, ".pi", "retention"), { recursive: true });
  appendFileSync(SUMMARY, `${JSON.stringify(summary)}\n`, "utf8");
  const prior = readFileSync(SUMMARY, "utf8").trim().split("\n").slice(-2, -1)[0];
  const prev = prior ? JSON.parse(prior) : null;
  const moved = (k) => (prev ? `${prev[k]} -> ${summary[k]}` : summary[k]);
  console.log(
    `retention ${summary.run_at}: population ${moved("population")}  cold ${moved("cold_n")} @ ${moved("cold_median_recomputed")} tok / ${moved("cold_median_first_content_s")}s` +
      `  warm ${moved("warm_n")} @ ${moved("warm_median_recomputed")} tok / ${moved("warm_median_first_content_s")}s` +
      `  misses >10k change ${moved("misses_over_10k_change")}  past-59min ${moved("past_59min_n")} (${moved("past_59min_misses")} missed, mean hit ${moved("mean_hit_past_59min")})` +
      `  harvest gap ${moved("harvest_gap_min")} min  [${SUMMARY}]`,
  );
} else {
  console.log(out.join("\n"));
}
