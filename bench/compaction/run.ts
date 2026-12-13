/**
 * Run the bench: for every case and variant, ask for the next assistant turn at each real step (the variant at the
 * cut, plus the real continuation up to that step), then ask the recall probes after the last step's context. One JSON line per request goes to `<out>/rows.jsonl`; scoring is separate (`score.ts`), so it can be
 * redone without the GPU.
 *
 *   node bench/compaction/run.ts --cases cases/ --summaries summaries/ --out results/ [--variants full,pi,...]
 *        [--concurrency 1] [--main http://192.168.11.128:8088] [--reasoning off]
 */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { estimateMessageTokens, prepContext, type Message } from "../../lib/context-prep.ts";
import type { Case } from "./cases.ts";
import { loadPi, type Pi } from "./pi.ts";
import { buildProbes, combinedQuestion, type Probe } from "./probes.ts";
import { declaredTools, renderPayload, systemPromptFor, toolsFor, type Target } from "./render.ts";
import { countTokens, postJson, type Server } from "./strata.ts";
import { compactedMessages, llmMessages, prepare, tailVariant, vccCompaction } from "./variants.ts";

type AnyRecord = Record<string, any>;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

export const ALL_VARIANTS = ["full", "full2", "pi", "vcc", "prep", "prep@48k", "prep@32k", "prep@24k", "prep@16k", "prepsum", "tail@24k"];
export const PREP_WINDOW = 20_000;

interface Built {
  name: string;
  messages: Message[];
  meta: AnyRecord;
}

/** Pi's chars/4 estimate without reasoning blocks: the provider does not render them for these sessions (another
 * provider's reasoning, or stripped by the template before the last user turn), so counting them would skew the
 * estimate-to-token ratio and every budget computed from it. */
export const estimateRendered = (m: Message): number =>
  estimateMessageTokens(m.role === "assistant" ? { ...m, content: m.content.filter((b) => b.type !== "thinking") } : m);
const estimate = (list: readonly Message[]) => list.reduce((s, m) => s + estimateRendered(m), 0);

/** The variant's messages at the cut. `ratio` converts the estimate to model tokens (measured on `full`); budgets are
 * for the whole prompt, so the system prompt and tools (`overhead`, model tokens) come off first. */
export async function buildVariant(pi: Pi, c: Case, name: string, summaries: string, ratio: number, overhead: number): Promise<Built | undefined> {
  const full = llmMessages(pi, c.entries);
  if (name === "full" || name === "full2") return { name, messages: full, meta: {} };
  if (name === "pi" || name === "prepsum") {
    const path = join(summaries, `${c.id}.${name}.json`);
    if (!existsSync(path)) return undefined;
    const s = JSON.parse(readFileSync(path, "utf8"));
    const entries = name === "pi" ? c.entries : s.entries;
    if (s.noop) return { name, messages: llmMessages(pi, entries), meta: { summaryChars: 0, summaryMs: 0, noop: true } };
    return { name, messages: compactedMessages(pi, entries, s), meta: { summaryChars: s.summary.length, summaryMs: s.ms, summaryUsage: s.usage, compactor: s.compactor ?? "http://192.168.11.146:8088/v1" } };
  }
  if (name === "vcc") {
    const v = await vccCompaction(pi, c.entries);
    return { name, messages: compactedMessages(pi, c.entries, v), meta: { summaryChars: v.summary.length, summaryMs: v.ms } };
  }
  const at = name.match(/@(\d+)k$/);
  const budget = at ? Math.floor((Number(at[1]) * 1000 - overhead) / ratio) : undefined;
  if (name.startsWith("prep")) {
    const r = prepContext(full, { keepRecentTokens: PREP_WINDOW, budgetTokens: budget, estimate: estimateRendered });
    return { name, messages: r.messages, meta: { prep: r.stats } };
  }
  if (name.startsWith("tail")) return { name, messages: tailVariant(full, budget ?? 24_000, estimateRendered), meta: {} };
  throw new Error(`unknown variant ${name}`);
}

function stripStream(payload: AnyRecord): AnyRecord {
  const { stream: _s, stream_options: _o, max_completion_tokens: _m, store: _st, ...rest } = payload;
  return rest;
}

