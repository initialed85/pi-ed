/**
 * Background compaction: the policy and the state machine, with no Pi and no network in it.
 *
 * `extensions/background-compaction.ts` builds a session's next compaction on a second RustingStrata server (the
 * compactor) while the session keeps working on the main one, parks the compacted context's KV state there with
 * `POST /v1/state/prefill`, ships it to the main server with `POST /v1/state/{id}/push`, and swaps it in when Pi would
 * have compacted. Everything here decides *whether* and *when*; the extension does the I/O.
 *
 * One job per session at a time:
 *
 *   queued -> summarizing -> prefilling -> [parked] -> pushing -> ready -> swapped -> verified
 *        \___________\____________\___________\__________\________\-> failed | discarded
 *
 * `parked` (with `topUp`): the compacted state sits on the compactor and follows the session, each top-up prefilling
 * only what the session added, until the context nears the swap line; then it is pushed, once.
 *
 * A job is pinned to the branch it was started from: the ids of every entry on that path, and the compaction
 * entry the path ended in (its "epoch"). The swap is only sound while that path is still a prefix of the session's
 * branch, because the swap keeps everything from the job's cut point onwards and the prefilled state is a prefix of
 * exactly that.
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface BackgroundCompactionConfig {
  enabled: boolean;
  /** The server that writes the summary and prefills the compacted context (the Mac). */
  compactorUrl: string;
  compactorKey: string;
  /** The server the sessions run on, where the state is pushed to. */
  mainUrl: string;
  mainKey: string;
  /** A session is only handled when its model's baseUrl starts with one of these: the state is only useful on the
   * server that answers the session. Defaults to `<mainUrl>/v1`. */
  modelBaseUrls: string[];
  /** Start a background compaction at this share of the model's context window... */
  startPercent: number;
  /** ...or at this many tokens, when set. Either way, never later than 80% of Pi's own threshold. */
  startTokens?: number;
  /** Swap this many tokens before Pi's threshold, so the swap lands before Pi's own check fires. */
  swapMarginTokens: number;
  /** Background compactions running at once, across every Pi process on this machine. The Mac has one slot. */
  maxConcurrent: number;
  /** The whole job (summary, prefill, push) gives up after this long. */
  timeoutMs: number;
  /** Thinking level for the summary call on the compactor. `off` is much faster at ~30 tok/s decode. */
  summaryThinking: string;
  /** Swap in a finished summary even when its state never reached the main server (the main box then prefills it,
   * which still skips writing the summary there). Off: such a job falls back to Pi's own compaction. */
  useSummaryWithoutState: boolean;
  /** When Pi starts its own threshold compaction while a job is still in flight, write Pi's summary from inside
   * `session_before_compact` (the same `compact()` call Pi would make) and race it against the job: whichever is
   * usable first is the compaction, and the other is aborted. Off: Pi compacts itself, and only a job whose summary is
   * already written is waited for (`waitMs`). Turn it off on a pod where another extension answers
   * `session_before_compact` (pi-vcc), whose summary would replace Pi's anyway: racing there writes one nobody uses. */
  racePiCompaction: boolean;
  /** When Pi's raced summary is done first while the job is pushing (or has just parked or become ready), wait up to
   * this long more for the job before using Pi's. 0: no grace. */
  raceGraceMs: number;
  /** With `racePiCompaction` off: hold Pi's threshold compaction up to this long for a job whose summary is written
   * (prefilling, parked or pushing). 0: never hold. */
  waitMs: number;
  /** Write the summary as a continuation of the live conversation: the session's own KV is exported from the main
   * server (`/v1/state/prefill` there, a cache hit on the session's slot), pushed to the compactor, and the summary is
   * one more turn on top of it, instead of the history re-serialised as text and prefilled cold. Falls back to the
   * cold summary on any failure. */
  warmSummary: boolean;
  /** The export on the main server holds the session's next request (it runs before it, so the session's state is
   * still there); past this it is abandoned and the cold summary is used. */
  warmExportTimeoutMs: number;
  /** `thinking_budget` for the warm summary, which decodes with the live request's reasoning effort (it has to: the
   * effort is in the prompt's first line). 0: no cap. */
  warmThinkingBudget: number;
  /** Keep the compacted state on the compactor following the session (prefill only what was added) until shortly
   * before the swap, and push it to the main server once, then. Off: pushed as soon as it is built. */
  topUp: boolean;
  /** Top up once the context has grown this much since the last top-up. */
  topUpMinTokens: number;
  /** Push the parked state once the context is this close to the swap line. */
  pushLeadTokens: number;
  /** One line per state change, for `tail -f`. */
  logFile: string;
  /** Where each job's `bc_job` event goes besides `logFile`: the container log in a pod. Pi's own stdout and stderr are
   * the TUI's terminal (a tmux pane in a slopyphus pod), so the default is the stdout of the container's PID 1, which
   * outside a container cannot be opened and is skipped. "" turns it off. */
  eventSink: string;
}

export const ENABLE_ENV = "PI_ED_BACKGROUND_COMPACTION";
export const CONFIG_ENV = "PI_ED_BACKGROUND_COMPACTION_CONFIG";

