/**
 * The pure half of `extensions/context-prep.ts`: config, the context size it triggers on, the plan of `context_edit`
 * entries for a live branch, and the trigger with its hysteresis. Nothing here touches Pi's runtime, so all of it is
 * unit-tested directly.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { estimateMessageTokens, prepContext, type Message } from "./context-prep.ts";

export interface ContextPrepConfig {
  /** Installing the extension is the opt-in, so this defaults to true. */
  enabled: boolean;
  /** Prep once the context (model tokens, whole prompt) passes this. */
  triggerTokens: number;
  /** ...and stub old tool output until it is estimated at about this (model tokens, whole prompt). */
  budgetTokens: number;
  /** The tail, in Pi's chars/4 estimate, that is never edited. 20k estimated is ~26k Qwen tokens. */
  recencyTokens: number;
  /** Stub a `bash` result when the same command ran again later. */
  collapseRepeats: boolean;
  logFile: string;
}

export const CONFIG_FILE = "context-prep.json";

export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

/** The bench's recommended settings (bench/compaction/RESULTS.md, "Recommendations"). */
export function defaultConfig(env: NodeJS.ProcessEnv = process.env): ContextPrepConfig {
  return { enabled: true, triggerTokens: 64_000, budgetTokens: 40_000, recencyTokens: 20_000, collapseRepeats: true, logFile: join(agentDir(env), "context-prep.log") };
}

type Reader = (path: string) => string | undefined;
const readIfPresent: Reader = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** `~/.pi/agent/context-prep.json` over the defaults. A missing or broken file leaves the defaults; a field of the wrong
 * type is ignored rather than trusted. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, read: Reader = readIfPresent): ContextPrepConfig {
  const config = defaultConfig(env);
  const text = read(join(agentDir(env), CONFIG_FILE));
  if (text === undefined) return config;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return config;
  }
  if (!raw || typeof raw !== "object") return config;
  if (typeof raw.enabled === "boolean") config.enabled = raw.enabled;
  if (typeof raw.collapseRepeats === "boolean") config.collapseRepeats = raw.collapseRepeats;
  for (const key of ["triggerTokens", "budgetTokens", "recencyTokens"] as const) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) config[key] = Math.floor(value);
  }
  if (typeof raw.logFile === "string" && raw.logFile.trim()) config.logFile = raw.logFile.trim();
  return config;
}

/** Pi's chars/4 under-counts Qwen's tokens by 20-40% on Ed's sessions (bench/compaction/RESULTS.md, measured 1.21-1.57). */
export const ESTIMATE_TO_TOKENS = 1.3;
/** A prep that saves less than this (model tokens) is not worth the cache it invalidates. */
export const MIN_SAVING_TOKENS = 4_000;
/** After a prep that could not save enough, wait for this much growth before trying again. */
export const RETRY_GROWTH_TOKENS = 8_000;

type AnyRecord = Record<string, any>;

/** Pi's `calculateContextTokens`. */
export function usageTokens(usage: AnyRecord | undefined): number {
  if (!usage) return 0;
  return Number(usage.totalTokens) || (Number(usage.input) || 0) + (Number(usage.output) || 0) + (Number(usage.cacheRead) || 0) + (Number(usage.cacheWrite) || 0);
}

/** The estimate the bench budgets with: chars/4 without reasoning blocks, which the template does not render. */
export function estimateRendered(message: Message): number {
  return estimateMessageTokens(message.role === "assistant" ? { ...message, content: message.content.filter((b) => b.type !== "thinking") } : message);
}

/** One projected entry, as Pi's `buildSessionProjection` hands them out. */
export interface ProjectedEntry {
  sourceEntry: AnyRecord;
  messages: AnyRecord[];
}

export interface ContextSize {
  /** Model tokens for the whole prompt, as best known. */
  tokens: number;
  /** `usage`: the last response's real usage plus an estimate of what came after it. `estimate`: chars/4 × 1.3. */
  source: "usage" | "estimate";
  /** Whether the usage is stale because a context edit or compaction came after the response that reported it. */
  staleAfter?: "context_edit" | "compaction";
  /** Chars/4 over the projected messages (plus the system prompt when given). */
  estimate: number;
}

/**
 * The context's size in model tokens, the way Pi's `estimateProjectedContextTokens` decides it, but with the estimate
 * scaled to Qwen: the last assistant response's usage counts only if nothing that rewrites the context (a context edit
 * or a compaction) came after it; whatever follows it is estimated.
 */
