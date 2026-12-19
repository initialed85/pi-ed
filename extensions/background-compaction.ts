/**
 * Background compaction: the next compaction is built on a second server while the session keeps working, and
 * swapped in when Pi would have compacted, so the session never stalls on the summary or the prefill.
 *
 * Off unless asked for (`PI_ED_BACKGROUND_COMPACTION=1`, or `"enabled": true` in `~/.pi/agent/background-compaction.json`;
 * every knob is in `lib/background-compaction.ts`).
 *
 * What happens, per session whose model is served by the main RustingStrata box:
 *
 * 1. At `turn_end`, once the context passes the start threshold (default 70% of the window), a job takes a snapshot
 *    of the branch and runs Pi's own `prepareCompaction` on it (same cut point, same file lists).
 * 2. On the compactor (the Mac) it writes the summary with Pi's own `compact()`: the same prompt and format as Pi's
 *    compaction, sent to a copy of the session's model pointed at the compactor. With `warmSummary` (the default) the
 *    summary is a continuation of the session itself rather than the history re-serialised as text and prefilled cold:
 *    before the session's next request, `POST /v1/state/prefill` of the live request on the main box parks the
 *    session's own state (a cache hit there, see `exportLive`), `/push` sends it to the compactor, and each of Pi's
 *    summarisation requests becomes the live messages plus one user turn carrying Pi's own prompt (`warmSummary`),
 *    which the compactor starts from that state. Any failure falls back to the cold summary.
 * 3. It builds the context Pi would have after that compaction (`buildSessionProjection` over the branch plus a
 *    preview compaction entry), renders it through the session's own provider (`onPayload`, thrown before anything
 *    leaves), so the messages are byte for byte what Pi will send, puts the live request's system message first (a
 *    forced prompt from `before_agent_start` reaches only the provider payload), and cuts it at its last user turn.
 * 4. `POST /v1/state/prefill` on the compactor with the live request's own tools, reasoning_effort and template flags,
 *    then `POST /v1/state/{id}/push` to the main box. With `topUp` (the default) the state stays on the compactor and
 *    follows the session: every `topUpMinTokens` of growth, the post-swap context as it now stands is prefilled there
 *    (only what was added; `topUp`), and it is pushed once, `pushLeadTokens` before the swap line, so the main box has
 *    little left to prefill after the swap.
 * 5. At the `turn_end` (or `agent_before_settle`) where the context reaches Pi's threshold less a margin, if the job is
 *    ready and still valid (same branch prefix, no compaction since, same model and thinking level, small enough after),
 *    it appends the compaction entry itself. Pi's own threshold check then finds nothing to do, so no other compactor
 *    (pi-vcc, the summary guard) runs. Otherwise nothing is appended and Pi compacts as it would have, with one change:
 *    wherever Pi compacts (after a turn, after the run, before a new prompt's first request), `session_before_compact`
 *    hands it the job if it is ready, and if it is still in flight writes Pi's own summary there and races the two
 *    (`racePiCompaction`): the first usable one is the compaction and the other is aborted.
 *    A job that can no longer be swapped in (another branch, a compaction since, another model) is discarded at the next
 *    boundary and its requests on the compactor aborted, rather than left running to the end.
 * 6. The first request after the swap is checked: its messages must start with the prefilled ones, and its usage
 *    should show the prefilled tokens as cached.
 *
 * Nothing waits on the compactor but Pi's own compaction, and only for as long as Pi's summary takes (or `waitMs`): every
 * other step runs off the event handlers, and a job that is not ready in time is simply not used.
 * One line per state change goes to `~/.pi/agent/background-compaction.log` (and to the UI), and one
 * JSON line per job outcome (`"event":"bc_job"`, counts and timings only: `jobEvent`) to the log and to `eventSink`.
 */