export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

export function defaultConfig(env: NodeJS.ProcessEnv = process.env): BackgroundCompactionConfig {
  return {
    enabled: false,
    compactorUrl: "http://192.168.137.111:8088",
    compactorKey: "Password1",
    mainUrl: "http://192.168.11.128:8088",
    mainKey: "Password1",
    modelBaseUrls: [],
    startPercent: 70,
    swapMarginTokens: 2048,
    maxConcurrent: 1,
    timeoutMs: 20 * 60_000,
    summaryThinking: "off",
    useSummaryWithoutState: false,
    racePiCompaction: true,
    raceGraceMs: 15_000,
    waitMs: 90_000,
    warmSummary: true,
    warmExportTimeoutMs: 30_000,
    warmThinkingBudget: 2048,
    topUp: true,
    topUpMinTokens: 2048,
    pushLeadTokens: 8192,
    logFile: join(agentDir(env), "background-compaction.log"),
    eventSink: "/proc/1/fd/1",
  };
}

type Reader = (path: string) => string | undefined;
const readIfPresent: Reader = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/**
 * `~/.pi/agent/background-compaction.json`, then `<cwd>/.pi/background-compaction.json`, then the file named by
 * `PI_ED_BACKGROUND_COMPACTION_CONFIG`, each overriding the last; `PI_ED_BACKGROUND_COMPACTION=1|0` overrides
 * `enabled`. Off unless something turns it on: pi-ed's master reaches every pod unpinned.
 */
export function loadConfig(cwd: string, env: NodeJS.ProcessEnv = process.env, read: Reader = readIfPresent): BackgroundCompactionConfig {
  const config: BackgroundCompactionConfig = defaultConfig(env);
  const files = [join(agentDir(env), "background-compaction.json"), join(cwd, ".pi", "background-compaction.json")];
  if (env[CONFIG_ENV]?.trim()) files.push(env[CONFIG_ENV]!.trim());
  for (const file of files) {
    const text = read(file);
    if (text === undefined) continue;
    try {
      Object.assign(config, JSON.parse(text));
    } catch {
      // A broken file is ignored rather than fatal: the extension stays off or on as the other files say.
    }
  }
  const flag = env[ENABLE_ENV]?.trim().toLowerCase();
  if (flag) config.enabled = ["1", "true", "on", "yes"].includes(flag);
  config.compactorUrl = config.compactorUrl.replace(/\/+$/, "");
  config.mainUrl = config.mainUrl.replace(/\/+$/, "");
  if (!config.modelBaseUrls.length) config.modelBaseUrls = [`${config.mainUrl}/v1`];
  config.maxConcurrent = Math.max(1, Math.floor(config.maxConcurrent));
  return config;
}

export function servesModel(config: BackgroundCompactionConfig, baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  const url = baseUrl.replace(/\/+$/, "");
  return config.modelBaseUrls.some((prefix) => url.startsWith(prefix.replace(/\/+$/, "")));
}

/** Background compaction's summary/state only belongs to RustingStrata's rooter path (`rooter/auto`, ...): a
 * session on a direct provider such as OpenRouter (deepseek) is left to Pi's own compaction even if its baseUrl
 * happens to be listed in `modelBaseUrls`. */
export function isRooterModel(model: { provider?: unknown } | undefined): boolean {
  return model?.provider === "rooter";
}

export interface PiCompactionSettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

/** Pi's compaction settings as `settingsManager.getCompactionSettings(model)` resolves them: global, then project,
 * each with `modelOverrides["provider/id"]` winning field by field. */
export function resolveCompactionSettings(settingsFiles: Array<unknown>, modelKey: string): PiCompactionSettings {
  const resolved: PiCompactionSettings = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };
  const overrides: Partial<PiCompactionSettings> = {};
  for (const file of settingsFiles) {
    const compaction = (file as { compaction?: Record<string, unknown> } | undefined)?.compaction;
    if (!compaction) continue;
    if (typeof compaction.enabled === "boolean") resolved.enabled = compaction.enabled;
    if (typeof compaction.reserveTokens === "number") resolved.reserveTokens = compaction.reserveTokens;
    if (typeof compaction.keepRecentTokens === "number") resolved.keepRecentTokens = compaction.keepRecentTokens;
    const override = (compaction.modelOverrides as Record<string, Record<string, unknown>> | undefined)?.[modelKey];
    if (typeof override?.reserveTokens === "number") overrides.reserveTokens = override.reserveTokens;
    if (typeof override?.keepRecentTokens === "number") overrides.keepRecentTokens = override.keepRecentTokens;
  }
  return { ...resolved, ...overrides };
}

export interface Thresholds {
  /** Where Pi compacts: `contextWindow - reserveTokens`. */
  pi: number;
  /** Where a background compaction starts. */
  start: number;
  /** Where the swap happens. */
  swap: number;
}

export function thresholds(config: BackgroundCompactionConfig, contextWindow: number, reserveTokens: number): Thresholds {
  const pi = contextWindow - reserveTokens;
  const asked = config.startTokens ?? Math.round((config.startPercent / 100) * contextWindow);
  return { pi, start: Math.min(asked, Math.floor(pi * 0.8)), swap: pi - config.swapMarginTokens };
}