export function contextSize(entries: readonly ProjectedEntry[], systemPromptChars = 0, convert: (messages: AnyRecord[]) => AnyRecord[] = (m) => m): ContextSize {
  const system = Math.ceil(systemPromptChars / 4);
  let estimate = system;
  const perEntry = entries.map((e) => {
    const n = convert(e.messages).reduce((s, m) => s + estimateMessageTokens(m as Message), 0);
    estimate += n;
    return n;
  });
  let usageAt = -1;
  let usage = 0;
  for (let i = entries.length - 1; i >= 0 && usageAt < 0; i--) {
    for (const m of entries[i].messages) {
      if (m.role !== "assistant" || m.stopReason === "aborted" || m.stopReason === "error") continue;
      const n = usageTokens(m.usage);
      if (n > 0) {
        usageAt = i;
        usage = n;
      }
    }
  }
  let invalidatedAt = -1;
  let invalidatedBy: ContextSize["staleAfter"];
  for (let i = entries.length - 1; i >= 0; i--) {
    const type = entries[i].sourceEntry?.type;
    if (type === "context_edit" || type === "compaction") {
      invalidatedAt = i;
      invalidatedBy = type;
      break;
    }
  }
  if (usageAt >= 0 && usageAt > invalidatedAt) {
    const trailing = perEntry.slice(usageAt + 1).reduce((s, n) => s + n, 0);
    return { tokens: usage + Math.ceil(trailing * ESTIMATE_TO_TOKENS), source: "usage", estimate };
  }
  return { tokens: Math.ceil(estimate * ESTIMATE_TO_TOKENS), source: "estimate", estimate, ...(usageAt >= 0 ? { staleAfter: invalidatedBy } : {}) };
}

export interface PrepItem {
  /** The session entry to target, when the message is one entry's whole contribution. */
  id: string | undefined;
  message: Message;
  /** Whether a context edit may target it: an un-edited tool result. */
  editable: boolean;
}

/**
 * The model's view of the branch as prep sees it. Only a `message` entry contributing exactly one tool result can be
 * targeted; user turns, assistant turns, custom messages and summaries are context, never edit targets. An entry that
 * already has a context edit (ours or anyone's) is left as it is, which is what makes a second prep idempotent.
 */
export function prepItems(entries: readonly ProjectedEntry[], convert: (messages: AnyRecord[]) => AnyRecord[] = (m) => m): PrepItem[] {
  const edited = new Set<string>();
  for (const e of entries) if (e.sourceEntry?.type === "context_edit") edited.add(String(e.sourceEntry.targetId));
  const items: PrepItem[] = [];
  for (const e of entries) {
    if (!e.messages.length) continue;
    const source = e.sourceEntry ?? {};
    const only = e.messages.length === 1 ? e.messages[0] : undefined;
    if (source.type === "message" && only && ["user", "assistant", "toolResult"].includes(only.role)) {
      const id = String(source.id);
      items.push({ id, message: only as Message, editable: only.role === "toolResult" && !edited.has(id) });
      continue;
    }
    for (const m of convert(e.messages)) if (["user", "assistant", "toolResult"].includes(m.role)) items.push({ id: undefined, message: m as Message, editable: false });
  }
  return items;
}

export interface EditDraft {
  type: "context_edit";
  targetId: string;
  replacement: { content: Message["content"] };
}

export interface PrepPlan {
  edits: EditDraft[];
  /** Stubbed entries by reason. */
  reasons: { superseded: number; repeated: number; elided: number };
  /** Chars/4 over the model's view (reasoning included, as Pi counts it), before and after the edits. */
  estimateBefore: number;
  estimateAfter: number;
  /** The real size before (as given) and the expected real size after, scaled by the measured ratio. */
  tokensBefore: number;
  tokensAfter: number;
  /** Estimated tokens of the tail that was left alone. */
  protectedTokens: number;
}

/**
 * The edits that bring the branch to about `budgetTokens`, oldest tool output first, never touching the last
 * `recencyTokens`, never touching anything but un-edited tool results, never omitting an entry (so every tool call keeps
 * its result).
 *
 * `size` is the real size now: its ratio to the estimate converts the model-token budget into the estimate prep works in.
 */
