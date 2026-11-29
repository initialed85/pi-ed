#!/usr/bin/env node
// Windows whose ask deadline is start + getCacheWarmingDelayMs(ttl).
//   ttl = model.promptCache.short = 1800 s  (fleet models.json, `auto`)
//   delay = min(ttl*0.9, ttl-10_000)        = 1620 s  -> the ask
//   MAX_IDLE_WARMING_AGE_MS = 30*60_000               -> the run dies here
//   refreshDeadlineAt = nextWarmAt + (ttl - delay)/2  -> +90 s
// A gap shorter than the delay is uninformative (no ask was ever due).
import { readFileSync, existsSync, readdirSync } from "node:fs";

const TTL = 1800_000;
const DELAY = Math.max(1, Math.floor(Math.min(TTL * 0.9, TTL - 10_000)));
const IDLE_DEATH = 30 * 60_000;
const GAP = 180_000;
const SINCE = Date.parse("2026-11-29T14:33:00Z");
const NOW = Date.now();
const hhmmss = (t) => new Date(t).toISOString().slice(11, 19);

function rows(path, key) {
	if (!existsSync(path)) return [];
	const out = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		let r;
		try { r = JSON.parse(line); } catch { continue; }
		const raw = r[key];
		const t = raw ? Date.parse(raw) : NaN;
		if (!Number.isFinite(t)) continue;
		out.push({ t, kind: r.kind ?? r.outcome ?? "?", status: r.status ?? null, pod: r.pod ?? null });
	}
	return out.sort((a, b) => a.t - b.t);
}

const findings = [];
let screened = 0;
for (const pod of readdirSync("/workspace", { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
	const route = rows(`/workspace/${pod}/.pi/rooter-route/log.jsonl`, "ts")
		.filter((r) => r.t >= SINCE && !(r.status >= 400));
	const compact = rows(`/workspace/${pod}/.pi/idle-compaction/log.jsonl`, "at")
		.filter((r) => r.t >= SINCE && (r.kind === "compact" || r.kind === "compacted"));
	if (!route.length) continue;

	const spans = [];
	for (let i = 1; i < route.length; i++) {
		if (route[i].t - route[i - 1].t > GAP) spans.push({ start: route[i - 1].t, end: route[i].t, open: false });
	}
	const last = route[route.length - 1].t;
	if (NOW - last > GAP) spans.push({ start: last, end: NOW, open: true });

	for (const s of spans) {
		screened++;
		const deadline = s.start + DELAY;
		if (deadline > s.end) continue; // ask was never due in this window
		findings.push({
			pod,
			session: (route.find((r) => r.t === s.start)?.pod ?? "-").slice(0, 15),
			window: `${hhmmss(s.start)}Z \u2192 ${s.open ? "open" : hhmmss(s.end) + "Z"}`,
			idle_min: +((s.end - s.start) / 60000).toFixed(1),
			ask_due: hhmmss(deadline),
			past_min: +((s.end - deadline) / 60000).toFixed(1),
			run_dies: hhmmss(s.start + IDLE_DEATH),
			compact_before_deadline: compact.filter((c) => c.t > s.start && c.t <= deadline).map((c) => `${hhmmss(c.t)} ${c.kind}`).join(",") || "none",
		});
	}
}

console.log(`TTL ${TTL / 1000} s -> ask at +${DELAY / 1000} s, late-timer drop at +${(DELAY + (TTL - DELAY) / 2) / 1000} s, run killed at +${IDLE_DEATH / 1000} s`);
console.log(`measured ${hhmmss(NOW)}Z, windows screened since 14:33:00Z: ${screened}`);
console.table(findings);
const clean = findings.filter((f) => f.compact_before_deadline === "none");
console.log(`windows where the ask was due AND nothing compacted before the deadline: ${clean.length}`);
for (const f of clean) console.log(`  ${f.pod.padEnd(11)} ${f.window.padEnd(30)} idle ${f.idle_min} min | ask ${f.ask_due}Z | ${f.past_min} min past at close | run would die ${f.run_dies}Z`);