export type JobState = "queued" | "summarizing" | "prefilling" | "parked" | "pushing" | "ready" | "swapped" | "verified" | "failed" | "discarded" | "skipped";

const TRANSITIONS: Record<JobState, JobState[]> = {
  queued: ["summarizing", "failed", "discarded", "skipped"],
  summarizing: ["prefilling", "failed", "discarded"],
  prefilling: ["parked", "pushing", "failed", "discarded"],
  parked: ["pushing", "failed", "discarded"], // on the compactor, topped up as the session grows, until the push line
  pushing: ["ready", "failed", "discarded"],
  ready: ["swapped", "discarded"],
  swapped: ["verified", "discarded"], // discarded: handed to Pi, and another session_before_compact handler replaced it
  verified: [],
  failed: ["swapped", "discarded"], // swapped only with useSummaryWithoutState and a summary in hand
  discarded: [],
  skipped: [], // never started: its kept messages hold something the compactor cannot prefill (skipReason)
};

export const TERMINAL: ReadonlySet<JobState> = new Set(["verified", "failed", "discarded", "skipped"]);

export interface Job {
  id: string;
  state: JobState;
  /** Id of the latest compaction entry on the branch when the job started, or "root". */
  epoch: string;
  /** Ids of every entry on the branch when the job started, root first. */
  pathIds: string[];
  firstKeptEntryId: string;
  tokensAtStart: number;
  model: string;
  thinkingLevel: string;
  startedAt: number;
  history: Array<{ state: JobState; at: number }>;
  summary?: string;
  details?: unknown;
  usage?: unknown;
  /** The exact message list prefilled on the compactor, as the provider renders it. */
  messages?: unknown[];
  /** The session's context tokens when `messages` were taken (the job's start, or the last top-up). */
  tokensAtSnapshot?: number;
  /** How the summary was written: "warm" (a continuation of the session's own KV) or "cold". */
  summaryPath?: "warm" | "cold";
  /** Top-ups of the parked state on the compactor (their total time is `timings.topUp`). */
  topUps?: number;
  /** Estimated tokens of the compacted context that were left out of the prefill (after its last user turn). */
  unprefilledTokens?: number;
  stateId?: string;
  prefillTokens?: number;
  timings: Record<string, number>;
  error?: string;
  /** Why a skipped job never started, as a short code for the swap path ("image"). */
  skipReason?: string;
  /** The session the job was started for. */
  sessionId?: string;
  /** Why a failed or discarded job ended, as a short code for its `bc_job` event (`failureReason`, "pi_compacted_first"). */
  reason?: string;
  /** Why the warm summary was not used, as a short code ("export_failed", "compactor_busy", ...). */
  warmFallback?: string;
  /** The last reason the swap was refused at the swap line, as a code (`swapBlockerCode`). */
  swapBlocker?: string;
  /** Until when Pi's compaction may be held for this job (set by the first hold, so a later one does not wait again). */
  holdUntil?: number;
}

export function newJob(init: Omit<Job, "state" | "history" | "timings" | "startedAt">, now = Date.now()): Job {
  return { ...init, state: "queued", startedAt: now, history: [{ state: "queued", at: now }], timings: {} };
}

export function transition(job: Job, to: JobState, patch: Partial<Job> = {}, now = Date.now()): Job {
  if (!TRANSITIONS[job.state].includes(to)) throw new Error(`background compaction: ${job.state} -> ${to} is not a transition`);
  Object.assign(job, patch);
  job.state = to;
  job.history.push({ state: to, at: now });
  return job;
}

/** Whether to start a background compaction now. Not when one is already in flight or already spent on this epoch
 * (a failure is not retried until Pi compacts), and not past the swap point, where Pi is about to compact anyway.
 * A skipped job may be followed by another on the same epoch: the caller only starts one once the cut has moved. */
export function shouldStart(input: { job: Job | undefined; epoch: string; tokens: number | null | undefined; thresholds: Thresholds }): boolean {
  const { job, epoch, tokens, thresholds: t } = input;
  if (typeof tokens !== "number" || tokens < t.start || tokens >= t.swap) return false;
  if (!job) return true;
  // A swapped job is finished once its compaction is on the branch, whether or not a request ever verified it.
  if (!TERMINAL.has(job.state) && job.state !== "swapped") return false;
  return job.epoch !== epoch || job.state === "discarded" || job.state === "skipped";
}

export type SwapDecision = { swap: true } | { swap: false; reason: string; quiet?: boolean };

/**
 * Whether the pre-built compaction can replace Pi's, now. Every "no" here means Pi compacts as it always did.
 */