/** Greedy as far as the server allows (it is still not bit-for-bit deterministic on this GPU: see README). */
const SAMPLING = { temperature: 0, top_k: 1, top_p: 1, min_p: 0, presence_penalty: 0, seed: 1 };

async function chat(server: Server, payload: AnyRecord, maxTokens: number): Promise<AnyRecord> {
  const started = Date.now();
  const body = { ...stripStream(payload), ...SAMPLING, max_tokens: maxTokens, stream: false };
  const r = await postJson(server, "/v1/chat/completions", body);
  return { wallMs: Date.now() - started, message: r.choices?.[0]?.message, finish: r.choices?.[0]?.finish_reason, usage: r.usage, timings: r.timings };
}

async function main(): Promise<void> {
  const pi = await loadPi();
  const casesDir = arg("--cases", "cases");
  const summaries = arg("--summaries", "summaries");
  const out = arg("--out", "results");
  const variants = arg("--variants", ALL_VARIANTS.join(",")).split(",");
  const concurrency = Number(arg("--concurrency", "1"));
  const reasoning = arg("--reasoning", "off");
  const pauseMs = Number(arg("--pause-ms", "1500"));
  const gateHost = arg("--gate-ssh", "");
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** Wait while the main box is swapping. Every request parks its KV state in host RAM and RustingStrata writes the
   * four newest parked states to its prompt-cache file synchronously; at 110k tokens that is gigabytes per request,
   * and on 2026-12-13 a fast request stream pushed the 9070 desktop into swap. `--gate-ssh user@host` polls vmstat
   * there and holds the next request until swap traffic is quiet. */
  const pause = async () => {
    await sleep(pauseMs);
    if (!gateHost) return;
    for (let waited = 0; ; waited++) {
      const quiet = await new Promise<boolean>((resolve) => {
        execFile("ssh", ["-o", "ConnectTimeout=5", gateHost, "vmstat 2 2 | tail -1"], { timeout: 20_000 }, (error, stdout) => {
          if (error) return resolve(true);
          const f = stdout.trim().split(/\s+/).map(Number);
          // si, so are columns 7 and 8 (KiB/s swapped in/out).
          resolve(f[6] + f[7] < 20_000);
        });
      });
      if (quiet) return;
      if (waited % 6 === 0) console.log(`${new Date().toISOString()} main box is swapping; holding`);
      await sleep(10_000);
    }
  };
  const only = arg("--case", "");
  const server: Server = { url: arg("--main", "http://192.168.11.128:8088"), key: arg("--key", "Password1") };
  const target: Target = { baseUrl: `${server.url}/v1`, apiKey: server.key, modelId: arg("--model", "Qwen4-35B-A3B-UD-Q3_K_XL") };
  mkdirSync(out, { recursive: true });
  const rowsPath = join(out, "rows.jsonl");
  const done = new Set<string>();
  if (existsSync(rowsPath))
    for (const line of readFileSync(rowsPath, "utf8").split("\n")) {
      if (!line) continue;
      const r = JSON.parse(line);
      if (r.kind === "variant-done") done.add(`${r.case}|${r.variant}`);
    }
  const write = (row: AnyRecord) => appendFileSync(rowsPath, `${JSON.stringify({ at: new Date().toISOString(), reasoning, ...row })}\n`);

  const cases = readdirSync(casesDir)
    .filter((f) => f.endsWith(".json") && (!only || f.includes(only)))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(casesDir, f), "utf8")) as Case);

  // Work items: (case, variant). Each runs park -> steps -> probes on its own, two at a time.
  const queue: Array<{ c: Case; variant: string }> = [];
  for (const c of cases) for (const variant of variants) if (!done.has(`${c.id}|${variant}`)) queue.push({ c, variant });

  const perCase = new Map<string, Promise<AnyRecord>>();
  const caseSetup = (c: Case) => {
    let p = perCase.get(c.id);
    if (!p) {
      p = (async () => {
        const tools = declaredTools(llmMessages(pi, c.entries)) ?? toolsFor(pi, c.cwd, c.tools);
        const systemPrompt = systemPromptFor(pi, c.cwd, tools, target);
        const full = llmMessages(pi, c.entries);
        const fullPayload = await renderPayload(pi, target, { systemPrompt, tools, messages: full });
        const fullTokens = await countTokens(server, fullPayload);
        const overhead = await countTokens(server, { ...fullPayload, messages: fullPayload.messages.slice(0, 1) });
        const ratio = (fullTokens - overhead) / estimate(full);
        const prep = prepare(pi, c.entries);
        const cutIndex = c.entries.findIndex((e) => e.id === prep.firstKeptEntryId);
        const probes = buildProbes(c.entries, cutIndex, c.continuation.slice(0, c.steps[c.steps.length - 1]));
        writeFileSync(join(out, `${c.id}.probes.json`), JSON.stringify({ cutIndex, probes, fullTokens, overhead, ratio }, null, 1));
        return { tools, systemPrompt, ratio, overhead, probes, fullTokens };
      })();
      perCase.set(c.id, p);
    }
    return p;
  };

  const runOne = async ({ c, variant }: { c: Case; variant: string }) => {
    const setup = await caseSetup(c);
    const built = await buildVariant(pi, c, variant, summaries, setup.ratio, setup.overhead);
    if (!built) {
      console.log(`${c.id} ${variant}: not available (summary missing?)`);
      return;
    }
    const render = (messages: Message[]) => renderPayload(pi, target, { systemPrompt: setup.systemPrompt, tools: setup.tools, messages }).then((p) => ({ ...p, reasoning_effort: reasoning }));
    const base = await render(built.messages);
    const tokens = await countTokens(server, base);
    const fits = tokens + 2048 <= 131072;
    write({ kind: "variant", case: c.id, variant, tokens, estTokens: estimate(built.messages), messages: built.messages.length, fits, meta: built.meta });
    if (!fits) {
      console.log(`${c.id} ${variant}: ${tokens} tokens does not fit; skipped`);
      write({ kind: "variant-done", case: c.id, variant, skipped: "does-not-fit" });
      return;
    }
    // One chain per variant: every request extends the one before it, so the server's parked state for this variant
    // is replaced rather than multiplied (each parked state is ~1.2 GB at 110k tokens and is written to the prompt-cache
    // file; a fan-out of siblings pushed the 9070 into swap on 2026-12-13). Step 0 is the cold prefill of the variant.
    // Steps: the variant at the cut plus the real continuation before each step.
    let history: Message[] = built.messages;
    for (let j = 0; j < c.steps.length; j++) {
      const next = [...built.messages, ...llmMessages(pi, c.continuation.slice(0, c.steps[j]))];
      const payload = await render(next);
      try {
        const r = await chat(server, payload, 768);
        write({ kind: "step", case: c.id, variant, index: j, ...r });
        history = next;
      } catch (error) {
        // The uncompacted context plus the real continuation can outgrow the window: the real session compacted here.
        if (!String(error).includes("prompt is too long")) throw error;
        write({ kind: "step", case: c.id, variant, index: j, overflow: true, error: String(error).slice(0, 300) });
      }
      await pause();
    }
    // Probes last, after the same continuation for every variant, as one question (see combinedQuestion).
    if ((setup.probes as Probe[]).length) {
      const payload = await render([...history, { role: "user", content: [{ type: "text", text: combinedQuestion(setup.probes) }] } as Message]);
      const r = await chat(server, payload, 1500);
      write({ kind: "probes", case: c.id, variant, probes: (setup.probes as Probe[]).map((p) => p.id), ...r });
      await pause();
    }
    write({ kind: "variant-done", case: c.id, variant });
    console.log(`${new Date().toISOString()} ${c.id} ${variant}: ${tokens} tokens, done`);
  };

  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < queue.length) {
        const item = queue[next++];
        try {
          await runOne(item);
        } catch (error) {
          console.log(`${item.c.id} ${item.variant}: FAILED ${String(error).slice(0, 400)}`);
          write({ kind: "error", case: item.c.id, variant: item.variant, error: String(error).slice(0, 1000) });
        }
      }
    }),
  );
}

await main();
