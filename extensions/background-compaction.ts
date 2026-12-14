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
 *    compaction, sent to a copy of the session's model pointed at the compactor.
 * 3. It builds the context Pi would have after that compaction (`buildSessionProjection` over the branch plus a
 *    preview compaction entry), renders it through the session's own provider (`onPayload`, thrown before anything
 *    leaves), so the messages are byte for byte what Pi will send, puts the live request's system message first (a
 *    forced prompt from `before_agent_start` reaches only the provider payload), and cuts it at its last user turn.
 * 4. `POST /v1/state/prefill` on the compactor with the live request's own tools, reasoning_effort and template flags,
 *    then `POST /v1/state/{id}/push` to the main box.
 * 5. At the `turn_end` (or `agent_before_settle`) where the context reaches Pi's threshold less a margin, if the job is
 *    ready and still valid (same branch prefix, no compaction since, same model and thinking level, small enough after),
 *    it appends the compaction entry itself. Pi's own threshold check then finds nothing to do, so no other compactor
 *    (pi-vcc, the summary guard) runs. Otherwise nothing is appended and Pi compacts exactly as it would have.
 * 6. The first request after the swap is checked: its messages must start with the prefilled ones, and its usage
 *    should show the prefilled tokens as cached.
 *
 * Nothing waits on the compactor: every step runs off the event handlers, and a job that is not ready in time is
 * simply not used. One line per state change goes to `~/.pi/agent/background-compaction.log` (and to the UI).
 */
import { buildSessionProjection, compact, convertToLlm, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  RENDER_FIELDS,
  TERMINAL,
  acquireSlot,
  agentDir,
  cutAtLastUserTurn,
  describeDifference,
  describeJob,
  firstDifference,
  hasImage,
  loadConfig,
  newJob,
  prefillBody,
  releaseSlot,
  renderFieldsDiffer,
  resolveCompactionSettings,
  servesModel,
  shouldStart,
  swapDecision,
  thresholds,
  transition,
  withLiveSystemMessage,
  type BackgroundCompactionConfig,
  type Job,
  type JobState,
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
}