export function swapDecision(input: {
  config: Pick<BackgroundCompactionConfig, "useSummaryWithoutState">;
  job: Job | undefined;
  branchIds: string[];
  epoch: string;
  model: string;
  thinkingLevel: string;
  tokens: number | null | undefined;
  thresholds: Thresholds;
}): SwapDecision {
  const { job, tokens, thresholds: t } = input;
  if (typeof tokens !== "number" || tokens < t.swap) return { swap: false, reason: "below-threshold", quiet: true };
  if (!job) return { swap: false, reason: "no-job", quiet: true };
  if (job.state === "skipped") return { swap: false, reason: `not-ready (${job.skipReason ?? "skipped"})` };
  if (TERMINAL.has(job.state) && job.state !== "failed") return { swap: false, reason: `job-${job.state}`, quiet: true };
  const usable = job.state === "ready" || (input.config.useSummaryWithoutState && job.summary !== undefined && ["prefilling", "parked", "pushing", "failed"].includes(job.state));
  if (!usable) return { swap: false, reason: `not-ready (${job.state})` };
  const stale = staleReason(job, input);
  if (stale) return { swap: false, reason: stale };
  // What the context holds after the swap: the prefilled prefix, the compacted tail the prefill left out, and every
  // token the session has added since the job started. If that is still over the line, Pi has to compact for real.
  const after = (job.prefillTokens ?? 0) + (job.unprefilledTokens ?? 0) + Math.max(0, tokens - (job.tokensAtSnapshot ?? job.tokensAtStart));
  if (job.prefillTokens !== undefined && after >= t.swap) return { swap: false, reason: `still-too-big (~${after} tokens after the swap)` };
  return { swap: true };
}

/** Why a job can no longer be swapped into this session whatever it finishes as, or undefined while it still can. */
export function staleReason(job: Job, input: { branchIds: string[]; epoch: string; model: string; thinkingLevel: string }): string | undefined {
  if (input.epoch !== job.epoch) return "compacted-since";
  if (input.branchIds.length < job.pathIds.length || job.pathIds.some((id, i) => input.branchIds[i] !== id)) return "branch-changed";
  if (input.model !== job.model) return `model-changed (${job.model} -> ${input.model})`;
  if (input.thinkingLevel !== job.thinkingLevel) return `thinking-changed (${job.thinkingLevel} -> ${input.thinkingLevel})`;
  return undefined;
}

/** A job still working toward a swap: not finished, not swapped, not given up on. */
export const IN_FLIGHT: ReadonlySet<JobState> = new Set(["queued", "summarizing", "prefilling", "parked", "pushing", "ready"]);

/** The states a job is seconds from ready in: the grace after Pi's raced summary is done first applies to these. */
export const GRACE_STATES: ReadonlySet<JobState> = new Set(["parked", "pushing", "ready"]);

/** The states after the summary is written: what is left is seconds to a couple of minutes of prefill and push. */
export const FINAL_PHASES: ReadonlySet<JobState> = new Set(["prefilling", "parked", "pushing"]);

/**
 * Whether Pi's threshold compaction, just starting, should be held for this job (with `racePiCompaction` off).
 *
 * Only once the summary is written: a job still summarising has minutes left, and holding Pi for it would add them to
 * Pi's own. Never once the context reading is past the window, and never past the job's `holdUntil`. The swap after
 * the hold is still `swapDecision`'s call.
 */
export function shouldHold(input: { config: Pick<BackgroundCompactionConfig, "waitMs">; job: Job | undefined; tokens: number | null | undefined; contextWindow: number; now?: number }): boolean {
  const { config, job, tokens } = input;
  if (!job || config.waitMs <= 0 || !FINAL_PHASES.has(job.state)) return false;
  if (typeof tokens === "number" && tokens >= input.contextWindow) return false;
  return job.holdUntil === undefined || job.holdUntil > (input.now ?? Date.now());
}

/**
 * Where Pi's context reading comes from. `getContextUsage()` is the last valid reply's provider usage plus chars/4 of
 * every message after it, or, when a context edit or compaction is newer than that reply (or there is no such reply),
 * chars/4 of the whole projected context.
 */
export interface ReadingSource {
  /** The last valid reply's provider-reported context tokens, or undefined when there is none. */
  usageTokens?: number;
  /** A context edit or compaction is newer than that reply: Pi estimates the whole context, the usage is not used. */
  wholeContextEstimate: boolean;
}

export type ReadingKind = "within-window" | "estimate-past-window" | "overflow";

/**
 * What a reading past the window means. Two different things read the same:
 *
 * - `estimate-past-window`: Pi is estimating the whole context at chars/4 (a context edit or compaction since the last
 *   measured reply, or no measured reply at all). That estimate is not a size: it has read 1,289,438 against a 131,072
 *   window, where no request that size was ever sent. It only says Pi is about to compact.
 * - `overflow`: a measured reply plus what has been added since. The measured part was sent; the messages after it
 *   (chars/4, conservative) will be. This is a genuine overflow: the context really is past the window, and a
 *   compaction that keeps those messages does not fit either.
 */
export function classifyReading(tokens: number | null | undefined, contextWindow: number, source: ReadingSource): ReadingKind {
  if (typeof tokens !== "number" || tokens <= contextWindow) return "within-window";
  return source.wholeContextEstimate || source.usageTokens === undefined ? "estimate-past-window" : "overflow";
}

