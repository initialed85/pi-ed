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
 *   queued -> summarizing -> prefilling -> pushing -> ready -> swapped -> verified
 *        \___________\____________\___________\________\-> failed | discarded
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
  /** One line per state change, for `tail -f`. */
  logFile: string;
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
    logFile: join(agentDir(env), "background-compaction.log"),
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

export type JobState = "queued" | "summarizing" | "prefilling" | "pushing" | "ready" | "swapped" | "verified" | "failed" | "discarded" | "skipped";

const TRANSITIONS: Record<JobState, JobState[]> = {
  queued: ["summarizing", "failed", "discarded", "skipped"],
  summarizing: ["prefilling", "failed", "discarded"],
  prefilling: ["pushing", "failed", "discarded"],
  pushing: ["ready", "failed", "discarded"],
  ready: ["swapped", "discarded"],
  swapped: ["verified"],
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
  /** Estimated tokens of the compacted context that were left out of the prefill (after its last user turn). */
  unprefilledTokens?: number;
  stateId?: string;
  prefillTokens?: number;
  timings: Record<string, number>;
  error?: string;
  /** Why a skipped job never started, as a short code for the swap path ("image"). */
  skipReason?: string;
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
  const usable = job.state === "ready" || (input.config.useSummaryWithoutState && job.summary !== undefined && ["prefilling", "pushing", "failed"].includes(job.state));
  if (!usable) return { swap: false, reason: `not-ready (${job.state})` };
  if (input.epoch !== job.epoch) return { swap: false, reason: "compacted-since" };
  if (input.branchIds.length < job.pathIds.length || job.pathIds.some((id, i) => input.branchIds[i] !== id)) return { swap: false, reason: "branch-changed" };
  if (input.model !== job.model) return { swap: false, reason: `model-changed (${job.model} -> ${input.model})` };
  if (input.thinkingLevel !== job.thinkingLevel) return { swap: false, reason: `thinking-changed (${job.thinkingLevel} -> ${input.thinkingLevel})` };
  // What the context holds after the swap: the prefilled prefix, the compacted tail the prefill left out, and every
  // token the session has added since the job started. If that is still over the line, Pi has to compact for real.
  const after = (job.prefillTokens ?? 0) + (job.unprefilledTokens ?? 0) + Math.max(0, tokens - job.tokensAtStart);
  if (job.prefillTokens !== undefined && after >= t.swap) return { swap: false, reason: `still-too-big (~${after} tokens after the swap)` };
  return { swap: true };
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
  if (job.state === "pushing") parts.push(`state ${job.stateId} parked on the compactor: ${job.prefillTokens} tokens`);
  if (job.state === "ready") parts.push(Object.entries(job.timings).map(([name, ms]) => `${name} ${(ms / 1000).toFixed(1)}s`).join(" "));
  if (job.error) parts.push(`error: ${job.error}`);
  return parts.join(", ");
}
