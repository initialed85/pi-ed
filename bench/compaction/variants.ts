/**
 * Context variants at a case's cut point. Each returns Pi LLM messages (what `convertToLlm` hands the provider).
 *
 *   full        every message, uncompacted (what the model really had, if it fits)
 *   pi          Pi's compaction: Pi's own prepareCompaction cut (keepRecentTokens 20000) and compact() summary, written
 *               on the compactor box with thinking off - the background-compaction production path
 *   vcc         pi-vcc's compaction (algorithmic extraction, no model), with the desktop's pi-vcc settings
 *   prep[@B]    lib/context-prep.ts: tool calls and turns kept, old/superseded outputs stubbed; @B = budget in tokens
 *   prepsum     prep first, then Pi's compaction over the prepped messages (summary input is much smaller)
 *   tail@B      control: first user message + the most recent raw messages that fit B tokens
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { prepContext, type Message, type PrepOptions } from "../../lib/context-prep.ts";
import type { Pi } from "./pi.ts";
import { piNodeModules } from "./pi.ts";
import { strataModel, type Target } from "./render.ts";
import { messagesOf } from "./session.ts";

type AnyRecord = Record<string, any>;

export const PI_SETTINGS = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };

export function llmMessages(pi: Pi, entries: AnyRecord[]): Message[] {
  return pi.agent.convertToLlm(entries.flatMap((e) => messagesOf(pi, e))) as Message[];
}

/** Synthetic session entries for a message list, so Pi's compaction can run over messages that never were a session. */
export function entriesFor(messages: readonly Message[]): AnyRecord[] {
  return messages.map((message, i) => ({
    type: "message",
    id: `m${String(i).padStart(5, "0")}`,
    parentId: i === 0 ? null : `m${String(i - 1).padStart(5, "0")}`,
    timestamp: new Date(1_800_000_000_000 + i * 1000).toISOString(),
    message: { timestamp: 1_800_000_000_000 + i * 1000, ...message },
  }));
}

export function prepare(pi: Pi, entries: AnyRecord[], keepRecentTokens = PI_SETTINGS.keepRecentTokens): AnyRecord {
  const prep = pi.compaction.prepareCompaction(entries, { ...PI_SETTINGS, keepRecentTokens });
  if (!prep) throw new Error("prepareCompaction found nothing to compact");
  return prep;
}

/** The context Pi builds after a compaction entry: Pi's own projection over the entries plus that entry. */
export function compactedMessages(pi: Pi, entries: AnyRecord[], compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number }): Message[] {
  const last = entries[entries.length - 1];
  const entry = { type: "compaction", id: "benchcmp", parentId: last.id, timestamp: new Date(Date.parse(last.timestamp ?? "2026-01-01") + 1).toISOString(), ...compaction };
  const projection = pi.agent.buildSessionProjection([...entries, entry]);
  return pi.agent.convertToLlm(projection.entries.flatMap((p: AnyRecord) => p.messages)) as Message[];
}

export interface SummaryRun {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  ms: number;
  usage?: AnyRecord;
  inputMessages: number;
}

/** Pi's compact() against the compactor (thinking off, as background-compaction runs it). */
export async function piSummary(pi: Pi, entries: AnyRecord[], compactor: Target): Promise<SummaryRun> {
  const preparation = prepare(pi, entries);
  const started = Date.now();
  const result = await pi.compaction.compact(preparation, strataModel(compactor), compactor.apiKey, undefined, undefined, AbortSignal.timeout(60 * 60_000), "off");
  return {
    summary: result.summary,
    firstKeptEntryId: result.firstKeptEntryId,
    tokensBefore: result.tokensBefore,
    ms: Date.now() - started,
    usage: result.usage,
    inputMessages: preparation.messagesToSummarize.length + preparation.turnPrefixMessages.length,
  };
}

let vccModule: AnyRecord | undefined;

/** pi-vcc's session_before_compact handler, driven with a fake Pi (it only calls `on`). PI_VCC_DIR names its package
 * directory; it resolves its peer imports from a node_modules next to it (symlink the Pi release's). */
export async function vccCompaction(pi: Pi, entries: AnyRecord[]): Promise<{ summary: string; firstKeptEntryId: string; tokensBefore: number; ms: number }> {
  if (!vccModule) {
    const require = createRequire(import.meta.url);
    const { createJiti } = require(join(piNodeModules(), "jiti", "lib", "jiti.cjs"));
    const jiti = createJiti(import.meta.url);
    vccModule = jiti(join(process.env.PI_VCC_DIR ?? "", "index.ts"));
  }
  const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
  const fake: AnyRecord = new Proxy(
    { on: (event: string, handler: any) => event === "session_before_compact" && handlers.push(handler), events: { on() {}, emit() {} } },
    { get: (target: AnyRecord, prop: string) => (prop in target ? target[prop] : () => undefined) },
  );
  vccModule.default(fake);
  const preparation = prepare(pi, entries);
  const started = Date.now();
  const results = await Promise.all(handlers.map((h) => h({ type: "session_before_compact", preparation, branchEntries: entries, customInstructions: undefined, reason: "threshold", willRetry: false, signal: new AbortController().signal }, { sessionManager: undefined, model: { provider: "strata", id: "x" }, ui: undefined, hasUI: false })));
  const compaction = (results.find((r: any) => r?.compaction) as AnyRecord | undefined)?.compaction;
  if (!compaction) throw new Error(`pi-vcc returned no compaction: ${JSON.stringify(results).slice(0, 300)}`);
  return { summary: compaction.summary, firstKeptEntryId: compaction.firstKeptEntryId, tokensBefore: compaction.tokensBefore ?? preparation.tokensBefore, ms: Date.now() - started };
}

export function prepVariant(full: readonly Message[], options: PrepOptions) {
  return prepContext(full, options);
}

/** Control: the first user message plus the newest messages that fit, starting on an assistant or user message. */
export function tailVariant(full: readonly Message[], budget: number, estimate: (m: Message) => number): Message[] {
  const first = full.findIndex((m) => m.role === "user");
  let used = estimate(full[first]);
  let start = full.length;
  for (let i = full.length - 1; i > first; i--) {
    const size = estimate(full[i]);
    if (used + size > budget) break;
    used += size;
    start = i;
  }
  while (start < full.length && full[start].role === "toolResult") start++;
  return [full[first], ...full.slice(start)];
}