/**
 * The context size to decide with. An estimate past the window is taken as Pi's threshold (Pi compacts now, the size is
 * unknown); a genuine overflow is kept as it is, so a job too big to help is still refused. `atPiThreshold` (Pi has
 * already decided to compact) also lifts a low or missing reading to the swap line.
 */
export function decisionTokens(tokens: number | null | undefined, t: Thresholds, kind: ReadingKind, atPiThreshold = false): number | null | undefined {
  if (kind === "estimate-past-window") return t.pi;
  if (!atPiThreshold || kind === "overflow") return tokens;
  return typeof tokens === "number" ? Math.max(tokens, t.swap) : t.pi;
}

/**
 * How compaction-summary-guard learns that background-compaction answers a compaction, in either load order (Pi keeps
 * the last `session_before_compact` answer). After background-compaction's handler, the event carries
 * `backgroundCompaction` (the job id); before it, the function background-compaction leaves on `globalThis` under this
 * key says whether it is about to hand over a ready job. `globalThis` because extension modules do not reliably share
 * module state.
 */
export const CLAIM_KEY = Symbol.for("pi-ed.background-compaction.claim");

export function answeredByBackgroundCompaction(event: unknown, ctx: unknown): boolean {
  if ((event as { backgroundCompaction?: unknown } | undefined)?.backgroundCompaction !== undefined) return true;
  const claim = (globalThis as Record<symbol, unknown>)[CLAIM_KEY];
  try {
    return typeof claim === "function" && claim(event, ctx) === true;
  } catch {
    return false;
  }
}

/** Pi's summarisation retry policy (`settingsManager.getRetrySettings()`): global then project `retry`, over Pi's
 * defaults (SETTINGS_DEFAULTS.retry in pi-coding-agent). */
export interface RetrySettings {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxAgentDelayMs: number;
}

export function resolveRetrySettings(settingsFiles: Array<unknown>): RetrySettings {
  const resolved: RetrySettings = { enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60_000 };
  for (const file of settingsFiles) {
    const retry = (file as { retry?: Record<string, unknown> } | undefined)?.retry;
    if (!retry) continue;
    if (typeof retry.enabled === "boolean") resolved.enabled = retry.enabled;
    for (const key of ["maxRetries", "baseDelayMs", "maxAgentDelayMs"] as const) if (typeof retry[key] === "number") resolved[key] = retry[key] as number;
  }
  return resolved;
}

/**
 * Add the file lists of the newest compaction on `branch` to `fileOps` when it came from a hook (as every swap does):
 * Pi carries a previous compaction's `readFiles`/`modifiedFiles` forward only from one it wrote itself, so without this
 * the lists stop at the first background compaction. Sets, so a list Pi already carried is harmless.
 */
export function carryHookFileLists(branch: readonly unknown[], fileOps: { read: Set<string>; edited: Set<string> } | undefined): void {
  if (!fileOps) return;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as { type?: unknown; fromHook?: unknown; details?: { readFiles?: unknown; modifiedFiles?: unknown } } | undefined;
    if (entry?.type !== "compaction") continue;
    if (!entry.fromHook) return;
    for (const [files, into] of [
      [entry.details?.readFiles, fileOps.read],
      [entry.details?.modifiedFiles, fileOps.edited],
    ] as const) {
      if (Array.isArray(files)) for (const file of files) if (typeof file === "string") into.add(file);
    }
    return;
  }
}

/**
 * The compacted context cut to end on its last user turn.
 *
 * RustingStrata parks only the prefix the next request repeats, and Qwen4's template strips an assistant turn's
 * reasoning once a user turn follows it - so a context ending on assistant turns with reasoning would be re-rendered
 * differently by the next request and miss. Ending on a user turn is the rule from `docs/kv-handoff-results.md`.
 * The compaction summary is itself a user turn, so there is always one past the system message.
 */
export function cutAtLastUserTurn<T extends { role?: unknown }>(messages: readonly T[]): T[] | undefined {
  for (let i = messages.length - 1; i >= 1; i--) if (messages[i]?.role === "user") return messages.slice(0, i + 1);
  return undefined;
}

/**
 * Whether a rendered request's messages carry an image. RustingStrata's `/v1/state/prefill` refuses any body with one
 * ("image messages cannot be prefilled into a state"), so a job whose prefill would hold one is not worth summarising.
 * Matches the OpenAI-style `image_url` parts pi-ai renders, and any other `*image*` part or `images` list.
 */
export function hasImage(messages: readonly unknown[]): boolean {
  return messages.some((message) => {
    const m = message as { content?: unknown; images?: unknown } | null;
    if (Array.isArray(m?.images) && m.images.length) return true;
    return Array.isArray(m?.content) && m.content.some((part) => typeof (part as { type?: unknown })?.type === "string" && /image/i.test((part as { type: string }).type));
  });
}

/** -1 when `actual` starts with `expected` message for message (as JSON); otherwise the first index that differs. */
export function firstDifference(expected: readonly unknown[], actual: readonly unknown[]): number {
  for (let i = 0; i < expected.length; i++) if (i >= actual.length || JSON.stringify(expected[i]) !== JSON.stringify(actual[i])) return i;
  return -1;
}

