/**
 * Cut real sessions into bench cases.
 *
 * A case is one session cut at a point C where the raw history (every message from the root, ignoring the session's own
 * compactions) renders to about `--target` model tokens and the next entry is the model's turn. It carries the entries up
 * to C (for Pi's own `prepareCompaction`) and the real continuation: the next `--steps` assistant messages and
 * everything between them.
 *
 *   node bench/compaction/cases.ts --out cases/ --target 108000 --steps 4 <session.jsonl>...
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { loadPi, type Pi } from "./pi.ts";
import { renderPayload, systemPromptFor, toolsFor, type Target } from "./render.ts";
import { branchOf } from "./session.ts";
import { countTokens, type Server } from "./strata.ts";

type AnyRecord = Record<string, any>;

export interface Case {
  id: string;
  source: string;
  cwd: string;
  /** Raw branch entries up to and including the cut (no compaction entries). */
  entries: AnyRecord[];
  /** Entries after the cut, through the last step's assistant message. */
  continuation: AnyRecord[];
  /** Indexes into `continuation` of the assistant messages the model has to reproduce. */
  steps: number[];
  estTokens: number;
  tools: string[];
}

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

/**
 * Cut where the whole rendered prompt (Pi's system prompt, tools and the messages up to the cut) is as close to
 * `target` model tokens as possible without going over, at a point where the next entry is the model's turn. Sized
 * with the server's own tokenizer: Pi's chars/4 estimate is 20-40% under Qwen's count on these sessions.
 */
export async function cutSession(pi: Pi, server: Server, target: Target, file: string, targetTokens: number, stepCount: number): Promise<Case | undefined> {
  const all = pi.agent.parseSessionEntries(readFileSync(file, "utf8"));
  const header = all.find((e: AnyRecord) => e.type === "session");
  const cwd = header?.cwd ?? "/";
  const branch = branchOf(all).filter((e) => e.type !== "compaction");
  // Compactions are skipped, so re-parent each entry onto the previous one: Pi's projection walks parentId.
  const raw: AnyRecord[] = branch.map((e, i) => ({ ...e, parentId: i === 0 ? null : branch[i - 1].id }));
  const candidates: number[] = [];
  for (let i = 0; i < raw.length - stepCount * 2; i++) {
    const here = raw[i];
    const next = raw[i + 1];
    const endsTurn = here.type === "message" && (here.message.role === "toolResult" || here.message.role === "user");
    if (endsTurn && next.type === "message" && next.message.role === "assistant") candidates.push(i);
  }
  const allTools = new Set<string>();
  for (const e of raw) if (e.type === "message" && e.message.role === "assistant") for (const b of e.message.content ?? []) if (b.type === "toolCall") allTools.add(b.name);
  const tools = toolsFor(pi, cwd, allTools);
  const systemPrompt = systemPromptFor(pi, cwd, tools, target);
  const sizeAt = async (cut: number) => countTokens(server, await renderPayload(pi, target, { systemPrompt, tools, messages: llmMessages(pi, raw.slice(0, cut + 1)) }));
  let lo = 0;
  let hi = candidates.length - 1;
  let best = -1;
  let bestTokens = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const tokens = await sizeAt(candidates[mid]);
    if (tokens <= targetTokens) {
      best = mid;
      bestTokens = tokens;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (best < 0 || bestTokens < targetTokens * 0.9) return undefined;
  const cut = candidates[best];
  const continuation: AnyRecord[] = [];
  const steps: number[] = [];
  for (let i = cut + 1; i < raw.length && steps.length < stepCount; i++) {
    continuation.push(raw[i]);
    if (raw[i].type === "message" && raw[i].message.role === "assistant") steps.push(continuation.length - 1);
  }
  if (steps.length < stepCount) return undefined;
  const used = new Set<string>();
  for (const e of [...raw.slice(0, cut + 1), ...continuation])
    if (e.type === "message" && e.message.role === "assistant") for (const b of e.message.content ?? []) if (b.type === "toolCall") used.add(b.name);
  const id = `${basename(cwd)}-${basename(file).slice(0, 10)}-${String(raw[cut].id).slice(0, 6)}`;
  return { id, source: file, cwd, entries: raw.slice(0, cut + 1), continuation, steps, estTokens: bestTokens, tools: [...used].sort() };
}

function llmMessages(pi: Pi, entries: AnyRecord[]): AnyRecord[] {
  return pi.agent.convertToLlm(entries.flatMap((e) => pi.agent.sessionEntryToContextMessages(e)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const pi = await loadPi();
  const out = arg("--out", "cases");
  const targetTokens = Number(arg("--target", "108000"));
  const stepCount = Number(arg("--steps", "4"));
  const server: Server = { url: arg("--main", "http://192.168.11.128:8088"), key: arg("--key", "Password1") };
  const target: Target = { baseUrl: `${server.url}/v1`, apiKey: server.key, modelId: arg("--model", "Qwen4-35B-A3B-UD-Q3_K_XL") };
  mkdirSync(out, { recursive: true });
  const files = process.argv.slice(2).filter((a, i, list) => !a.startsWith("--") && !list[i - 1]?.startsWith("--"));
  for (const file of files) {
    const c = await cutSession(pi, server, target, file, targetTokens, stepCount);
    if (!c) {
      console.error(`skip ${file}: no cut near ${targetTokens}`);
      continue;
    }
    writeFileSync(join(out, `${c.id}.json`), JSON.stringify(c));
    console.log(`${c.id}: ${c.entries.length} entries, ${c.estTokens} model tokens, ${c.continuation.length} continuation entries, tools ${c.tools.join(",")}`);
  }
}
