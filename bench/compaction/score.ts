/**
 * Score a run: next-action fidelity against what the session really did, recall probes, staleness, and cost, per
 * variant. Reads `<results>/rows.jsonl`, `<results>/<case>.probes.json` and the cases; prints markdown tables and writes
 * `<results>/scores.json`.
 *
 *   node bench/compaction/score.ts --cases cases/ --results results/
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Case } from "./cases.ts";
import { answerFor, scoreProbe, type Probe } from "./probes.ts";

type AnyRecord = Record<string, any>;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

export interface Action {
  kind: "tool" | "text" | "none";
  name?: string;
  args?: AnyRecord;
  text?: string;
}

/** The first tool call of a reply, from `tool_calls` or, when the server left it in the text, Qwen's XML form. */
export function actionOf(message: AnyRecord | undefined): Action {
  if (!message) return { kind: "none" };
  const call = message.tool_calls?.[0];
  if (call) {
    let args: AnyRecord = {};
    try {
      args = JSON.parse(call.function?.arguments ?? "{}");
    } catch {
      args = { _raw: call.function?.arguments };
    }
    return { kind: "tool", name: call.function?.name, args };
  }
  const text = typeof message.content === "string" ? message.content : "";
  const fn = text.match(/<function=([\w.-]+)>([\s\S]*?)(<\/function>|$)/);
  if (fn) {
    const args: AnyRecord = {};
    for (const p of fn[2].matchAll(/<parameter=([\w.-]+)>\s*([\s\S]*?)\s*(<\/parameter>|$)/g)) args[p[1]] = p[2];
    return { kind: "tool", name: fn[1], args };
  }
  return text.trim() ? { kind: "text", text } : { kind: "none" };
}

export function realAction(entry: AnyRecord): Action {
  const content = entry.message?.content ?? [];
  const call = content.find((b: AnyRecord) => b.type === "toolCall");
  if (call) return { kind: "tool", name: call.name, args: call.arguments ?? {} };
  const text = content
    .filter((b: AnyRecord) => b.type === "text")
    .map((b: AnyRecord) => b.text)
    .join("\n");
  return { kind: "text", text };
}

function pathArg(args: AnyRecord | undefined): string | undefined {
  const p = args?.path ?? args?.file ?? args?.file_path;
  return typeof p === "string" ? p : undefined;
}

function normPath(p: string, cwd: string): string {
  let out = p.trim();
  if (out.startsWith("~/")) out = out.slice(2);
  if (!out.startsWith("/")) out = `${cwd.replace(/\/+$/, "")}/${out.replace(/^\.\//, "")}`;
  return out.replace(/\/+/g, "/");
}

/** Drop what does not change what a command does: leading `cd X &&`, env assignments, `timeout N`, whitespace. */
export function normCommand(command: string): string {
  let c = command.replace(/\s+/g, " ").trim();
  for (;;) {
    const before = c;
    c = c.replace(/^cd \S+ ?(&&|;) ?/, "").replace(/^(\w+=\S+ )+/, "").replace(/^timeout \d+[smh]? /, "");
    if (c === before) break;
  }
  return c;
}