const isSystemRole = (message: unknown): boolean => {
  const role = (message as { role?: unknown } | null)?.role;
  return role === "system" || role === "developer";
};

/**
 * `rendered` with its leading system message replaced by the live request's.
 *
 * The extension renders the post-compaction context from the system message `context_with_system` saw, but that is
 * not what the provider sends: a `before_agent_start` handler that returns `systemPrompt` (pi-team-room appends its
 * "## Shared team room" block that way) makes Pi project a forced head onto the request after the context handlers
 * run, and that forced text is built from freshly ordered sections, while the transcript's message replays them in
 * the order they were first recorded. The live payload's message 0 is what the request after the swap carries too
 * (Pi rebuilds the same head for it), so the prefill uses it, the same way it uses the live tools.
 */
export function withLiveSystemMessage<T>(rendered: readonly T[], liveMessages: readonly unknown[] | undefined): T[] {
  const live = liveMessages?.[0];
  if (!rendered.length || !isSystemRole(rendered[0]) || !isSystemRole(live)) return [...rendered];
  return [JSON.parse(JSON.stringify(live)) as T, ...rendered.slice(1)];
}

/** Where two messages first differ, for the log: both lengths (as JSON), the offset and `radius` characters either
 * side of it from each. Only ever called on system messages, whose text is not transcript content. */
export function describeDifference(expected: unknown, actual: unknown, radius = 200): string {
  const a = JSON.stringify(expected) ?? "undefined";
  const b = JSON.stringify(actual) ?? "undefined";
  let at = 0;
  while (at < a.length && at < b.length && a[at] === b[at]) at++;
  const around = (text: string) => JSON.stringify(text.slice(Math.max(0, at - radius), at + radius));
  return `expected ${a.length} chars, actual ${b.length} chars, first difference at ${at}: expected ${around(a)} actual ${around(b)}`;
}

/** The fields of a provider body that change the rendered prompt (see compaction-summary-guard's RENDER_FIELDS). */
export const RENDER_FIELDS = ["chat_template_kwargs", "chat_template_args", "reasoning_effort", "reasoning", "thinking", "thinking_budget", "thinking_token_budget", "tools"] as const;

export function renderFieldsDiffer(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  return RENDER_FIELDS.filter((field) => JSON.stringify(a[field]) !== JSON.stringify(b[field]));
}

/** The `/v1/state/prefill` body: the live request exactly as Pi sends it (tools, reasoning_effort, template flags), with
 * the compacted messages, and nothing that asks for a reply. */
export function prefillBody(livePayload: Record<string, unknown>, messages: unknown[]): Record<string, unknown> {
  const { stream: _stream, stream_options: _options, ...rest } = livePayload;
  return { ...rest, messages };
}

/** A cross-process slot: one lock file per slot under `dir`, holding the owner's pid. A file whose pid is gone is stale
 * and taken over. Returns the lock path, or undefined when every slot is held. */
export function acquireSlot(dir: string, max: number, pid = process.pid, alive: (pid: number) => boolean = pidAlive): string | undefined {
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < max; i++) {
    const path = join(dir, `slot-${i}.lock`);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, "wx");
        writeSync(fd, String(pid));
        closeSync(fd);
        return path;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const owner = Number.parseInt(readIfPresent(path) ?? "", 10);
        if (Number.isFinite(owner) && alive(owner)) break;
        try {
          unlinkSync(path);
        } catch {
          // Someone else took it over first; the next attempt finds out.
        }
      }
    }
  }
  return undefined;
}