import { buildSessionProjection, calculateContextTokens, compact, convertToLlm, estimateTokens, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";

import { compactionExperimentsEnabled } from "../lib/compaction-experiments.ts";
import {
  CLAIM_KEY,
  FINAL_PHASES,
  GRACE_STATES,
  IN_FLIGHT,
  RENDER_FIELDS,
  TERMINAL,
  acquireSlot,
  carryHookFileLists,
  classifyReading,
  decisionTokens,
  resolveRetrySettings,
  shouldHold,
  staleReason,
  agentDir,
  cutAtLastUserTurn,
  messageSnippet,
  pushLine,
  splitSummaryPrompt,
  summaryPromptText,
  topUpDue,
  warmBlocker,
  warmBlockerCode,
  warmInstruction,
  warmSummaryBody,
  describeDifference,
  describeJob,
  failureReason,
  firstDifference,
  hasImage,
  isRooterModel,
  jobEvent,
  loadConfig,
  newJob,
  prefillBody,
  releaseSlot,
  renderFieldsDiffer,
  resolveCompactionSettings,
  servesModel,
  shouldStart,
  swapBlockerCode,
  swapDecision,
  thresholds,
  transition,
  withLiveSystemMessage,
  type BackgroundCompactionConfig,
  type Job,
  type JobResult,
  type JobState,
  type ReadingSource,
  type SwapOutcome,
  type Thresholds,
} from "../lib/background-compaction.ts";

type AnyRecord = Record<string, any>;
type PrepareCompaction = (pathEntries: unknown[], settings: unknown) => AnyRecord | undefined;
type PostJson = (url: string, key: string, body: unknown, signal: AbortSignal) => Promise<AnyRecord>;
type GetJson = (url: string, key: string, signal: AbortSignal) => Promise<AnyRecord>;

/**
 * Pi's `prepareCompaction`, which the package does not export. It is a pure function of the branch and the settings,
 * and using Pi's own is what makes the background cut point the one Pi would have chosen. Found next to the running
 * CLI (`process.argv[1]` resolves to `.../pi-coding-agent/dist/cli.js`) or in the managed install; when neither
 * exists, the extension stands down with a log line rather than guessing at a cut point.
 */
export async function loadPrepareCompaction(env: NodeJS.ProcessEnv = process.env): Promise<PrepareCompaction | undefined> {
  const tail = join("core", "compaction", "compaction.js");
  const candidates: string[] = [];
  try {
    if (process.argv[1]) candidates.push(join(dirname(realpathSync(process.argv[1])), tail));
  } catch {
    // Not a file (a REPL, a test runner's own entry): try the next one.
  }
  const root = env.PI_MANAGED_INSTALL_ROOT;
  if (root) {
    try {
      const version = readFileSync(join(root, "current-version"), "utf8").trim();
      candidates.push(join(root, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", tail));
    } catch {
      // No managed install.
    }
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const module = (await import(pathToFileURL(candidate).href)) as { prepareCompaction?: PrepareCompaction };
      if (typeof module.prepareCompaction === "function") return module.prepareCompaction;
    } catch {
      // Try the next one.
    }
  }
  return undefined;
}

/** JSON over node:http, not fetch: a push holds the request open for the whole transfer (minutes over Wi-Fi), and
 * fetch's default headers timeout is 300 s. */
function httpJson(method: "GET" | "POST", url: string, key: string, body: unknown, signal: AbortSignal): Promise<AnyRecord> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const target = new URL(url);
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(
      target,
      {
        method,
        signal,
        headers: { Authorization: `Bearer ${key}`, ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 0) >= 400) return reject(new Error(`${method} ${target.pathname}: HTTP ${res.statusCode} ${text.slice(0, 300)}`));
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error(`${method} ${target.pathname}: not JSON: ${text.slice(0, 200)}`));
          }
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

const latestCompactionId = (branch: AnyRecord[]): string => {
  for (let i = branch.length - 1; i >= 0; i--) if (branch[i]?.type === "compaction") return String(branch[i].id);
  return "root";
};

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export interface BackgroundCompactionDeps {
  config?: BackgroundCompactionConfig;
  prepareCompaction?: PrepareCompaction;
  compact?: typeof compact;
  postJson?: PostJson;
  getJson?: GetJson;
  /** Directory of the cross-process slot locks. */
  slotDir?: string;
  slotPollMs?: number;
  /** How often a held or racing compaction looks at the job. */
  waitPollMs?: number;
}

export function createBackgroundCompaction(deps: BackgroundCompactionDeps = {}) {
  return function backgroundCompaction(pi: ExtensionAPI): void {
    const config = deps.config ?? loadConfig(process.cwd());
    // A claim left by an earlier load in this process would answer for a job that no longer exists.
    delete (globalThis as Record<symbol, unknown>)[CLAIM_KEY];
    if (!config.enabled) return;

    const postJson: PostJson = deps.postJson ?? ((url, key, body, signal) => httpJson("POST", url, key, body, signal));
    const getJson: GetJson = deps.getJson ?? ((url, key, signal) => httpJson("GET", url, key, undefined, signal));
    const runCompact = deps.compact ?? compact;
    const slotDir = deps.slotDir ?? join(agentDir(), "background-compaction", "slots");
    const slotPollMs = deps.slotPollMs ?? 2000;
    const waitPollMs = deps.waitPollMs ?? 250;

    let prepare: PrepareCompaction | undefined = deps.prepareCompaction;
    let prepareMissing = false;
    if (!prepare) {
      void loadPrepareCompaction().then((found) => {
        prepare = found;
        prepareMissing = !found;
      });
    }

    let job: Job | undefined;
    let controller: AbortController | undefined;
    let slot: string | undefined;
    let jobCount = 0;
    let latestCtx: AnyRecord | undefined;
    /** The leading system message of the last request, as `context_with_system` handed it over. */
    let lastSystem: unknown;
    /** The last request body exactly as the provider built it: tools, reasoning_effort, template flags. */
    let lastLive: AnyRecord | undefined;
    let lastNote: string | undefined;
    let compactorModelId: string | undefined;
    /** What the first request after a swap is checked against, and when its steps happened (for the `bc_job` event). */
    let pendingCheck:
      | { fields: AnyRecord; prefixChecked: boolean; matched?: boolean; swappedAt: number; tokensAtSwap?: number; requestAt?: number; firstTokenAt?: number }
      | undefined;
    let shuttingDown = false;
    /** The job just handed to Pi from `session_before_compact`, until Pi reports the compaction it appended. */
    let handedOver: Job | undefined;
    /** The session's context tokens and thresholds at the last boundary, for a job that finishes between two. */
    let latest: { tokens: number | null | undefined; thresholds: Thresholds } | undefined;
    /** A top-up (or the push after it) is in flight: one at a time. */
    let topUpBusy = false;
    /** The push line was reached while a top-up was in flight: push as soon as it finishes. */
    let pushWanted = false;

    /** `fileOnly` keeps a long diagnostic out of the UI. */
    const log = (line: string, fileOnly = false): void => {
      let sid = "--------";
      try {
        sid = String(latestCtx?.sessionManager?.getSessionId?.() ?? sid).slice(0, 8);
      } catch {
        // A stale context after a session switch; the id is only a label.
      }
      try {
        mkdirSync(dirname(config.logFile), { recursive: true });
        appendFileSync(config.logFile, `${new Date().toISOString()} [background-compaction ${sid}] ${line}\n`);
      } catch {
        // Logging is not worth failing a turn for.
      }
      if (fileOnly) return;
      try {
        latestCtx?.ui?.notify?.(`Background compaction: ${line}`, "info");
      } catch {
        // No UI (print/json mode).
      }
    };
    /** The job's `bc_job` event: one JSON line to the log file and to `eventSink` (the container log in a pod). */
    const emit = (target: Job, result: JobResult, reason: string, extra: { piReason?: string; swap?: SwapOutcome } = {}): void => {
      const line = `${JSON.stringify(jobEvent(target, { result, reason, host: hostname(), compactorModel: compactorModelId, ...extra }))}\n`;
      for (const file of [config.logFile, config.eventSink]) {
        if (!file) continue;
        try {
          appendFileSync(file, line);
        } catch {
          // No container log here (not in a container, or not ours to write): the log file has it.
        }
      }
    };
    /** A swapped job whose first reply never came (the session ended, or the next job started first). */
    const emitUnverified = (target: Job | undefined): void => {
      if (target?.state !== "swapped") return;
      emit(target, "swapped", "unverified", { swap: { tokensAtSwap: pendingCheck?.tokensAtSwap } });
    };
    /** Logged once until it changes: a reason that holds for twenty turns is one fact, not twenty. */
    const note = (line: string): void => {
      if (line === lastNote) return;
      lastNote = line;
      log(line);
    };
    /** False when the job was replaced or has already moved somewhere this cannot follow (a discard mid-flight). */
    const move = (target: Job, to: JobState, patch: Partial<Job> = {}, piReason?: string): boolean => {
      if (job !== target) return false;
      try {
        transition(target, to, patch);
      } catch {
        return false;
      }
      log(describeJob(target));
      if (to === "failed" || to === "discarded" || to === "skipped") emit(target, to, target.reason ?? target.skipReason ?? to, { piReason });
      return true;
    };

    /** Give up on the job: abort whatever it has in flight on either server first (a summary, a prefill, a push), so a
     * job nobody will use stops holding the compactor, then record why. */
    const discard = (target: Job, patch: Partial<Job>, piReason?: string): boolean => {
      if (job !== target) return false;
      pushWanted = false;
      controller?.abort();
      return move(target, "discarded", patch, piReason);
    };

    const view = (ctx: AnyRecord) => {
      const model = ctx.model as AnyRecord | undefined;
      if (!model || !isRooterModel(model) || !servesModel(config, model.baseUrl)) return undefined;
      const usage = ctx.getContextUsage?.() as { tokens: number | null; contextWindow: number } | undefined;
      const settingsFiles = [readJson(join(agentDir(), "settings.json")), readJson(join(String(ctx.cwd ?? process.cwd()), ".pi", "settings.json"))];
      const settings = resolveCompactionSettings(settingsFiles, `${model.provider}/${model.id}`);
      if (!settings.enabled) return undefined; // Pi never compacts on its own here, so there is nothing to pre-empt.
      const branch = ctx.sessionManager.getBranch() as AnyRecord[];
      return {
        // Captured now, not read later: a job outlives the handler, and a ctx goes stale after a session switch.
        registry: ctx.modelRegistry as AnyRecord,
        sessionId: String(ctx.sessionManager.getSessionId()),
        model,
        settings,
        branch,
        tokens: usage?.tokens,
        retry: resolveRetrySettings(settingsFiles),
        contextWindow: Number(usage?.contextWindow ?? model.contextWindow),
        thresholds: thresholds(config, usage?.contextWindow ?? model.contextWindow, settings.reserveTokens) as Thresholds,
        epoch: latestCompactionId(branch),
        modelKey: `${model.provider}/${model.id}`,
        thinking: String(ctx.thinkingLevel ?? "off"),
      };
    };
    type View = NonNullable<ReturnType<typeof view>>;

    /** The request body the session's provider would build for `messages`, without sending it. */
    const render = async (v: View, messages: unknown[]): Promise<AnyRecord> => {
      let payload: AnyRecord | undefined;
      const stream = v.registry.streamSimple(v.model, { messages }, {
        reasoning: v.thinking === "off" ? undefined : v.thinking,
        sessionId: v.sessionId,
        apiKey: config.mainKey,
        onPayload: (built: unknown) => {
          payload = clone(built as AnyRecord);
          throw new Error("background-compaction: render only, not sent");
        },
      });
      try {
        for await (const _event of stream) {
          // Drained only so the stream settles; the payload is all this wanted.
        }
      } catch {
        // The thrown render-only error, surfaced as a stream error.
      }
      if (!payload) throw new Error("the provider never built a request to render");
      return payload;
    };

    const waitForSlot = async (signal: AbortSignal): Promise<string> => {
      for (;;) {
        signal.throwIfAborted();
        const held = acquireSlot(slotDir, config.maxConcurrent);
        if (held) return held;
        await new Promise((resolve) => setTimeout(resolve, slotPollMs));
      }
    };

    type Snapshot = { prep: AnyRecord; system: unknown; live: AnyRecord; branch: AnyRecord[] };
    /** The session's live state, exported from the main server for a warm summary. */
    type WarmExport = { stateId: string; tokens: number; reused: number; messages: AnyRecord[] };
    type Compaction = { summary: string; firstKeptEntryId: string; tokensBefore: unknown; details: unknown };

    /** The messages a job prefills for `compaction`: the context Pi will build once it is appended (Pi's own
     * projection), rendered by the session's provider, led by the live request's own system message (see
     * `withLiveSystemMessage`) and cut at its last user turn. The pre-check before the summary and the prefill after it
     * both come through here, so the check sees exactly what would be sent. */
    const prefillMessages = async (target: Job, v: View, snapshot: Pick<Snapshot, "branch" | "system" | "live">, compaction: Compaction) => {
      const timestamp = new Date().toISOString();
      // Pi's appendCompaction stores the branch's current system message on the entry, and its projection leads with
      // it; without it the preview led with the captured system message and then replayed every later system patch
      // on top of it, which is what "the rendered system message differs" kept reporting.
      const systemMessage = getCurrentSystemMessage(buildSessionProjection(snapshot.branch as never).messages as never);
      const preview = {
        type: "compaction",
        id: `background-compaction-${target.id}`,
        parentId: snapshot.branch.at(-1)?.id ?? null,
        timestamp,
        ...compaction,
        fromHook: true,
        ...(systemMessage ? { systemMessage: { ...systemMessage, timestamp: new Date(timestamp).getTime() } } : {}),
      };
      const projection = buildSessionProjection([...snapshot.branch, preview] as never, preview.id);
      const projected = convertToLlm(projection.messages);
      const rendered = await render(v, systemMessage ? projected : [snapshot.system, ...projected]);
      const renderedSystem = (rendered.messages as AnyRecord[])[0];
      const full = withLiveSystemMessage(rendered.messages as AnyRecord[], snapshot.live.messages);
      const messages = cutAtLastUserTurn(full);
      if (!messages) throw new Error("the compacted context has no user turn to end on");
      return { rendered, messages, renderedSystem, full };
    };

    const compactionOf = (target: Job): Compaction => ({ summary: target.summary ?? "", firstKeptEntryId: target.firstKeptEntryId, tokensBefore: (target.details as AnyRecord | undefined)?.tokensBefore, details: target.details });

    /**
     * The warm summary's first step, run before the session's next request (the boundary awaits it): park the session's
     * own state on the main server with `/v1/state/prefill` of the live request itself. Its history is exactly what the
     * session's slot saved, so this is a cache hit there: no prefill, a host copy of the state. It has to run before the
     * next request, which would extend that state in place.
     * If the state was evicted it prefills it, which is the work the next request would have done anyway, and the next
     * request then starts from it.
     */
    const exportLive = async (target: Job, live: AnyRecord): Promise<WarmExport | undefined> => {
      const messages = (live.messages ?? []) as AnyRecord[];
      const skip = (why: string, code: string): undefined => {
        target.warmFallback = code;
        log(`job ${target.id}: warm summary not possible (${why}); writing it cold`);
      };
      const blocker = warmBlocker(messages);
      if (blocker) return skip(blocker, warmBlockerCode(blocker));
      const at = Date.now();
      try {
        const parked = await postJson(`${config.mainUrl}/v1/state/prefill`, config.mainKey, prefillBody(live, messages), AbortSignal.timeout(config.warmExportTimeoutMs));
        target.timings.export = Date.now() - at;
        const tokens = Number(parked.tokens);
        const reused = Number(parked.reused ?? 0);
        log(`job ${target.id}: exported the session's state on the main server: ${tokens} tokens, ${reused} of them from its cache, in ${(target.timings.export / 1000).toFixed(1)}s`);
        if (parked.trimmed) return skip(`the main server trimmed the export by ${parked.trimmed} tokens`, "export_trimmed");
        return { stateId: String(parked.id), tokens, reused, messages };
      } catch (error) {
        return skip(`exporting from the main server failed after ${((Date.now() - at) / 1000).toFixed(1)}s: ${error instanceof Error ? error.message : String(error)}`, "export_failed");
      }
    };

    /** The first message of the entry the compaction keeps from, as Pi's projection holds it. */
    const firstKeptMessage = (branch: AnyRecord[], firstKeptEntryId: string): unknown => {
      const projection = buildSessionProjection(branch as never) as unknown as { entries?: Array<{ sourceEntry?: AnyRecord; messages?: unknown[] }> };
      return projection.entries?.find((e) => String(e.sourceEntry?.id) === firstKeptEntryId)?.messages?.[0];
    };

    /**
     * The summary as one more turn of the session itself: the exported state pushed to the compactor, then Pi's own
     * `compact()` with a stream function that replaces each of its summarisation requests (the history, and the split
     * turn's prefix) with the live conversation plus an instruction turn carrying Pi's own prompt. Pi still merges the
     * parts, adds the file lists and builds the result, so the entry is Pi's.
     */
    const warmSummary = async (target: Job, v: View, snapshot: Snapshot, exported: WarmExport, compactor: AnyRecord, signal: AbortSignal) => {
      let at = Date.now();
      const pushed = await postJson(`${config.mainUrl}/v1/state/${exported.stateId}/push`, config.mainKey, { to: config.compactorUrl, api_key: config.compactorKey }, signal);
      target.timings.exportPush = Date.now() - at;
      const remote = (pushed.remote ?? {}) as AnyRecord;
      if (Number(remote.tokens) !== exported.tokens) throw new Error(`the compactor did not import the exported state: ${JSON.stringify(remote).slice(0, 200)}`);
      log(`job ${target.id}: pushed the session's state to the compactor: ${(Number(pushed.bytes) / 1e6).toFixed(0)} MB in ${(target.timings.exportPush / 1000).toFixed(1)}s`);

      const prep = snapshot.prep;
      const kept = messageSnippet(firstKeptMessage(snapshot.branch, String(prep.firstKeptEntryId)));
      const turnStart = prep.isSplitTurn && prep.turnPrefixMessages?.length ? messageSnippet(prep.turnPrefixMessages[0]) : undefined;
      at = Date.now();
      const streamFn = async (model: AnyRecord, context: AnyRecord) => ({
        result: async () => {
          const split = splitSummaryPrompt(summaryPromptText(context));
          if (!split) throw new Error("Pi's summarisation prompt is not in a shape the warm summary knows");
          const scope = split.kind === "history" ? { until: turnStart ?? kept } : { from: turnStart, until: kept };
          const body = warmSummaryBody(snapshot.live, exported.messages, warmInstruction(split.kind, split.instructions, scope), {
            maxTokens: Number(v.model.maxTokens) || 32768,
            thinkingBudget: config.warmThinkingBudget,
          });
          const t0 = Date.now();
          const reply = await postJson(`${config.compactorUrl}/v1/chat/completions`, config.compactorKey, body, signal);
          const choice = (reply.choices ?? [])[0] ?? {};
          const content = String(choice.message?.content ?? "").trim();
          if (choice.message?.tool_calls?.length || content.includes("<tool_call>")) throw new Error("the warm summary called a tool");
          if (!content) throw new Error(`the warm summary came back empty (finish ${choice.finish_reason})`);
          const usage = (reply.usage ?? {}) as AnyRecord;
          const prompt = Number(usage.prompt_tokens ?? 0);
          const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? 0);
          const output = Number(usage.completion_tokens ?? 0);
          const timings = (reply.timings ?? {}) as AnyRecord;
          log(
            `job ${target.id}: warm summary (${split.kind}): ${prompt} prompt tokens, ${cached} from the imported state, ${output} out (${String(choice.message?.reasoning_content ?? "").length} chars of reasoning) in ${((Date.now() - t0) / 1000).toFixed(1)}s` +
              (timings.prompt_ms !== undefined ? ` (prompt ${(Number(timings.prompt_ms) / 1000).toFixed(1)}s, decode ${(Number(timings.predicted_ms ?? 0) / 1000).toFixed(1)}s)` : ""),
          );
          if (cached < exported.tokens) log(`job ${target.id}: the warm summary did not start from all of the imported state (${cached} of ${exported.tokens} tokens cached)`);
          const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
          return {
            role: "assistant",
            content: [{ type: "text", text: content }],
            stopReason: choice.finish_reason === "length" ? "length" : "stop",
            usage: { input: Math.max(0, prompt - cached), output, cacheRead: cached, cacheWrite: 0, totalTokens: prompt + output, cost: zero },
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp: Date.now(),
          };
        },
      });
      const result = await runCompact(prep as never, compactor as never, config.compactorKey, undefined, undefined, signal, config.summaryThinking as never, streamFn as never);
      target.timings.warmSummary = Date.now() - at;
      return result;
    };

    /** Push the job's parked state to the main server, and check it arrived. */
    const pushJob = async (target: Job, signal: AbortSignal): Promise<void> => {
      if (!move(target, "pushing")) return;
      try {
        const at = Date.now();
        await postJson(`${config.compactorUrl}/v1/state/${target.stateId}/push`, config.compactorKey, { to: config.mainUrl, api_key: config.mainKey }, signal);
        target.timings.push = Date.now() - at;
        const onMain = ((await getJson(`${config.mainUrl}/v1/state`, config.mainKey, signal)).states ?? []) as AnyRecord[];
        if (!onMain.some((state) => state.id === target.stateId && state.tokens === target.prefillTokens)) throw new Error(`state ${target.stateId} is not parked on the main server after the push`);
        move(target, "ready");
      } catch (error) {
        if (shuttingDown) return void move(target, "discarded", { error: "the session ended", reason: "session_ended" });
        move(target, "failed", { error: error instanceof Error ? error.message : String(error), reason: failureReason("pushing", signal.aborted && !controller?.signal.aborted) });
      }
    };

    /**
     * Bring a parked job's state up to the session as it stands: the context Pi will have after the swap (the summary,
     * the kept turns and everything since), rendered as the provider renders it, prefilled on the compactor, which starts
     * from the longest state it holds that this extends and prefills only the rest. Then, at the push line, push it.
     * Nothing is cut at the last user turn: with `--preserve-thinking` the request after the swap renders all of it the
     * same way (see `warmBlocker`), and a `trimmed` answer means a server without it, where top-ups stop.
     */
    const topUp = async (target: Job, v: View, thenPush: boolean): Promise<void> => {
      topUpBusy = true;
      const signal = AbortSignal.any([controller?.signal ?? new AbortController().signal, AbortSignal.timeout(config.timeoutMs)]);
      try {
        const live = lastLive;
        if (!live || !lastSystem) return;
        const drift = renderFieldsDiffer(live, (target as Job & { live?: AnyRecord }).live ?? live);
        if (drift.length) return note(`job ${target.id}: not topping up: the live request's ${drift.join(", ")} changed`);
        const { full } = await prefillMessages(target, v, { branch: v.branch, system: lastSystem, live }, compactionOf(target));
        // A list ending on an assistant turn would be continued, not kept as a history: park up to its last user turn.
        const messages = full.at(-1)?.role === "assistant" ? cutAtLastUserTurn(full) : full;
        if (!messages) return;
        if (hasImage(messages)) return note(`job ${target.id}: not topping up: an image since the cut`);
        const at = Date.now();
        const parked = await postJson(`${config.compactorUrl}/v1/state/prefill`, config.compactorKey, prefillBody(live, messages), signal);
        const ms = Date.now() - at;
        if (parked.trimmed) return note(`job ${target.id}: not topping up: the compactor trimmed the top-up by ${parked.trimmed} tokens`);
        if (job !== target || target.state !== "parked") return;
        const before = target.prefillTokens ?? 0;
        const unprefilledTokens = Math.ceil(JSON.stringify(full.slice(messages.length)).length / 4);
        Object.assign(target, { stateId: String(parked.id), prefillTokens: Number(parked.tokens), messages, unprefilledTokens, tokensAtSnapshot: v.tokens ?? target.tokensAtSnapshot });
        target.topUps = (target.topUps ?? 0) + 1;
        target.timings.topUp = (target.timings.topUp ?? 0) + ms;
        log(
          `job ${target.id}: topped up at ${v.tokens} tokens: state ${parked.id}, ${parked.tokens} tokens (was ${before}), ${Number(parked.tokens) - Number(parked.reused ?? 0)} prefilled on the compactor in ${(ms / 1000).toFixed(1)}s`,
          true,
        );
      } catch (error) {
        if (!shuttingDown) log(`job ${target.id}: top-up failed: ${error instanceof Error ? error.message : String(error)}; keeping the state from before`);
      } finally {
        topUpBusy = false;
      }
      if ((thenPush || pushWanted) && job === target && target.state === "parked") {
        pushWanted = false;
        await pushJob(target, signal);
      }
    };

    const run = async (target: Job, v: View, snapshot: Snapshot, warm?: { slot: string; exported?: WarmExport }): Promise<void> => {
      controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(config.timeoutMs)]);
      try {
        slot = warm?.slot ?? (await waitForSlot(signal));
        let at = Date.now();
        if (!move(target, "summarizing")) return;
        compactorModelId ??= String(((await getJson(`${config.compactorUrl}/v1/models`, config.compactorKey, signal)).data ?? [])[0]?.id ?? v.model.id);
        const compactor = { ...v.model, baseUrl: `${config.compactorUrl}/v1`, id: compactorModelId };
        let result: Awaited<ReturnType<typeof compact>> | undefined;
        if (warm?.exported) {
          try {
            result = await warmSummary(target, v, snapshot, warm.exported, compactor, signal);
            target.summaryPath = "warm";
          } catch (error) {
            if (signal.aborted) throw error;
            target.warmFallback = "warm_summary_failed";
            log(`job ${target.id}: warm summary failed (${error instanceof Error ? error.message : String(error)}); writing it cold`);
          }
        }
        if (!result) {
          const coldAt = Date.now();
          result = await runCompact(snapshot.prep as never, compactor as never, config.compactorKey, undefined, undefined, signal, config.summaryThinking as never);
          target.timings.coldSummary = Date.now() - coldAt;
          target.summaryPath = "cold";
        }
        // Pi's compact() returns what it had when its request is aborted (an aborted reply is not a failure to it).
        signal.throwIfAborted();
        target.timings.summary = Date.now() - at;
        log(`job ${target.id}: summary written ${target.summaryPath} in ${(target.timings.summary / 1000).toFixed(1)}s`);

        const { rendered, messages, renderedSystem } = await prefillMessages(target, v, snapshot, {
          summary: result.summary,
          firstKeptEntryId: result.firstKeptEntryId,
          tokensBefore: result.tokensBefore,
          details: result.details,
        });
        const drift = renderFieldsDiffer(rendered, snapshot.live);
        if (drift.length) log(`job ${target.id}: the rendered request differs from the live one in ${drift.join(", ")}; prefilling with the live values`);
        const liveSystem = snapshot.live.messages?.[0];
        if (firstDifference([liveSystem], [renderedSystem]) !== -1) {
          log(`job ${target.id}: the rendered system message differs from the live one; prefilling with the live one`);
          log(`job ${target.id}: system message, rendered vs live: ${describeDifference(renderedSystem, liveSystem)}`, true);
        }
        if (firstDifference([liveSystem], messages) !== -1) log(`job ${target.id}: the prefill does not start with the live system message; the swap will be checked`);
        const unprefilledTokens = Math.ceil(JSON.stringify((rendered.messages as unknown[]).slice(messages.length)).length / 4);
        if (!move(target, "prefilling", { summary: result.summary, details: result.details, usage: result.usage, messages, unprefilledTokens })) return;

        at = Date.now();
        const parked = await postJson(`${config.compactorUrl}/v1/state/prefill`, config.compactorKey, prefillBody(snapshot.live, messages), signal);
        target.timings.prefill = Date.now() - at;
        if (parked.trimmed || parked.note) log(`job ${target.id}: the compactor trimmed the parked prefix: ${JSON.stringify({ trimmed: parked.trimmed, note: parked.note })}`);
        const parkedPatch = { stateId: String(parked.id), prefillTokens: Number(parked.tokens), tokensAtSnapshot: target.tokensAtStart };
        releaseSlot(slot); // the compactor's own work for this job is done; top-ups are short and queue there like any request
        slot = undefined;
        if (config.topUp) {
          if (!move(target, "parked", parkedPatch)) return;
          // Already at the push line (a slow job): push what there is, the swap is near.
          if (latest && typeof latest.tokens === "number" && latest.tokens >= pushLine(config, latest.thresholds)) await pushJob(target, signal);
          return;
        }
        Object.assign(target, parkedPatch);
        await pushJob(target, signal);
      } catch (error) {
        if (shuttingDown) return void move(target, "discarded", { error: "the session ended", reason: "session_ended" });
        const timedOut = signal.aborted && !controller?.signal.aborted;
        const message = timedOut ? `timed out after ${config.timeoutMs / 1000}s` : error instanceof Error ? error.message : String(error);
        move(target, "failed", { error: message, reason: failureReason(target.state, timedOut) });
      } finally {
        releaseSlot(slot);
        slot = undefined;
      }
    };

    const start = async (v: View): Promise<void> => {
      if (!prepare) {
        note(prepareMissing ? "Pi's prepareCompaction could not be found next to the running CLI; standing down" : "still loading Pi's prepareCompaction");
        return;
      }
      if (!lastSystem || !lastLive) {
        note("no request captured in this process yet; waiting for one before starting");
        return;
      }
      const prep = prepare(v.branch, v.settings);
      if (!prep) return note(`nothing to compact at ${v.tokens} tokens`);
      // A cut whose kept messages held an image still holds it while the branch only grows: wait for the cut to move.
      const sameCut = job?.state === "skipped" && job.epoch === v.epoch && job.firstKeptEntryId === String(prep.firstKeptEntryId);
      if (job && sameCut && job.pathIds.every((id, i) => String(v.branch[i]?.id) === id)) {
        return note(`not starting: the cut from entry ${job.firstKeptEntryId} still keeps an image (job ${job.id} skipped); Pi compacts as usual`);
      }
      emitUnverified(job);
      const target = newJob({
        id: String(++jobCount),
        sessionId: v.sessionId,
        epoch: v.epoch,
        pathIds: v.branch.map((entry) => String(entry.id)),
        firstKeptEntryId: String(prep.firstKeptEntryId),
        tokensAtStart: v.tokens ?? 0,
        model: v.modelKey,
        thinkingLevel: v.thinking,
      });
      job = target;
      lastNote = undefined;
      pushWanted = false;
      log(describeJob(target));
      carryHookFileLists(v.branch, prep.fileOps);
      const snapshot: Snapshot = { prep, system: clone(lastSystem), live: clone(lastLive), branch: v.branch };
      (target as Job & { live?: AnyRecord }).live = snapshot.live;
      try {
        // The summary only replaces what is cut; the kept messages are already known, so check them before spending
        // minutes of the compactor on a summary for a prefill RustingStrata would refuse.
        const kept = await prefillMessages(target, v, snapshot, { summary: "(summary pending)", firstKeptEntryId: String(prep.firstKeptEntryId), tokensBefore: prep.tokensBefore, details: undefined });
        if (hasImage(kept.messages)) return void move(target, "skipped", { skipReason: "image", error: "an image in the kept messages (RustingStrata can't prefill images into a state)" });
      } catch (error) {
        return void move(target, "failed", { error: error instanceof Error ? error.message : String(error), reason: failureReason("queued", false) });
      }
      // The warm summary needs the compactor now (its export holds this session's next request, so it must not then
      // wait minutes for another job to finish): only when a slot is free, else the cold summary queues as before.
      const held = config.warmSummary ? acquireSlot(slotDir, config.maxConcurrent) : undefined;
      if (held) {
        slot = held;
        const exported = await exportLive(target, snapshot.live);
        if (job !== target) return releaseSlot(held);
        void run(target, v, snapshot, { slot: held, exported });
      } else {
        target.warmFallback = config.warmSummary ? "compactor_busy" : "disabled";
        if (config.warmSummary) log(`job ${target.id}: the compactor is busy with another job; writing the summary cold once it is free`);
        void run(target, v, snapshot);
      }
    };

    /** Mark the job swapped and return its compaction, for a boundary to append or for Pi's own compaction to use. */
    const swapIn = (target: Job, v: View, tokens: number | null | undefined, how: string) => {
      transition(target, "swapped");
      log(`${describeJob(target)}, at ${tokens} tokens (Pi compacts at ${v.thresholds.pi}): ${how}`);
      pendingCheck = { fields: Object.fromEntries(RENDER_FIELDS.map((field) => [field, lastLive?.[field]])), prefixChecked: false, swappedAt: Date.now(), tokensAtSwap: tokens ?? undefined };
      const details = { ...(target.details as AnyRecord | undefined), backgroundCompaction: { job: target.id, stateId: target.stateId, prefillTokens: target.prefillTokens, tokensAtStart: target.tokensAtStart, summaryPath: target.summaryPath, topUps: target.topUps ?? 0, timings: target.timings } };
      return { type: "compaction" as const, summary: target.summary, firstKeptEntryId: target.firstKeptEntryId, details, usage: target.usage };
    };

    const decide = (target: Job | undefined, v: View, tokens: number | null | undefined) =>
      swapDecision({ config, job: target, branchIds: v.branch.map((entry) => String(entry.id)), epoch: v.epoch, model: v.modelKey, thinkingLevel: v.thinking, tokens, thresholds: v.thresholds });

    /** Pi's threshold is in sight: a job still prefilling pushes as soon as it parks, and a parked one pushes now. */
    const pushSoon = (target: Job, tokens: number, v: View): void => {
      latest = { tokens, thresholds: v.thresholds };
      if (target.state !== "parked") return;
      if (topUpBusy) pushWanted = true;
      else void pushJob(target, AbortSignal.any([controller?.signal ?? new AbortController().signal, AbortSignal.timeout(config.warmExportTimeoutMs)]));
    };

    /** Until the job is usable (true), can no longer be (false), or `stop` says so (undefined). */
    const usableSoon = async (target: Job, v: View, tokens: number, stop: () => boolean): Promise<boolean | undefined> => {
      for (;;) {
        if (stop()) return undefined;
        if (job !== target || !IN_FLIGHT.has(target.state)) return false;
        if (target.state === "ready") return decide(target, v, tokens).swap;
        await new Promise((resolve) => setTimeout(resolve, waitPollMs));
      }
    };

    /**
     * Where Pi's context reading comes from (`ReadingSource`), and for the log: the reply whose provider usage Pi starts
     * from and the messages after it that Pi adds at chars/4. Sizes and roles only: no content.
     */
    const readingSource = (branch: AnyRecord[]): ReadingSource & { breakdown: string } => {
      let at = -1;
      for (let i = branch.length - 1; i >= 0 && at < 0; i--) {
        const m = branch[i]?.type === "message" ? (branch[i].message as AnyRecord) : undefined;
        if (m?.role === "assistant" && m.usage && m.stopReason !== "aborted" && m.stopReason !== "error" && calculateContextTokens(m.usage) > 0) at = i;
      }
      const since = branch.slice(at + 1);
      const sized = since
        .filter((e) => e.type === "message")
        .map((e) => ({ label: `${e.message.role}${e.message.toolName ? `(${e.message.toolName})` : ""}`, tokens: estimateTokens(e.message) }))
        .sort((a, b) => b.tokens - a.tokens);
      const usage = at >= 0 ? calculateContextTokens(branch[at].message.usage) : undefined;
      const edited = since.some((e) => e.type === "context_edit" || e.type === "compaction");
      const breakdown = [
        usage === undefined ? "no reply with usage on the branch" : `the last reply's provider usage is ${usage} tokens`,
        `${sized.length} messages since it, ~${sized.reduce((n, m) => n + m.tokens, 0)} tokens by chars/4 (largest: ${sized.slice(0, 3).map((m) => `${m.label} ~${m.tokens}`).join(", ") || "none"})`,
        ...(edited ? ["a context edit or compaction since that reply: Pi estimates the whole context by chars/4"] : []),
      ].join("; ");
      return { usageTokens: usage, wholeContextEstimate: edited, breakdown };
    };

    /** The reading's kind, logged (file only) when it is past the window. */
    const readingKind = (v: View, quiet = false) => {
      if (typeof v.tokens !== "number" || v.tokens <= v.contextWindow) return "within-window" as const;
      const source = readingSource(v.branch);
      const kind = classifyReading(v.tokens, v.contextWindow, source);
      if (!quiet) log(
        `Pi's context reading is ${v.tokens} tokens, past the ${v.contextWindow}-token window: ${kind === "overflow" ? "a genuine overflow (a measured reply plus what was added since), kept as the size" : "Pi's chars/4 estimate of the whole context, not a size; taken as Pi's threshold"}. ${source.breakdown}`,
        true,
      );
      return kind;
    };

    const boundary = async (event: AnyRecord, ctx: AnyRecord) => {
      latestCtx = ctx;
      if (event.outcome !== "completed") return undefined;
      if ((event.entries as AnyRecord[] | undefined)?.some((entry) => entry.type === "compaction")) return undefined;
      const v = view(ctx);
      if (!v) return undefined;
      const tokens = decisionTokens(v.tokens, v.thresholds, readingKind(v));
      latest = { tokens, thresholds: v.thresholds };
      // A job this session can no longer use: stop it now rather than let it hold the compactor until Pi compacts.
      if (job && IN_FLIGHT.has(job.state)) {
        const stale = staleReason(job, { branchIds: v.branch.map((entry) => String(entry.id)), epoch: v.epoch, model: v.modelKey, thinkingLevel: v.thinking });
        if (stale) discard(job, { error: `no longer usable: ${stale}`, reason: swapBlockerCode(stale) });
      }
      // The context jumped past the push line and the swap line in one turn: push now, holding this boundary for the
      // transfer (seconds), rather than let Pi write the whole compaction itself.
      if (job?.state === "parked" && typeof tokens === "number" && tokens >= v.thresholds.swap) {
        log(`job ${job.id}: at the swap line while still parked on the compactor; pushing now`);
        await pushJob(job, AbortSignal.any([controller?.signal ?? new AbortController().signal, AbortSignal.timeout(config.warmExportTimeoutMs)]));
      }
      const decision = decide(job, v, tokens);
      if (decision.swap && job) return { entries: [...event.entries, swapIn(job, v, tokens, "appending the pre-built compaction")] };
      if (!decision.swap && !decision.quiet && job) job.swapBlocker = swapBlockerCode(decision.reason);
      if (!decision.swap && !decision.quiet) note(`not swapping at ${tokens} tokens: ${decision.reason}; Pi compacts as usual`);
      if (job && job.epoch === v.epoch && job.model === v.modelKey && job.pathIds.every((id, i) => String(v.branch[i]?.id) === id)) {
        const due = topUpDue({ config, job, tokens, thresholds: v.thresholds });
        if (due && !topUpBusy) void topUp(job, v, due === "push");
        // A top-up is still running: push straight after it rather than wait for the next boundary, which may be past
        // the swap line (then the push holds that boundary).
        else if (due === "push") pushWanted = true;
      }
      if (shouldStart({ job, epoch: v.epoch, tokens, thresholds: v.thresholds })) await start(v);
      return undefined;
    };

    pi.on("turn_end", boundary as never);
    pi.on("agent_before_settle", boundary as never);

    /**
     * Pi's own threshold compaction, starting. Every automatic compaction comes through here, including the ones with no
     * boundary before them (ahead of a new prompt's first request, once the session has settled), which is where a job
     * that became ready after the last boundary used to go unused.
     *
     * - A ready, valid job is the compaction.
     * - A job still in flight races Pi's own summary, written here with the same `compact()` call Pi makes
     *   (`racePiCompaction`): the job wins if it becomes ready and valid first, and Pi's request is aborted; Pi's summary
     *   wins otherwise, and `session_compact` then discards the job (aborting its requests). This is how a Pi
     *   compaction is cancelled for ours: extensions cannot abort Pi's own in-flight summary (`abortCompaction` is not
     *   on the context, and `ctx.abort()` would end the turn), so the summary that can be aborted is written here.
     * - With `racePiCompaction` off, a job whose summary is written is waited for up to `waitMs`, then Pi compacts.
     *
     * Pi runs every handler of this event in load order and keeps the last answer. The summary guard (on with
     * PI_ED_COMPACTION_EXPERIMENTS) defers to a handover in either order: after this handler it sees the event marked,
     * before it it asks `CLAIM_KEY`; with it on there is no race (see below). Any other handler after this one that
     * answers (pi-vcc, not installed anywhere today) replaces ours; `session_compact` then records the job as
     * `overridden` rather than swapped. Set `racePiCompaction: false` on such a pod.
     */
    // For compaction-summary-guard when it runs before this handler: would this compaction be handed a ready job?
    (globalThis as Record<symbol, unknown>)[CLAIM_KEY] = (event: AnyRecord, ctx: AnyRecord): boolean => {
      if (event?.reason !== "threshold" || job?.state !== "ready") return false;
      const v = view(ctx);
      return !!v && decide(job, v, decisionTokens(v.tokens, v.thresholds, readingKind(v, true), true)).swap;
    };

    pi.on("session_before_compact", (async (event: AnyRecord, ctx: AnyRecord) => {
      latestCtx = ctx;
      const target = job;
      if (event.reason !== "threshold" || !target || !IN_FLIGHT.has(target.state)) return undefined;
      const v = view(ctx);
      if (!v) return undefined;
      const tokens = decisionTokens(v.tokens, v.thresholds, readingKind(v), true) as number;
      const handOver = (how: string) => {
        const { type: _type, ...compaction } = swapIn(target, v, tokens, how);
        handedOver = target;
        // Read by compaction-summary-guard (`answeredByBackgroundCompaction`) when it runs after this handler.
        event.backgroundCompaction = target.id;
        return { compaction: { ...compaction, tokensBefore: event.preparation?.tokensBefore ?? tokens } };
      };
      const first = decide(target, v, tokens);
      if (first.swap) return handOver("handing Pi the pre-built compaction");
      if (staleReason(target, { branchIds: v.branch.map((entry) => String(entry.id)), epoch: v.epoch, model: v.modelKey, thinkingLevel: v.thinking })) return undefined;
      pushSoon(target, tokens, v);
      const signal = event.signal as AbortSignal | undefined;

      // The summary guard answers this event too when it is on, and Pi keeps the last answer. It defers to a handover
      // (`answeredByBackgroundCompaction`, either load order), but a race would write a second Pi summary next to the
      // guard's, so with the guard on this only holds for a job whose summary is written.
      const guardAnswers = compactionExperimentsEnabled();
      if (guardAnswers && config.racePiCompaction) log(`job ${target.id}: not racing Pi's summary: compaction-summary-guard answers this compaction (PI_ED_COMPACTION_EXPERIMENTS)`, true);
      if (!config.racePiCompaction || guardAnswers) {
        if (!shouldHold({ config, job: target, tokens: v.tokens, contextWindow: v.contextWindow })) return undefined;
        target.holdUntil ??= Date.now() + config.waitMs;
        const at = Date.now();
        log(`job ${target.id}: Pi is compacting while the job is ${target.state}; holding Pi's compaction up to ${Math.round((target.holdUntil - at) / 1000)}s for it`);
        const until = target.holdUntil;
        const usable = await usableSoon(target, v, tokens, () => Date.now() >= until || !!signal?.aborted || (!FINAL_PHASES.has(target.state) && target.state !== "ready"));
        target.timings.hold = (target.timings.hold ?? 0) + Date.now() - at;
        return usable && !signal?.aborted ? handOver(`handing Pi the pre-built compaction after holding it ${((Date.now() - at) / 1000).toFixed(1)}s`) : undefined;
      }

      const model = ctx.model as AnyRecord | undefined;
      const registry = ctx.modelRegistry as AnyRecord | undefined;
      if (!model || typeof registry?.streamSimple !== "function" || !event.preparation) return undefined;
      const piAbort = new AbortController();
      const piSignal = signal ? AbortSignal.any([signal, piAbort.signal]) : piAbort.signal;
      const preparation = { ...event.preparation };
      carryHookFileLists(event.branchEntries ?? v.branch, preparation.fileOps);
      const at = Date.now();
      log(`job ${target.id}: Pi is compacting while the job is ${target.state}; writing Pi's summary here and racing the job`);
      let piDone = false;
      // Pi's own call (`_runDefaultCompaction`): its stream function is the model runtime's `streamSimple`, which resolves
      // auth, base URL and a virtual model's route itself (so Pi passes no key, #11520), and so does the registry's,
      // which is the same runtime. Its retry policy is the settings' `retry`, with the same retryAssistantCall. Not
      // reachable from an extension: the agent's own request options (transport, idle timeout, thinking budgets, the
      // payload and response hooks) and Pi's retry events to the UI, which are logged here instead.
      const streamFn = (m: unknown, c: unknown, o: unknown) => registry.streamSimple(m, c, o);
      const callbacks = {
        onRetryScheduled: (attempt: number, max: number, delayMs: number, error: string) =>
          log(`job ${target.id}: Pi's summary hit a transient error (${error}); retry ${attempt} of ${max} in ${(delayMs / 1000).toFixed(1)}s`),
      };
      const piSummary = runCompact(preparation as never, model as never, undefined, undefined, undefined, piSignal, ctx.thinkingLevel, streamFn as never, undefined, v.retry as never, callbacks as never)
        .then((result) => ({ result }), (error: unknown) => ({ error }))
        .finally(() => (piDone = true));
      const ours = usableSoon(target, v, tokens, () => piDone || piSignal.aborted);
      const winner = await Promise.race([piSummary.then((outcome) => ({ pi: outcome })), ours.then((usable) => ({ usable }))]);
      if ("usable" in winner && winner.usable && !signal?.aborted) {
        piAbort.abort();
        return handOver(`handing Pi the pre-built compaction; Pi's own summary aborted after ${((Date.now() - at) / 1000).toFixed(1)}s`);
      }
      const outcome = "pi" in winner ? winner.pi : await piSummary;
      // Pi's own path then reports the abort, or tries once more and reports the failure.
      if (signal?.aborted || !("result" in outcome)) return undefined;
      // Pi's summary is in hand, but a job seconds from ready (pushing, or just parked or ready) is still the better
      // compaction: wait a bounded grace for it (a replay lost by 2 s, 2 s into a 5 s push).
      if (config.raceGraceMs > 0 && GRACE_STATES.has(target.state)) {
        const graceAt = Date.now();
        const until = graceAt + config.raceGraceMs;
        pushSoon(target, tokens, v);
        log(`job ${target.id}: Pi's summary was done first, in ${((graceAt - at) / 1000).toFixed(1)}s, with the job ${target.state}; giving the job up to ${(config.raceGraceMs / 1000).toFixed(0)}s more`);
        const usable = await usableSoon(target, v, tokens, () => Date.now() >= until || !!signal?.aborted);
        if (usable && !signal?.aborted) return handOver(`handing Pi the pre-built compaction ${((Date.now() - graceAt) / 1000).toFixed(1)}s into the grace; Pi's own summary set aside`);
        if (signal?.aborted) return undefined;
      }
      log(`job ${target.id}: Pi's summary was done first, in ${((Date.now() - at) / 1000).toFixed(1)}s (the job was ${target.state})`);
      return { compaction: outcome.result };
    }) as never);

    // Witnesses only: nothing is returned, so the live request is exactly what Pi built.
    pi.on("context_with_system", ((event: AnyRecord, ctx: AnyRecord) => {
      latestCtx = ctx;
      const first = event.messages?.[0];
      if (first?.role === "system") lastSystem = first;
    }) as never);

    pi.on("before_provider_request", ((event: AnyRecord, ctx: AnyRecord) => {
      latestCtx = ctx;
      const payload = event.payload as AnyRecord | undefined;
      if (!payload || !Array.isArray(payload.messages)) return;
      lastLive = payload;
      if (job?.state !== "swapped" || !pendingCheck || pendingCheck.prefixChecked || !job.messages) return;
      pendingCheck.prefixChecked = true;
      pendingCheck.requestAt = Date.now();
      const at = firstDifference(job.messages, payload.messages);
      const fields = renderFieldsDiffer(payload, pendingCheck.fields);
      pendingCheck.matched = at === -1 && !fields.length;
      if (at === -1 && !fields.length) log(`job ${job.id}: the first request after the swap starts with the ${job.messages.length} prefilled messages, byte for byte`);
      else {
        log(`job ${job.id}: MISMATCH after the swap: ${at === -1 ? "messages match" : `message ${at} differs`}${fields.length ? `, render fields differ: ${fields.join(", ")}` : ""}; expect a cache miss`);
        // The system message's text is fine in the log; any other message is the session's own content, so only its size.
        if (at === 0) log(`job ${job.id}: message 0, prefilled vs sent: ${describeDifference(job.messages[0], payload.messages[0])}`, true);
        else if (at > 0) log(`job ${job.id}: message ${at}, prefilled ${JSON.stringify(job.messages[at]).length} chars vs sent ${JSON.stringify(payload.messages[at] ?? null).length} chars`, true);
      }
    }) as never);

    pi.on("message_update", ((event: AnyRecord) => {
      if (event.message?.role === "assistant" && pendingCheck?.requestAt !== undefined) pendingCheck.firstTokenAt ??= Date.now();
    }) as never);

    pi.on("message_end", ((event: AnyRecord, ctx: AnyRecord) => {
      latestCtx = ctx;
      if (event.message?.role !== "assistant" || job?.state !== "swapped" || !pendingCheck?.prefixChecked) return;
      const usage = (event.message.usage ?? {}) as AnyRecord;
      const prompt = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      const check = pendingCheck;
      const now = Date.now();
      pendingCheck = undefined;
      move(job, "verified", {});
      log(`job ${job.id}: ${usage.cacheRead ?? 0} of ${prompt} prompt tokens came from cache; ${job.prefillTokens ?? "no"} tokens were prefilled on the compactor`);
      emit(job, "swapped", check.matched ? "verified" : "mismatch", {
        swap: {
          tokensAtSwap: check.tokensAtSwap,
          swapToReplyMs: now - check.swappedAt,
          ttftMs: check.firstTokenAt !== undefined && check.requestAt !== undefined ? check.firstTokenAt - check.requestAt : undefined,
          replyMs: check.requestAt !== undefined ? now - check.requestAt : undefined,
          promptTokens: prompt,
          cachedTokens: usage.cacheRead ?? 0,
        },
      });
    }) as never);

    pi.on("session_compact", ((event: AnyRecord) => {
      const handed = handedOver;
      handedOver = undefined;
      if (!job || TERMINAL.has(job.state)) return;
      if (job.state === "swapped") {
        // Handed to Pi and replaced by a later session_before_compact handler (pi-vcc): not a swap.
        const ours = (event.compactionEntry?.details as AnyRecord | undefined)?.backgroundCompaction?.job === job.id;
        if (handed !== job || ours || !event.compactionEntry) return;
        pendingCheck = undefined;
        move(job, "discarded", { error: "another extension's compaction replaced the one handed to Pi", reason: "overridden" }, event.reason ?? "unknown");
        return;
      }
      discard(job, { error: `Pi compacted first (${event.reason ?? "unknown"})`, reason: "pi_compacted_first" }, event.reason ?? "unknown");
    }) as never);

    pi.on("session_shutdown", (() => {
      shuttingDown = true;
      emitUnverified(job);
      controller?.abort();
      releaseSlot(slot);
    }) as never);
  };
}

export default createBackgroundCompaction();