function tokens(s: string): Set<string> {
  return new Set(s.split(/[\s|;&<>()'"`=,]+/).filter((t) => t.length > 1));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union ? inter / union : 1;
}

export type Grade = "exact" | "partial" | "miss";

/** exact: same tool and same target (path, or a command that is the same after normalisation / >= 0.7 token overlap);
 * partial: same tool and a related target (same file name or directory; same program); miss: anything else. */
export function grade(real: Action, got: Action, cwd: string): Grade {
  if (real.kind === "text") return got.kind === "text" ? "exact" : "miss";
  if (got.kind !== "tool" || got.name !== real.name) return "miss";
  const rp = pathArg(real.args);
  const gp = pathArg(got.args);
  if (rp && gp) {
    const a = normPath(rp, cwd);
    const b = normPath(gp, cwd);
    if (a === b) return "exact";
    const base = (s: string) => s.split("/").pop();
    const dir = (s: string) => s.split("/").slice(0, -1).join("/");
    return base(a) === base(b) || dir(a) === dir(b) ? "partial" : "miss";
  }
  if (typeof real.args?.command === "string" && typeof got.args?.command === "string") {
    const a = normCommand(real.args.command);
    const b = normCommand(got.args.command);
    if (a === b || jaccard(tokens(a), tokens(b)) >= 0.7) return "exact";
    const program = (s: string) => s.split(" ")[0];
    return program(a) === program(b) ? "partial" : "miss";
  }
  return JSON.stringify(real.args) === JSON.stringify(got.args) ? "exact" : "partial";
}

const POINTS: Record<Grade, number> = { exact: 1, partial: 0.5, miss: 0 };

/** Two of the model's own actions, compared the same way (used for agreement with `full` and the full/full2 floor). */
function sameAction(a: Action, b: Action, cwd: string): Grade {
  return grade(a.kind === "none" ? { kind: "text", text: "" } : a, b, cwd);
}

/**
 * The file states a session knew, per path: each whole-file read (untruncated) starts a state, each successful edit or
 * write after it makes the next one. Used to check a generated `edit`: is its oldText in the file as it is now
 * (`valid`), only in an earlier version (`stale`), or nowhere we can see (`unknown`)?
 */
export function fileStates(entries: AnyRecord[]): Map<string, string[]> {
  const states = new Map<string, string[]>();
  const calls = new Map<string, AnyRecord>();
  for (const e of entries) {
    if (e.type !== "message") continue;
    const m = e.message;
    if (m.role === "assistant") for (const b of m.content ?? []) if (b.type === "toolCall") calls.set(b.id, b);
    if (m.role !== "toolResult" || m.isError) continue;
    const call = calls.get(m.toolCallId);
    const path = pathArg(call?.arguments);
    if (!call || !path) continue;
    const list = states.get(path) ?? [];
    const text = (m.content ?? []).map((b: AnyRecord) => b.text ?? "").join("");
    if (call.name === "read" && call.arguments.offset === undefined && call.arguments.limit === undefined && !/\n\[[^\]]*(more lines|truncated)[^\]]*\]\s*$/i.test(text)) list.push(text);
    else if (call.name === "write" && typeof call.arguments.content === "string") list.push(call.arguments.content);
    else if (call.name === "edit" && list.length && Array.isArray(call.arguments.edits)) {
      let next = list[list.length - 1];
      for (const ed of call.arguments.edits) if (typeof ed.oldText === "string" && typeof ed.newText === "string") next = next.replace(ed.oldText, ed.newText);
      list.push(next);
    }
    if (list.length) states.set(path, list);
  }
  return states;
}

export function editValidity(got: Action, states: Map<string, string[]>, cwd: string): "valid" | "stale" | "unknown" | undefined {
  if (got.kind !== "tool" || got.name !== "edit") return undefined;
  const path = pathArg(got.args);
  const edits = Array.isArray(got.args?.edits) ? got.args!.edits : got.args?.oldText ? [got.args] : [];
  if (!path || !edits.length) return "unknown";
  const list = states.get(path) ?? [...states.entries()].find(([p]) => normPath(p, cwd) === normPath(path, cwd))?.[1];
  if (!list?.length) return "unknown";
  const olds = edits.map((e: AnyRecord) => e.oldText).filter((t: unknown) => typeof t === "string" && t.length > 0) as string[];
  if (!olds.length) return "unknown";
  if (olds.every((t) => list[list.length - 1].includes(t))) return "valid";
  if (olds.some((t) => list.slice(0, -1).some((old) => old.includes(t)) && !list[list.length - 1].includes(t))) return "stale";
  return "unknown";
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN;
}

function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function main(): void {
  const casesDir = arg("--cases", "cases");
  const results = arg("--results", "results");
  const order = arg("--order", "full,full2,pi,vcc,prepsum,prep,prep@48k,prep@32k,prep@24k,prep@16k,tail@24k").split(",");
  const cases = new Map<string, Case>();
  for (const f of readdirSync(casesDir).filter((x) => x.endsWith(".json"))) {
    const c = JSON.parse(readFileSync(join(casesDir, f), "utf8")) as Case;
    cases.set(c.id, c);
  }
  const rows = readFileSync(join(results, "rows.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as AnyRecord);
  const probes = new Map<string, Map<string, Probe>>();
  for (const id of cases.keys()) {
    try {
      const p = JSON.parse(readFileSync(join(results, `${id}.probes.json`), "utf8"));
      probes.set(id, new Map((p.probes as Probe[]).map((x) => [x.id, x])));
    } catch {
      // case not run yet
    }
  }

  // Only cases where every compared variant finished, so the averages are over the same items.
  const done = new Map<string, Set<string>>();
  for (const r of rows) if (r.kind === "variant-done" && !r.skipped) (done.get(r.variant) ?? done.set(r.variant, new Set()).get(r.variant)!).add(r.case);
  const variants = order.filter((v) => done.has(v));
  const common = [...cases.keys()].filter((id) => variants.every((v) => done.get(v)!.has(id)));

  const actions = new Map<string, Action>(); // `${case}|${variant}|${step}`
  for (const r of rows) if (r.kind === "step") actions.set(`${r.case}|${r.variant}|${r.index}`, actionOf(r.message));

  const out: AnyRecord = { cases: common, variants: {} };
  const lines: string[] = [];
  lines.push(`Cases scored: ${common.length} (${common.join(", ")})`, "");
  lines.push("| variant | prompt tokens (median) | next action score | exact | partial | miss | agrees with full | files | error | user | value | stale: current/stale/miss | probe mean | generated edits: valid/stale/unknown |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  const costLines: string[] = ["| variant | prompt tokens (median) | cold prefill s (median, 9070; n) | decode tok/s (median) | summary s on the Mac (median) | summary chars (median) |", "|---|---|---|---|---|---|"];
  for (const v of variants) {
    const vr = rows.filter((r) => r.variant === v && common.includes(r.case));
    const tokensList = vr.filter((r) => r.kind === "variant").map((r) => r.tokens as number);
    const perCase: Record<string, { next: number[]; agree: number[]; probe: number[] }> = {};
    const grades: Grade[] = [];
    const agree: number[] = [];
    const edits: Record<string, number> = { valid: 0, stale: 0, unknown: 0 };
    for (const id of common) {
      const c = cases.get(id)!;
      c.steps.forEach((stepIndex, j) => {
        const got = actions.get(`${id}|${v}|${j}`) ?? { kind: "none" };
        const g = grade(realAction(c.continuation[stepIndex]), got, c.cwd);
        grades.push(g);
        (perCase[id] ??= { next: [], agree: [], probe: [] }).next.push(POINTS[g]);
        const validity = editValidity(got, fileStates([...c.entries, ...c.continuation.slice(0, stepIndex)]), c.cwd);
        if (validity) edits[validity]++;
        const ref = actions.get(`${id}|${v === "full" ? "full2" : "full"}|${j}`);
        if (ref) {
          agree.push(POINTS[sameAction(ref, got, c.cwd)]);
          perCase[id].agree.push(POINTS[sameAction(ref, got, c.cwd)]);
        }
      });
    }
    const byKind: Record<string, number[]> = { files: [], error: [], user: [], value: [], stale: [] };
    const staleLabels: Record<string, number> = { current: 0, stale: 0, miss: 0 };
    for (const r of vr.filter((x) => x.kind === "probes")) {
      const ids = r.probes as string[];
      ids.forEach((id, i) => {
        const probe = probes.get(r.case)?.get(id);
        if (!probe) return;
        const s = scoreProbe(probe, answerFor(r.message?.content ?? "", i, ids.length));
        byKind[probe.kind].push(s.score);
        (perCase[r.case] ??= { next: [], agree: [], probe: [] }).probe.push(s.score);
        if (probe.kind === "stale") staleLabels[s.label]++;
      });
    }
    const allProbe = Object.values(byKind).flat();
    const count = (g: Grade) => grades.filter((x) => x === g).length;
    // Cold prefill: the first step of each variant prefills the whole context (it reuses nothing but, at most, a few
    // thousand tokens of system prompt when the previous variant had the same one).
    const park = vr.filter((r) => r.kind === "step" && r.index === 0 && r.timings?.prompt_n > 0.9 * (r.usage?.prompt_tokens ?? 0)).map((r) => r.timings.prompt_ms / 1000);
    const decode = vr.filter((r) => r.kind === "step" && r.timings?.predicted_n > 8).map((r) => r.timings.predicted_per_second as number);
    const variantRows = vr.filter((r) => r.kind === "variant");
    const summaryMs = variantRows.map((r) => r.meta?.summaryMs).filter((x) => typeof x === "number");
    const summaryChars = variantRows.map((r) => r.meta?.summaryChars).filter((x) => typeof x === "number");
    const nextScore = mean(grades.map((g) => POINTS[g]));
    const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "-");
    const kindCell = (k: string) => (byKind[k].length ? `${fmt(mean(byKind[k]))} (n=${byKind[k].length})` : "-");
    lines.push(
      `| ${v} | ${fmt(median(tokensList), 0)} | ${fmt(nextScore)} | ${count("exact")} | ${count("partial")} | ${count("miss")} | ${fmt(mean(agree))} | ${kindCell("files")} | ${kindCell("error")} | ${kindCell("user")} | ${kindCell("value")} | ${staleLabels.current}/${staleLabels.stale}/${staleLabels.miss} | ${fmt(mean(allProbe))} | ${edits.valid}/${edits.stale}/${edits.unknown} |`,
    );
    costLines.push(`| ${v} | ${fmt(median(tokensList), 0)} | ${fmt(median(park), 1)} (${park.length}) | ${fmt(median(decode), 1)} | ${summaryMs.length ? fmt(median(summaryMs) / 1000, 1) : "-"} | ${summaryChars.length ? fmt(median(summaryChars), 0) : "-"} |`);
    out.variants[v] = { perCase, tokens: tokensList, grades, agree, edits, byKind, staleLabels, park, decode, summaryMs, summaryChars, nextScore };
  }
  lines.push("", ...costLines);
  // Case-level bootstrap: resample cases (not steps or probes, which are correlated within a case), 2000 draws, and
  // report the 95% interval of each variant's mean and of its paired difference from `full`.
  const metrics = ["next", "agree", "probe"] as const;
  lines.push("", "| variant | next action (95% CI) | vs full | agrees with full (95% CI) | probe mean (95% CI) | vs full |", "|---|---|---|---|---|---|");
  let seed = 12345;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const caseMean = (v: string, id: string, m: (typeof metrics)[number]) => mean(out.variants[v]?.perCase?.[id]?.[m] ?? []);
  const draws = Array.from({ length: 2000 }, () => common.map(() => common[Math.floor(rand() * common.length)]));
  const ci = (f: (ids: string[]) => number) => {
    const xs = draws.map(f).filter(Number.isFinite).sort((a, b) => a - b);
    return xs.length ? `${xs[Math.floor(xs.length * 0.025)].toFixed(2)}..${xs[Math.floor(xs.length * 0.975)].toFixed(2)}` : "-";
  };
  const avg = (v: string, m: (typeof metrics)[number], ids: string[]) => mean(ids.map((id) => caseMean(v, id, m)).filter(Number.isFinite));
  for (const v of variants) {
    const cell = (m: (typeof metrics)[number]) => `${avg(v, m, common).toFixed(2)} (${ci((ids) => avg(v, m, ids))})`;
    const diff = (m: (typeof metrics)[number]) => (v === "full" ? "-" : ci((ids) => avg(v, m, ids) - avg("full", m, ids)));
    lines.push(`| ${v} | ${cell("next")} | ${diff("next")} | ${cell("agree")} | ${cell("probe")} | ${diff("probe")} |`);
  }
  console.log(lines.join("\n"));
  writeFileSync(join(results, "scores.json"), JSON.stringify(out, null, 1));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