export function releaseSlot(path: string | undefined): void {
  if (!path) return;
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** One log line's worth of a job: state, then the numbers that matter at that state. */
export function describeJob(job: Job): string {
  if (job.state === "skipped") return `job ${job.id} skipped: ${job.error ?? job.skipReason}; Pi compacts as usual`;
  const parts: string[] = [`job ${job.id} ${job.state}`];
  if (job.state !== "queued") parts.push(`t+${((job.history.at(-1)!.at - job.startedAt) / 1000).toFixed(1)}s`);
  if (job.state === "queued") parts.push(`at ${job.tokensAtStart} tokens, keeping from entry ${job.firstKeptEntryId}`);
  if (job.state === "prefilling") parts.push(`summary ${job.summary?.length ?? 0} chars`, `${job.messages?.length ?? 0} messages to prefill`);
  if (job.state === "parked") parts.push(`state ${job.stateId} parked on the compactor: ${job.prefillTokens} tokens; topping up until the push line`);
  if (job.state === "pushing") parts.push(`state ${job.stateId} parked on the compactor: ${job.prefillTokens} tokens`);
  if (job.state === "ready") parts.push(Object.entries(job.timings).map(([name, ms]) => `${name} ${(ms / 1000).toFixed(1)}s`).join(" "));
  if (job.error) parts.push(`error: ${job.error}`);
  return parts.join(", ");
}

// ---------------------------------------------------------------------------------------------------------------------
// Requests that continue a history.
//
// RustingStrata keeps a request's state after its history and reuses a parked state only when a prompt starts with all
// of it (no partial reuse: the DeltaNet state is only valid at its own position). Both servers run with
// `--preserve-thinking` (its default), so a history renders the same whatever follows it: every assistant turn keeps
// its reasoning, and one more turn after the live messages - the warm summary's instruction, a top-up's new messages -
// starts with exactly the live request's history. Under `--preserve-thinking false` the template drops the reasoning of
// replies before the last user turn, `/v1/state/prefill` reports `trimmed`, and the extension falls back (the cold
// summary; no top-up).

/** The last message of a list as the provider rendered it, if it is an assistant turn: the server then continues that
 * reply rather than keeping a history before a new one. */
const endsOnAssistant = (messages: readonly unknown[]): boolean => (messages.at(-1) as { role?: unknown } | undefined)?.role === "assistant";

/** Why a live message list cannot be exported for a warm summary, or undefined when it can. */
export function warmBlocker(messages: readonly unknown[]): string | undefined {
  if (!messages.length) return "no live request";
  if (endsOnAssistant(messages)) return "the live request ends on an assistant turn";
  if (hasImage(messages)) return "an image in the live history";
  return undefined;
}

/** Where the push happens: `pushLeadTokens` before the swap line, never before the start line. */
export function pushLine(config: Pick<BackgroundCompactionConfig, "pushLeadTokens">, t: Thresholds): number {
  return Math.max(t.start, t.swap - config.pushLeadTokens);
}

/** Whether a top-up is due: the context grew `topUpMinTokens` since the last snapshot, or it reached the push line. */
export function topUpDue(input: { config: Pick<BackgroundCompactionConfig, "topUpMinTokens" | "pushLeadTokens">; job: Job; tokens: number | null | undefined; thresholds: Thresholds }): "push" | "top-up" | undefined {
  const { config, job, tokens, thresholds: t } = input;
  if (job.state !== "parked" || typeof tokens !== "number") return undefined;
  if (tokens >= pushLine(config, t)) return "push";
  if (tokens - (job.tokensAtSnapshot ?? job.tokensAtStart) >= config.topUpMinTokens) return "top-up";
  return undefined;
}

/**
 * Pi's summarisation request split into the part that carries the history (which the warm path replaces with the live
 * conversation itself) and the instructions after it. `history`: Pi's main summary (`<conversation>...</conversation>`,
 * then an optional `<previous-summary>`, then the prompt); `turn-prefix`: the split-turn summary (`# Conversation`,
 * then `# Instructions`). Undefined for a text in neither shape (a newer Pi): the caller falls back to the cold path.
 */
export function splitSummaryPrompt(text: string): { kind: "history" | "turn-prefix"; instructions: string } | undefined {
  if (text.startsWith("<conversation>\n")) {
    const end = text.lastIndexOf("\n</conversation>\n\n");
    if (end < 0) return undefined;
    return { kind: "history", instructions: text.slice(end + "\n</conversation>\n\n".length) };
  }
  if (text.startsWith("# Conversation\n")) {
    const end = text.lastIndexOf("\n\n# Instructions\n");
    if (end < 0) return undefined;
    return { kind: "turn-prefix", instructions: text.slice(end + "\n\n# Instructions\n".length) };
  }
  return undefined;
}

/** The text of a summarisation request's user turn (Pi's context: its summariser system message, then that turn). */
export function summaryPromptText(context: { messages?: unknown[] } | undefined): string {
  const messages = (context?.messages ?? []) as Array<{ role?: unknown; content?: unknown }>;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) return m.content.map((part: any) => (part?.type === "text" ? String(part.text ?? "") : "")).join("");
  }
  return "";
}

/** A message named for the model by its role and its first words, to mark where the summary stops. */
export function messageSnippet(message: unknown, chars = 160): string {
  const m = message as { role?: unknown; content?: unknown; toolName?: unknown } | null;
  const role = String(m?.role ?? "message");
  let text = "";
  if (typeof m?.content === "string") text = m.content;
  else if (Array.isArray(m?.content)) {
    text = m.content
      .map((part: any) => (part?.type === "text" ? part.text : part?.type === "toolCall" ? `${part.name}(${JSON.stringify(part.arguments ?? {})})` : ""))
      .filter(Boolean)
      .join(" ");
  }
  text = text.replace(/\s+/g, " ").trim();
  const label = role === "toolResult" ? `tool result${m?.toolName ? ` (${String(m.toolName)})` : ""}` : role === "assistant" ? "assistant message" : `${role} message`;
  return `the ${label} that begins "${text.slice(0, chars)}${text.length > chars ? "…" : ""}"`;
}

export const WARM_HEADER =
  "[Context compaction, not a message from the user. Do NOT continue the task, do NOT call any tools and do NOT answer questions from the conversation: ONLY write the summary described below.]";

/**
 * The final user turn of a warm summary: the scope (which part of the conversation above the summary covers, since the
 * rest stays in the context verbatim after it) and Pi's own instructions, unchanged, so the summary keeps Pi's format.
 */