export function createBackgroundCompaction(deps: BackgroundCompactionDeps = {}) {
  return function backgroundCompaction(pi: ExtensionAPI): void {
    const config = deps.config ?? loadConfig(process.cwd());
    if (!config.enabled) return;

    const postJson: PostJson = deps.postJson ?? ((url, key, body, signal) => httpJson("POST", url, key, body, signal));
    const getJson: GetJson = deps.getJson ?? ((url, key, signal) => httpJson("GET", url, key, undefined, signal));
    const runCompact = deps.compact ?? compact;
    const slotDir = deps.slotDir ?? join(agentDir(), "background-compaction", "slots");
    const slotPollMs = deps.slotPollMs ?? 2000;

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
    /** What the first request after a swap is checked against. */
    let pendingCheck: { fields: AnyRecord; prefixChecked: boolean } | undefined;
    let shuttingDown = false;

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
    /** Logged once until it changes: a reason that holds for twenty turns is one fact, not twenty. */
    const note = (line: string): void => {
      if (line === lastNote) return;
      lastNote = line;
      log(line);
    };
    /** False when the job was replaced or has already moved somewhere this cannot follow (a discard mid-flight). */
    const move = (target: Job, to: JobState, patch: Partial<Job> = {}): boolean => {
      if (job !== target) return false;
      try {
        transition(target, to, patch);
      } catch {
        return false;
      }
      log(describeJob(target));
      return true;
    };

    const view = (ctx: AnyRecord) => {
      const model = ctx.model as AnyRecord | undefined;
      if (!model || !servesModel(config, model.baseUrl)) return undefined;
      const usage = ctx.getContextUsage?.() as { tokens: number | null; contextWindow: number } | undefined;
      const settings = resolveCompactionSettings(
        [readJson(join(agentDir(), "settings.json")), readJson(join(String(ctx.cwd ?? process.cwd()), ".pi", "settings.json"))],
        `${model.provider}/${model.id}`,
      );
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
    type Compaction = { summary: string; firstKeptEntryId: string; tokensBefore: unknown; details: unknown };

    /** The messages a job prefills for `compaction`: the context Pi will build once it is appended (Pi's own
     * projection), rendered by the session's provider, led by the live request's own system message (see
     * `withLiveSystemMessage`) and cut at its last user turn. The pre-check before the summary and the prefill after it
     * both come through here, so the check sees exactly what would be sent. */
    const prefillMessages = async (target: Job, v: View, snapshot: Snapshot, compaction: Compaction) => {
      const preview = {
        type: "compaction",
        id: `background-compaction-${target.id}`,
        parentId: snapshot.branch.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
        ...compaction,
        fromHook: true,
      };
      const projection = buildSessionProjection([...snapshot.branch, preview] as never, preview.id);
      const rendered = await render(v, [snapshot.system, ...convertToLlm(projection.messages)]);
      const renderedSystem = (rendered.messages as AnyRecord[])[0];
      const messages = cutAtLastUserTurn(withLiveSystemMessage(rendered.messages as AnyRecord[], snapshot.live.messages));
      if (!messages) throw new Error("the compacted context has no user turn to end on");
      return { rendered, messages, renderedSystem };
    };

    const run = async (target: Job, v: View, snapshot: Snapshot): Promise<void> => {
      controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(config.timeoutMs)]);
      try {
        // The summary only replaces what is cut; the kept messages are already known, so check them before spending
        // minutes of the compactor on a summary for a prefill RustingStrata would refuse.
        const kept = await prefillMessages(target, v, snapshot, { summary: "(summary pending)", firstKeptEntryId: String(snapshot.prep.firstKeptEntryId), tokensBefore: snapshot.prep.tokensBefore, details: undefined });
        if (hasImage(kept.messages)) return void move(target, "skipped", { skipReason: "image", error: "an image in the kept messages (RustingStrata can't prefill images into a state)" });

        slot = await waitForSlot(signal);
        let at = Date.now();
        if (!move(target, "summarizing")) return;
        compactorModelId ??= String(((await getJson(`${config.compactorUrl}/v1/models`, config.compactorKey, signal)).data ?? [])[0]?.id ?? v.model.id);
        const compactor = { ...v.model, baseUrl: `${config.compactorUrl}/v1`, id: compactorModelId };
        const result = await runCompact(snapshot.prep as never, compactor as never, config.compactorKey, undefined, undefined, signal, config.summaryThinking as never);
        target.timings.summary = Date.now() - at;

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
        if (!move(target, "pushing", { stateId: String(parked.id), prefillTokens: Number(parked.tokens) })) return;

        at = Date.now();
        await postJson(`${config.compactorUrl}/v1/state/${parked.id}/push`, config.compactorKey, { to: config.mainUrl, api_key: config.mainKey }, signal);
        target.timings.push = Date.now() - at;
        const onMain = ((await getJson(`${config.mainUrl}/v1/state`, config.mainKey, signal)).states ?? []) as AnyRecord[];
        if (!onMain.some((state) => state.id === parked.id && state.tokens === parked.tokens)) throw new Error(`state ${parked.id} is not parked on the main server after the push`);
        move(target, "ready");
      } catch (error) {
        if (shuttingDown) return void move(target, "discarded", { error: "the session ended" });
        const message = signal.aborted && !controller?.signal.aborted ? `timed out after ${config.timeoutMs / 1000}s` : error instanceof Error ? error.message : String(error);
        move(target, "failed", { error: message });
      } finally {
        releaseSlot(slot);
        slot = undefined;
      }
    };

    const start = (v: View): void => {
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
      const target = newJob({
        id: String(++jobCount),
        epoch: v.epoch,
        pathIds: v.branch.map((entry) => String(entry.id)),
        firstKeptEntryId: String(prep.firstKeptEntryId),
        tokensAtStart: v.tokens ?? 0,
        model: v.modelKey,
        thinkingLevel: v.thinking,
      });
      job = target;
      lastNote = undefined;
      log(describeJob(target));
      void run(target, v, { prep, system: clone(lastSystem), live: clone(lastLive), branch: v.branch });
    };

    const boundary = (event: AnyRecord, ctx: AnyRecord) => {
      latestCtx = ctx;
      if (event.outcome !== "completed") return undefined;
      if ((event.entries as AnyRecord[] | undefined)?.some((entry) => entry.type === "compaction")) return undefined;
      const v = view(ctx);
      if (!v) return undefined;
      const decision = swapDecision({
        config,
        job,
        branchIds: v.branch.map((entry) => String(entry.id)),
        epoch: v.epoch,
        model: v.modelKey,
        thinkingLevel: v.thinking,
        tokens: v.tokens,
        thresholds: v.thresholds,
      });
      if (decision.swap && job) {
        const target = job;
        transition(target, "swapped");
        log(`${describeJob(target)}, at ${v.tokens} tokens (Pi compacts at ${v.thresholds.pi}): appending the pre-built compaction`);
        pendingCheck = { fields: Object.fromEntries(RENDER_FIELDS.map((field) => [field, lastLive?.[field]])), prefixChecked: false };
        const details = { ...(target.details as AnyRecord | undefined), backgroundCompaction: { job: target.id, stateId: target.stateId, prefillTokens: target.prefillTokens, tokensAtStart: target.tokensAtStart, timings: target.timings } };
        return { entries: [...event.entries, { type: "compaction", summary: target.summary, firstKeptEntryId: target.firstKeptEntryId, details, usage: target.usage }] };
      }
      if (!decision.swap && !decision.quiet) note(`not swapping at ${v.tokens} tokens: ${decision.reason}; Pi compacts as usual`);
      if (shouldStart({ job, epoch: v.epoch, tokens: v.tokens, thresholds: v.thresholds })) start(v);
      return undefined;
    };

    pi.on("turn_end", boundary as never);
    pi.on("agent_before_settle", boundary as never);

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
      const at = firstDifference(job.messages, payload.messages);
      const fields = renderFieldsDiffer(payload, pendingCheck.fields);
      if (at === -1 && !fields.length) log(`job ${job.id}: the first request after the swap starts with the ${job.messages.length} prefilled messages, byte for byte`);
      else {
        log(`job ${job.id}: MISMATCH after the swap: ${at === -1 ? "messages match" : `message ${at} differs`}${fields.length ? `, render fields differ: ${fields.join(", ")}` : ""}; expect a cache miss`);
        // The system message's text is fine in the log; any other message is the session's own content, so only its size.
        if (at === 0) log(`job ${job.id}: message 0, prefilled vs sent: ${describeDifference(job.messages[0], payload.messages[0])}`, true);
        else if (at > 0) log(`job ${job.id}: message ${at}, prefilled ${JSON.stringify(job.messages[at]).length} chars vs sent ${JSON.stringify(payload.messages[at] ?? null).length} chars`, true);
      }
    }) as never);

    pi.on("message_end", ((event: AnyRecord, ctx: AnyRecord) => {
      latestCtx = ctx;
      if (event.message?.role !== "assistant" || job?.state !== "swapped" || !pendingCheck?.prefixChecked) return;
      const usage = (event.message.usage ?? {}) as AnyRecord;
      const prompt = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      pendingCheck = undefined;
      move(job, "verified", {});
      log(`job ${job.id}: ${usage.cacheRead ?? 0} of ${prompt} prompt tokens came from cache; ${job.prefillTokens ?? "no"} tokens were prefilled on the compactor`);
    }) as never);

    pi.on("session_compact", ((event: AnyRecord) => {
      if (!job || TERMINAL.has(job.state) || job.state === "swapped") return;
      controller?.abort();
      move(job, "discarded", { error: `Pi compacted first (${event.reason ?? "unknown"})` });
    }) as never);

    pi.on("session_shutdown", (() => {
      shuttingDown = true;
      controller?.abort();
      releaseSlot(slot);
    }) as never);
  };
}

export default createBackgroundCompaction();