export function planPrep(items: readonly PrepItem[], size: ContextSize, config: Pick<ContextPrepConfig, "budgetTokens" | "recencyTokens" | "collapseRepeats">): PrepPlan {
  const messages = items.map((i) => i.message);
  const frozen = new Set<number>();
  items.forEach((item, i) => !item.editable && frozen.add(i));
  const rendered = messages.reduce((s, m) => s + estimateRendered(m), 0);
  // Model tokens per rendered estimate token. The prompt's fixed overhead (system prompt, tools) is folded in, which
  // overshoots the budget a little rather than undershooting it.
  const ratio = size.source === "usage" && rendered > 0 ? Math.max(1, size.tokens / rendered) : ESTIMATE_TO_TOKENS;
  const result = prepContext(messages, {
    keepRecentTokens: Number.MAX_SAFE_INTEGER,
    budgetTokens: Math.floor(config.budgetTokens / ratio),
    protectRecentTokens: config.recencyTokens,
    frozen,
    supersedeReadsOnEdit: false,
    collapseRepeatedCommands: config.collapseRepeats,
    shrinkArgs: false,
    dropMessages: false,
    estimate: estimateRendered,
  });
  const edits: EditDraft[] = [];
  const reasons = { superseded: 0, repeated: 0, elided: 0 };
  let estimateBefore = 0;
  let estimateAfter = 0;
  let renderedAfter = 0;
  const stubbed = new Map(result.stubbed.map((s) => [s.index, s.reason]));
  items.forEach((item, i) => {
    const before = estimateMessageTokens(item.message);
    estimateBefore += before;
    const reason = stubbed.get(i);
    const out = result.messages[i];
    if (!reason || !item.editable || !item.id || item.message.role !== "toolResult" || out.role !== "toolResult") {
      estimateAfter += before;
      renderedAfter += estimateRendered(item.message);
      return;
    }
    edits.push({ type: "context_edit", targetId: item.id, replacement: { content: out.content } });
    if (reason.startsWith("superseded by a later run")) reasons.repeated++;
    else if (reason.startsWith("superseded")) reasons.superseded++;
    else reasons.elided++;
    estimateAfter += estimateMessageTokens(out);
    renderedAfter += estimateRendered(out);
  });
  let protectedTokens = 0;
  for (let i = messages.length - 1; i >= 0 && protectedTokens < config.recencyTokens; i--) protectedTokens += estimateRendered(messages[i]);
  return {
    edits,
    reasons,
    estimateBefore,
    estimateAfter,
    tokensBefore: size.tokens,
    tokensAfter: Math.max(0, size.tokens - Math.ceil((rendered - renderedAfter) * ratio)),
    protectedTokens,
  };
}

/** Per-session trigger state. */
export interface TriggerState {
  /** `/prep off` for this session. */
  off: boolean;
  /** `/prep now`: apply at the next boundary whatever the size. */
  force: boolean;
  /** Do not fire again until the context passes this (hysteresis after a prep that fell short). */
  armAbove: number;
}

export const newTriggerState = (): TriggerState => ({ off: false, force: false, armAbove: 0 });

export type TriggerDecision = { fire: true } | { fire: false; reason: string };

/**
 * Whether to prep now. Fires once per growth step: after a prep, the next one waits for a response whose usage counts
 * the edited context (a stale usage reads as `staleAfter: "context_edit"`), and for the context to pass the trigger
 * again. A prep that cannot save enough raises the bar (`armAbove`) so it is not recomputed and logged every turn.
 */
export function shouldFire(config: Pick<ContextPrepConfig, "enabled" | "triggerTokens">, state: TriggerState, size: ContextSize): TriggerDecision {
  if (state.off) return { fire: false, reason: "off for this session" };
  if (state.force) return { fire: true };
  if (!config.enabled) return { fire: false, reason: "disabled in context-prep.json" };
  if (size.staleAfter === "context_edit") return { fire: false, reason: "waiting for a response that counts the last context edit" };
  if (size.tokens <= config.triggerTokens) return { fire: false, reason: `below the trigger (${size.tokens} <= ${config.triggerTokens})` };
  if (size.tokens <= state.armAbove) return { fire: false, reason: `waiting for growth past ${state.armAbove} after a prep that fell short` };
  return { fire: true };
}

/** Whether a plan is worth applying, and if not, the bar to wait for. */
export function worthApplying(plan: PrepPlan, force: boolean): boolean {
  if (!plan.edits.length) return false;
  return force || plan.tokensBefore - plan.tokensAfter >= MIN_SAVING_TOKENS;
}

/** The hysteresis bar after a prep (applied or not): fire again only once the context has grown past this. */
export function nextArm(plan: PrepPlan, applied: boolean, triggerTokens: number): number {
  const landed = applied ? plan.tokensAfter : plan.tokensBefore;
  // Landed comfortably under the trigger: the trigger itself is the bar. Fell short: wait for real growth.
  return landed < triggerTokens - MIN_SAVING_TOKENS ? 0 : Math.max(triggerTokens, landed) + RETRY_GROWTH_TOKENS;
}

/** One log line: sizes and counts, never transcript content. */
export function logLine(sessionId: string, plan: PrepPlan, size: ContextSize, how: "auto" | "now"): string {
  return [
    `applied (${how})`,
    `session ${sessionId}`,
    `tokens ${plan.tokensBefore} -> ~${plan.tokensAfter} (${size.source})`,
    `estimate ${plan.estimateBefore} -> ${plan.estimateAfter}`,
    `stubbed ${plan.edits.length}: superseded ${plan.reasons.superseded}, repeated ${plan.reasons.repeated}, elided ${plan.reasons.elided}`,
    `protected tail ~${plan.protectedTokens} est`,
  ].join("; ");
}