export function warmInstruction(kind: "history" | "turn-prefix", instructions: string, scope: { from?: string; until: string }): string {
  const range =
    kind === "history"
      ? `Summarize the conversation above from its start up to, but not including, ${scope.until}. That message and everything after it stays in the context verbatim after your summary, so leave it out.`
      : `Summarize only the messages above from ${scope.from ?? "the start of the current turn"} up to, but not including, ${scope.until}. They are the start of a turn that is being cut: everything before them is summarized separately, everything from ${scope.until.replace(/^the /, "that ")} on stays verbatim.`;
  return `${WARM_HEADER}\n\n${range}\n\n${instructions}`;
}

/** The warm summary request: the live request's render fields and messages, plus the instruction turn. `tool_choice: "none"` only stops the server parsing calls; the tools stay in the prompt. */
export function warmSummaryBody(livePayload: Record<string, unknown>, liveMessages: unknown[], instruction: string, options: { maxTokens: number; thinkingBudget: number }): Record<string, unknown> {
  const body = prefillBody(livePayload, [...liveMessages, { role: "user", content: instruction }]);
  return {
    ...body,
    stream: false,
    tool_choice: "none",
    max_tokens: options.maxTokens,
    ...(options.thinkingBudget > 0 ? { thinking_budget: options.thinkingBudget } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The structured outcome of a job: one JSON line per job, for VictoriaLogs (LogsQL over `event:bc_job`).
//
// Counts, timings and short codes only. Never a message, a summary or an error text: an error can carry a server's
// reply, and the sessions are private transcripts.

export const JOB_EVENT = "bc_job";

export type JobResult = "swapped" | "discarded" | "failed" | "skipped";

/** The first request after a swap, as `message_end` saw it. */
export interface SwapOutcome {
  /** The session's context tokens when the compaction was appended. */
  tokensAtSwap?: number;
  /** From the swap to the end of the first reply, and from that reply's request to its first streamed token and end. */
  swapToReplyMs?: number;
  ttftMs?: number;
  replyMs?: number;
  promptTokens?: number;
  cachedTokens?: number;
}

/** A failed job's reason, from the state it failed in. */
export function failureReason(state: JobState, timedOut: boolean): string {
  if (timedOut) return "timeout";
  return { queued: "precheck_failed", summarizing: "summary_failed", prefilling: "prefill_failed", pushing: "push_failed" }[state as string] ?? `${state}_failed`;
}

/** `swapDecision`'s reason as a code: "not-ready (pushing)" -> "not_ready_pushing", "still-too-big (~12000 ...)" -> "still_too_big". */
export function swapBlockerCode(reason: string): string {
  const match = /^([a-z-]+)(?: \(([a-z]+)\))?/.exec(reason);
  return (match ? [match[1], match[2]].filter(Boolean).join("_") : "unknown").replace(/-/g, "_");
}

const WARM_BLOCKER_CODES: Record<string, string> = {
  "no live request": "no_live_request",
  "the live request ends on an assistant turn": "ends_on_assistant",
  "an image in the live history": "image",
};
/** `warmBlocker`'s reason as a code. */
export const warmBlockerCode = (blocker: string): string => WARM_BLOCKER_CODES[blocker] ?? "blocked";

const snake = (name: string): string => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** The `bc_job` event for a job that just reached an outcome. Undefined fields are left out of the line. */
export function jobEvent(
  job: Job,
  outcome: { result: JobResult; reason: string; host: string; compactorModel?: string; piReason?: string; swap?: SwapOutcome },
  now = Date.now(),
): Record<string, string | number | undefined> {
  const swap = outcome.swap ?? {};
  const prompt = swap.promptTokens;
  const cached = swap.cachedTokens;
  const ended = ["failed", "discarded"].includes(outcome.result) ? job.history.at(-2)?.state : undefined;
  return {
    ts: new Date(now).toISOString(),
    msg: JOB_EVENT,
    event: JOB_EVENT,
    session: job.sessionId,
    job: Number(job.id),
    host: outcome.host,
    model: job.model,
    compactor_model: outcome.compactorModel,
    thinking: job.thinkingLevel,
    result: outcome.result,
    reason: outcome.reason,
    ended_in: ended,
    pi_reason: outcome.piReason,
    swap_blocker: job.swapBlocker,
    path: job.summaryPath,
    warm_fallback: job.warmFallback,
    tokens_at_start: job.tokensAtStart,
    prefill_tokens: job.prefillTokens,
    unprefilled_tokens: job.unprefilledTokens,
    top_ups: job.topUps ?? 0,
    ...Object.fromEntries(Object.entries(job.timings).map(([name, ms]) => [`${snake(name)}_ms`, ms])),
    total_ms: now - job.startedAt,
    tokens_at_swap: swap.tokensAtSwap,
    swap_to_reply_ms: swap.swapToReplyMs,
    ttft_ms: swap.ttftMs,
    reply_ms: swap.replyMs,
    prompt_tokens: prompt,
    cached_tokens: cached,
    uncached_tokens: prompt !== undefined && cached !== undefined ? prompt - cached : undefined,
    cached_ratio: prompt && cached !== undefined ? Math.round((cached / prompt) * 1000) / 1000 : undefined,
  };
}
