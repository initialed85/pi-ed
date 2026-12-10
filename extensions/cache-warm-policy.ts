/**
 * Cache warm policy
 *
 * Answers one question Pi asks: this prompt cache entry expires in a while, and I can spend a request to
 * keep it alive — should I?
 *
 * Pi 1.5.0 and 1.6.1 both ship the mechanism (`dist/core/cache-warmer.js`): it re-sends the last real
 * request with a one-token output cap at 90% of the declared cache lifetime, refuses to replay a request
 * it cannot replay identically, prices the decision, and calls extensions before acting. What it does not
 * know is this fleet: it prices a refresh in dollars against a $0.05 floor, and our tokens cost
 * slot-seconds instead. So its own gate always answers "stop" here, and a warm on this fleet is only ever
 * going to happen because an extension said so. This is the extension that gets to say so, and it starts
 * by saying no to everything while it measures.
 *
 * Why observe is the default: an override to `stop` sends no request at all (Pi reaches `streamSimple`
 * only for a `warm`), so logging every decision costs nothing. The fleet gets to see what the gate would
 * have armed — with Pi's economics and our evidence side by side — before anyone spends a GPU second on a
 * warm. `cacheWarmMode: "arm"` is the switch, and it is deliberately something a person sets after
 * reading `hack/warm-counter.mjs`.
 *
 * The catalyst precondition, which is the last thing to clear before an override to `warm` is allowed. Ed stated
 * the goal in Chat on 2026-11-28: idle compaction makes headroom when he sits down to a session, warming makes sure
 * that headroom is backed by a cached prefix "as long as sessions are hot enough" — and a session woken for a
 * one-off team-room question is still worth compacting, but not worth warming, "because that session will go back
 * to being dormant for some time". Arrival rhythm alone cannot express that, and the measured reason is in
 * `lib/cache-warm.ts`: on this fleet a peer wake, a scheduled job, a dream and an auto-resume persist as
 * `custom_message` entries rather than user-role messages (45 of them against 1 human arrival in the most
 * peer-driven session's last 24 hours), so the rhythm already ignores machine catalysts while the prefix a refresh
 * would protect still *ends* at one. The gate therefore names the catalyst of the newest request-opening entry —
 * `chat`, `terminal`, `peer` or `unknown` — and only lets the two human-shaped ones arm. It is a precondition on
 * the override, so a vetoed decision still runs every other rule and still writes its row; `catalystVetoed: true`
 * on a row is the count of how often this rule alone would have stopped a spend, which is what observe mode exists
 * to produce.
 *
 * The same catalyst also goes out on the wire, as `X-Turn-Catalyst`, on requests bound for rooter. Rooter started
 * recording it on 2026-11-29 and cannot derive it — a POST looks identical whether a person, a peer, a schedule or a
 * cache refresh put it there — so the caller that knows has to say. This file is the only one that can answer the
 * harder half of that question: Pi dispatches a warm it approved down the same path as a turn, reusing the very
 * options that carry the header hook, so the request leaving is only still distinguishable from the code that
 * approved it. That is why the stamp lives here and not in the telemetry extension.
 *
 * Two ceilings Pi imposes, recorded here because they decide what the catalogue may say:
 *
 *   - A refresh is scheduled at `min(short × 0.9, short − 10s)`, timed from the request that opened the run, and
 *     Pi stops a run whose next refresh falls past that request + 30 minutes (60 while it streams). A declared
 *     `promptCache.short` is therefore a re-arm interval, never a claim about how long a prefix lives, and
 *     `maxIdleMs` in `lib/cache-warm.ts` is 22 minutes: above the 18-minute ask a `promptCache.short: 1200` catalogue
 *     produces (rooter's decision, 2026-11-29) and below the 27-minute ask a `1800` catalogue still produces, which
 *     the bar vetoes because that is the wrong side of rooter's residency crossover. Rooter's
 *     probe of 2026-11-27 (33,761 tokens on sushi, surviving to 56.7 min off SSD, missing at 77.0) is kept here only
 *     as a labelled *touched* age: that leg read the entry more than once, and rooter's clean 2026-11-29 rungs put
 *     untouched residency at 18.7–22.3 minutes with eviction by 30.9. The ~99-minute figure this file once carried is
 *     retired outright: it was age-from-first-write, and the case that produced it was 24.2 minutes old at its last
 *     write.
 *   - Pi's idle `continuationProbability` is the constant 0.15, whose source comment reports that
 *     per-session estimates were not better than it. The rhythm here is logged next to that constant so
 *     the claim "busy sessions are the ones worth warming" is measured rather than assumed.
 *
 * One path in this file is not an answer to Pi, and it is the one case Pi cannot cover. A compaction leaves a cold
 * prefix and, on the idle path, no request after it - so Pi's refresh timer never arms for the transcript that
 * matters, and the first post-compaction call pays 0-7% cached. The post-compaction warm therefore sends its own
 * one-token-capped refresh a settle-time after `session_compact`, bounded and gated on a literal human interaction,
 * with the prefix rebuilt from Pi's own `buildSessionProjection` so it is the transcript the person's next turn will
 * extend. See "The post-compaction warm" in the README.
 *
 * `/cache-warm` shows the mode, the last decision and the rhythm it was judged from, and the last post-compaction
 * warm with what it cost. Config lives in `.pi/cache-warm.json` with `CACHE_WARM_*` overrides; decisions land in
 * `.pi/cache-warm/log.jsonl`.
 */

import { readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { CacheWarmingDecisionEvent, CacheWarmingDecisionEventResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
// The same two helpers Pi's own request path uses: `buildSessionProjection` is the compaction-aware transcript
// (the summary checkpoint included), `convertToLlm` is the message conversion, and `normalizeContext` folds the
// leading system message back on. A post-compaction warm that reconstructed the transcript any other way would
// send a prefix nobody will ever ask for, which is a whole prefill spent for no cache entry.
import { normalizeContext } from "@earendil-works/pi-ai";

import {
  armDecision,
  DEFAULT_WARM_CONFIG,
  latestHumanActivity,
  latestRequestCatalyst,
  parseCallEvents,
  postCompactionWarmDecision,
  rooterKey,
  sessionRhythm,
  type ArmDecision,
  type CallEvidence,
  type Catalyst,
  type CatalystRead,
  type RhythmEntry,
  type WarmConfig,
} from "../lib/cache-warm.ts";
import { compactionExperimentsEnabled, standDownLine } from "../lib/compaction-experiments.ts";

const CONFIG_FILE = "cache-warm.json";
const LOG_FILE = join(".pi", "cache-warm", "log.jsonl");
const EVENTS_PATH = "/rooter/events";
/** After a rooter read fails, do not try again for this long. A decision fires rarely; a broken rooter
 *  should not be re-probed on every one of them. */
const EVIDENCE_BACKOFF_MS = 60_000;

interface RuntimeConfig extends WarmConfig {
  problems: string[];
}

function readConfig(ctx: ExtensionContext): RuntimeConfig {
  const cfg: RuntimeConfig = { ...DEFAULT_WARM_CONFIG, problems: [] };
  const path = join(ctx.cwd, CONFIG_FILE);
  try {
    // A config file is read synchronously here on purpose: the decision handler is async but Pi awaits
    // it, and a warm that arrives before an async config read finished would be armed by defaults.
    const raw = readFileSync(path, "utf8");
    if (raw) {
      const file = JSON.parse(raw) as Partial<WarmConfig>;
      if (file.mode === "observe" || file.mode === "arm") cfg.mode = file.mode;
      for (const key of ["minRecomputeTokens", "minArrivalsPerHour", "minSavedSeconds", "vetoCacheHitRate", "maxIdleMs", "evidenceCalls", "evidenceWindowMs", "evidenceTimeoutMs", "logTimeoutMs", "logRetryMs", "postCompactionHumanWindowMs", "postCompactionWarmDelayMs", "postCompactionWarmTimeoutMs", "postCompactionWarmIdleWaitMs"] as const) {
        const value = file[key];
        if (typeof value === "number" && Number.isFinite(value) && value > 0) cfg[key] = value;
        else if (value !== undefined) cfg.problems.push(`${key} ignored (not a positive number)`);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      cfg.problems.push(`config unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const envMode = process.env.CACHE_WARM_MODE?.trim();
  if (envMode === "observe" || envMode === "arm") cfg.mode = envMode;
  else if (envMode) cfg.problems.push(`CACHE_WARM_MODE "${envMode}" ignored (want observe or arm)`);
  const envNumber = (name: string, apply: (value: number) => void) => {
    const raw = process.env[name]?.trim();
    if (!raw) return;
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) apply(value);
    else cfg.problems.push(`${name} "${raw}" ignored (not a positive number)`);
  };
  envNumber("CACHE_WARM_MIN_RECOMPUTE_TOKENS", (value) => {
    cfg.minRecomputeTokens = value;
  });
  envNumber("CACHE_WARM_MIN_ARRIVALS_PER_HOUR", (value) => {
    cfg.minArrivalsPerHour = value;
  });
  envNumber("CACHE_WARM_MIN_SAVED_SECONDS", (value) => {
    cfg.minSavedSeconds = value;
  });
  envNumber("CACHE_WARM_LOG_TIMEOUT_MS", (value) => {
    cfg.logTimeoutMs = value;
  });
  envNumber("CACHE_WARM_LOG_RETRY_MS", (value) => {
    cfg.logRetryMs = value;
  });
  envNumber("CACHE_WARM_VETO_CACHE_HIT_RATE", (value) => {
    cfg.vetoCacheHitRate = value;
  });
  envNumber("CACHE_WARM_EVIDENCE_CALLS", (value) => {
    cfg.evidenceCalls = value;
  });
  envNumber("CACHE_WARM_MAX_IDLE_MS", (value) => {
    cfg.maxIdleMs = value;
  });
  envNumber("CACHE_WARM_POST_COMPACTION_HUMAN_WINDOW_MS", (value) => {
    cfg.postCompactionHumanWindowMs = value;
  });
  envNumber("CACHE_WARM_POST_COMPACTION_DELAY_MS", (value) => {
    cfg.postCompactionWarmDelayMs = value;
  });
  envNumber("CACHE_WARM_POST_COMPACTION_TIMEOUT_MS", (value) => {
    cfg.postCompactionWarmTimeoutMs = value;
  });
  envNumber("CACHE_WARM_POST_COMPACTION_IDLE_WAIT_MS", (value) => {
    cfg.postCompactionWarmIdleWaitMs = value;
  });
  return cfg;
}

/** Await a real timer, not a poll of one. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Same derivation idle-compaction's pre-flight uses: rooter's front door is the provider base minus /v1. */
function rooterRoot(model: { provider?: unknown; baseUrl?: unknown } | undefined): string | undefined {
  if (!model || model.provider !== "rooter") return undefined;
  const base = typeof model.baseUrl === "string" ? model.baseUrl.trim() : "";
  if (!base) return undefined;
  return base.replace(/\/+$/, "").replace(/\/v1$/, "");
}

interface EvidenceRead {
  ok: boolean;
  rows: CallEvidence[];
  key: string;
  error?: string;
}

let lastEvidenceFailureAt = 0;

async function readEvidence(ctx: ExtensionContext, cfg: RuntimeConfig, nowMs: number): Promise<EvidenceRead> {
  const sessionId = ctx.sessionManager.getSessionId();
  const key = rooterKey(sessionId);
  if (nowMs - lastEvidenceFailureAt < EVIDENCE_BACKOFF_MS) {
    return { ok: false, rows: [], key, error: `rooter read skipped (${Math.round((nowMs - lastEvidenceFailureAt) / 1000)}s into the ${EVIDENCE_BACKOFF_MS / 1000}s backoff)` };
  }
  const root = rooterRoot(ctx.model as { provider?: unknown; baseUrl?: unknown } | undefined);
  if (!root) return { ok: false, rows: [], key, error: "current provider is not rooter, so there is no per-call evidence" };
  try {
    let apiKey: string | undefined = (ctx.model as { apiKey?: string } | undefined)?.apiKey;
    if (!apiKey) {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model as never);
      if (!auth.ok) return { ok: false, rows: [], key, error: `no rooter key: ${auth.error}` };
      apiKey = auth.apiKey;
    }
    if (!apiKey) return { ok: false, rows: [], key, error: "no rooter key resolved" };
    const url = `${root}${EVENTS_PATH}?limit=${Math.max(cfg.evidenceCalls * 4, 64)}&key=${encodeURIComponent(key)}`;
    const response = await fetch(url, {
      method: "GET",
      headers: { "x-api-key": apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(cfg.evidenceTimeoutMs),
    });
    if (!response.ok) {
      lastEvidenceFailureAt = nowMs;
      return { ok: false, rows: [], key, error: `rooter events HTTP ${response.status}` };
    }
    const body: unknown = await response.json();
    return { ok: true, rows: parseCallEvents(body, key, nowMs, cfg), key };
  } catch (error) {
    lastEvidenceFailureAt = nowMs;
    const name = error instanceof Error ? error.name : String(error);
    const detail = name === "TimeoutError" || name === "AbortError" ? `timeout after ${cfg.evidenceTimeoutMs}ms` : error instanceof Error && error.message ? error.message : name;
    return { ok: false, rows: [], key, error: detail };
  }
}

/** What every row in the decision log has to carry for the writer, and nothing else. */
interface LoggableRecord {
  logStalled?: true;
  logSkipped?: true;
}

interface LoggedDecision extends LoggableRecord {
  at: string;
  session: string;
  rooterKey: string;
  mode: WarmConfig["mode"];
  phase?: "streaming" | "idle";
  /** Pi's own economics for this refresh. */
  warmCost: number;
  missCost: number;
  continuationProbability: number;
  actionFromPi: "warm" | "stop";
  /** What this extension told Pi to do. */
  action: "warm" | "stop";
  /** In observe mode, what the gate would have said if it were armed. */
  gateVerdict?: "warm" | "stop";
  /** Whether a summarisation was in flight, which vetoes a warm on its own. */
  compacting: boolean;
  /**
   * What opened the newest request: `chat` and `terminal` are human-shaped, `peer` is a team-room ask or
   * delegation, `unknown` is anything the gate cannot attribute. Only the first two may arm a warm.
   */
  catalyst: Catalyst;
  /** What the catalyst was read from, in words. The message text itself never reaches this file. */
  catalystBasis: string;
  reason: string;
  evidence: ArmDecision["detail"];
  evidenceSource: { ok: boolean; key: string; error?: string };
  /** Human turns only. A scheduled run or a team-room wake does not raise this number; see `SessionRhythm`. */
  rhythm: { arrivals: number; humanArrivalsPerHour: number; medianGapMs?: number; sinceLastMs?: number };
  configProblems: string[];
  /** Set when this decision could not be written, or was not attempted because an earlier write is wedged. */
  logStalled?: true;
  logSkipped?: true;
  /** Post-compaction warm state, when this session had just compacted. */
  postCompaction?: {
    humanRecent: boolean;
    refreshCount: number;
    compactionAt?: string;
    reason: string;
  };
}

/**
 * The state of the log, kept apart from the decisions it records.
 *
 * A log that cannot be written must not change a decision, and it must not be able to hold a turn open either.
 * `appendFile` offers nothing to cancel - there is no signal to pass - so the ceiling is a `Promise.race` against
 * a timer rather than a timeout handed to the call. Racing returns the decision on time but leaves a blocked
 * worker in the thread pool, which is why a stall also shuts the door for `logRetryMs`: one wedged write is an
 * incident, while a fresh wedged write per decision is a leak that ends with the pool exhausted and every
 * decision paying the full ceiling.
 */
const logState = { broken: false, failures: 0, stalls: 0, skipped: 0, blockedUntilMs: 0, lastError: "" };

async function logDecision(ctx: ExtensionContext, record: LoggableRecord, cfg: RuntimeConfig, nowMs: number): Promise<void> {
  if (nowMs < logState.blockedUntilMs) {
    logState.skipped += 1;
    record.logSkipped = true;
    return;
  }
  const path = join(ctx.cwd, LOG_FILE);
  const writing = (async () => {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(record)}\n`);
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ceiling = new Promise<"stall">((resolve) => {
    timer = setTimeout(() => resolve("stall"), cfg.logTimeoutMs);
    // A timer that outlives a fast write must not keep the process, or a test run, waiting for it.
    timer.unref?.();
  });
  try {
    if ((await Promise.race([writing, ceiling])) === "stall") {
      logState.broken = true;
      logState.stalls += 1;
      logState.blockedUntilMs = nowMs + cfg.logRetryMs;
      logState.lastError = `no write inside ${cfg.logTimeoutMs}ms`;
      record.logStalled = true;
    } else {
      logState.broken = false;
    }
  } catch (error) {
    // A decision log that cannot be written must not change the decision, and must not look like one. It does
    // have to be *said*: an unwritable log is exactly the state in which a tool that reports nothing looks
    // healthy, so a fast failure counts too rather than only a wedged one.
    logState.broken = true;
    logState.failures += 1;
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code ?? error.message : String(error);
    logState.lastError = code;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The label rooter asked callers to send: what opened the turn this request belongs to.
 *
 * Rooter records it verbatim and cannot derive it (`docs/usage-attribution.md`, rooter `d0cd9ce`), and without it a
 * rooter event row says nothing about whether a prefix was kept warm for a person or for a scheduled job.
 */
const HEADER_CATALYST = "X-Turn-Catalyst";
/** Requests bound for rooter only. `strata` and `sushi` are direct providers in the fleet catalogue, and a header
 *  describing our turn shape is rooter's business, not theirs. */
const ROOTER_PROVIDER = "rooter";
/** A warm is dispatched within milliseconds of being approved, so this window only has to cover the dispatch, not
 *  the response. It is not a lease: an approval that never dispatched is cleared by the next decision or turn. */
const WARM_STAMP_WINDOW_MS = 10_000;

/**
 * What this request out of the session is, as far as the header hook can still tell.
 *
 * An approval we just made outranks everything else, because nothing else can still tell a warm from a turn. After
 * that it is the catalyst of the newest request-opening entry, with `unknown` dropped rather than sent: an
 * unattributable turn (a harness nudge, a scheduled job) is exactly the case where nobody has claimed the prefix,
 * and rooter omits an absent catalyst instead of inventing one.
 */
function catalystStamp(ctx: ExtensionContext, warmApprovedAt: number | undefined, nowMs = Date.now()): string | null {
  if (warmApprovedAt !== undefined && nowMs - warmApprovedAt <= WARM_STAMP_WINDOW_MS) return "warm";
  try {
    const read = latestRequestCatalyst(ctx.sessionManager.getBranch() as unknown as RhythmEntry[]);
    return read.catalyst === "unknown" ? null : read.catalyst;
  } catch {
    return null;
  }
}

/** The last decision this process made, for `/cache-warm`. */
let lastDecision: LoggedDecision | undefined;
/** A summarisation in flight on this session, whoever asked for it. See `armDecision`. */
let compacting = false;
/**
 * Post-compaction warm state, per session.
 *
 * Set by `session_compact`, cleared by `session_compact_failed` and by `session_shutdown`. `compactionAt` surviving
 * means the session is still post-compaction (the idle gate below reads that too); the timer is one warm per
 * compaction, and the count is what bounds a session that stays away from becoming a keep-alive loop.
 */
interface PostCompactionState {
  compactionAt: number;
  refreshCount: number;
  timer?: ReturnType<typeof setTimeout>;
  controller?: AbortController;
  inFlight: boolean;
}
let postCompaction: PostCompactionState | undefined;

export default function extension(pi: ExtensionAPI): void {
  if (!compactionExperimentsEnabled()) {
    // The same switch as the summariser and the scheduler, because this is the third member of the same experiment:
    // it exists to answer "is the prefix after a compaction worth warming", it overrides Pi's own warming decision,
    // and it hooks `session_before_compact`. A pod measuring a different compactor must not have it deciding spends
    // in the background. `CACHE_WARM_MODE=observe` already made it send nothing, but "inert by configuration" is a
    // weaker guarantee than "not loaded", and the difference is exactly what a benchmark needs.
    process.stderr.write(`${standDownLine("cache-warm-policy")}\n`);
    return;
  }
  /** When this session was last approved to warm, or `undefined`. Closure state, not module state: a warm decision
   *  belongs to one session, and two sessions sharing a process must not label each other's requests. */
  let warmApprovedAt: number | undefined;

  // Pi dispatches a warm it has just approved down the same provider path as a human turn - same prefix, same
  // header hook (sdk.js wires `transformHeaders` into the very options the warmer reuses), nothing on the request
  // saying which it is. This extension is the only one that knows whether the request leaving is a refresh it
  // approved, so the catalyst label rooter asked for is written here and nowhere else.
  pi.on("before_provider_headers", (event, ctx) => {
    if (ctx.model?.provider !== ROOTER_PROVIDER) return;
    const label = catalystStamp(ctx, warmApprovedAt);
    if (!label) return;
    // Stamped once per approval: Pi dispatches the warm it approved milliseconds after deciding, so the first
    // request to ask after an approval is that warm. A later request in the same turn is a turn.
    if (label === "warm") warmApprovedAt = undefined;
    event.headers[HEADER_CATALYST] = label;
  });

  pi.on("agent_start", () => {
    // A real turn is starting. Whatever warm this session was approved for has either gone out or been overtaken,
    // and a stale approval must not label a human request as a refresh.
    warmApprovedAt = undefined;
    // A real turn also answers the post-compaction question by itself: the request that is starting re-sends the
    // compacted prefix, so a warm waiting behind this turn would be a second full prefill of the same tokens on the
    // same box, and the person would feel it. Drop the pending timer rather than race them; the state survives,
    // because the session is still post-compaction for the idle gate.
    cancelPostCompactionTimer();
  });

  pi.on("session_before_compact", () => {
    compacting = true;
  });
  pi.on("session_compact", (_event, ctx) => {
    compacting = false;
    // A completed compaction leaves a cold prefix and nobody mid-turn, and it is the *only* moment a warm can land
    // before the person's next turn: Pi's own refresh timer fires from the request that opened a run, and after an
    // idle compaction there is no such request until the person comes back - which is the call the warm exists to
    // pay for. So this extension sends it, on a short settle timer, bounded to `POST_COMPACTION_MAX_REFRESHES`.
    armPostCompactionWarm(ctx);
  });
  pi.on("session_compact_failed", () => {
    compacting = false;
    // A failed compaction leaves no new prefix, so no warm is owed.
    clearPostCompaction();
  });
  pi.on("session_shutdown", () => {
    // A session that is going away owes nobody a refresh, and a timer outliving it would be a request for a prefix
    // no one can come back to.
    clearPostCompaction();
  });

  pi.on("cache_warming_decision", async (event, ctx) => {
    try {
      return await decideWarming(event, ctx);
    } catch (error) {
      // Pi's fallback when a handler throws is its own decision (`cache-warmer.js:220`). That fallback is safe
      // only while no model declares `cost`: on a priced model Pi's own economics answer warm, so a gate that
      // threw on the way to its answer would be invisible *and armed*. The failure path answers stop itself.
      warmApprovedAt = undefined;
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      await logGateFailure(ctx, event, `gate failed: ${reason}`);
      return { action: "stop" };
    }
  });

  /** A decision this extension could not finish still has to show up, carrying the stop it answered with. */
  async function logGateFailure(ctx: ExtensionContext, event: CacheWarmingDecisionEvent, reason: string): Promise<void> {
    try {
      const nowMs = Date.now();
      const cfg = readConfig(ctx);
      const key = rooterKey(ctx.sessionManager.getSessionId());
      const record: LoggedDecision = {
        at: new Date(nowMs).toISOString(),
        session: ctx.sessionManager.getSessionName?.() || ctx.sessionManager.getSessionId(),
        rooterKey: key,
        mode: cfg.mode,
        phase: event.continuationProbability >= 1 ? "streaming" : "idle",
        warmCost: event.warmCost,
        missCost: event.missCost,
        continuationProbability: event.continuationProbability,
        actionFromPi: event.action,
        action: "stop",
        gateVerdict: "stop",
        reason,
        evidence: { mode: cfg.mode, compacting, catalyst: "unknown", catalystBasis: reason, evidenceCalls: 0, humanArrivalsPerHour: 0 },
        compacting,
        catalyst: "unknown",
        catalystBasis: reason,
        evidenceSource: { ok: false, key, error: reason },
        rhythm: { arrivals: 0, humanArrivalsPerHour: 0 },
        configProblems: cfg.problems,
      };
      lastDecision = record;
      await logDecision(ctx, record, cfg, nowMs);
    } catch {
      // A row that cannot be written must not turn into a warm.
    }
  }

  /**
   * A row for the post-compaction warm. Deliberately not a `LoggedDecision`: Pi never asked this question, so there is
   * no `actionFromPi`, no warm/miss cost and no continuation probability to record. What it says instead is what the
   * gate decided, what the request actually cost, and how long after the compaction it went out - the three things
   * that decide whether this feature earns its keep.
   */
  interface PostCompactionWarmRecord extends LoggableRecord {
    at: string;
    kind: "post-compaction-warm";
    session: string;
    rooterKey: string;
    mode: WarmConfig["mode"];
    compactionAt: string;
    /** How long after the compaction the decision was taken. */
    ageMs: number;
    humanRecent: boolean;
    humanAgeMs?: number;
    /** The kind of interaction that made this session owed a warm, or `unknown` when there was none. */
    catalyst: Catalyst;
    catalystBasis: string;
    refreshCount: number;
    action: "warm" | "stop";
    gateVerdict: "warm" | "stop";
    /** Whether a request left the pod. Observe mode answers no and logs the verdict it would have acted on. */
    sent: boolean;
    reason: string;
    /** Wall time of the refresh, when one was sent. */
    ms?: number;
    stopReason?: string;
    usage?: { input: number; cacheRead: number; cacheWrite: number; output: number };
    error?: string;
    configProblems: string[];
  }

  /** The last post-compaction warm this process decided, for `/cache-warm`. */
  let lastPostCompaction: PostCompactionWarmRecord | undefined;

  function cancelPostCompactionTimer(): void {
    const state = postCompaction;
    if (!state?.timer) return;
    clearTimeout(state.timer);
    state.timer = undefined;
  }

  function clearPostCompaction(): void {
    const state = postCompaction;
    cancelPostCompactionTimer();
    state?.controller?.abort();
    postCompaction = undefined;
  }

  /**
   * A compaction just completed: wait the settle time, then try one bounded warm.
   *
   * One timer per compaction, so a session that compacts twice is judged twice rather than queued twice, and the
   * count resets here because the cap is per compaction (a fresh prefix, a fresh budget).
   */
  function armPostCompactionWarm(ctx: ExtensionContext): void {
    cancelPostCompactionTimer();
    const state: PostCompactionState = { compactionAt: Date.now(), refreshCount: 0, inFlight: false };
    postCompaction = state;
    // The config is read here rather than inside the timer so a bad `.pi/cache-warm.json` is reported on the row
    // that the same file decided.
    let cfg: RuntimeConfig;
    try {
      cfg = readConfig(ctx);
    } catch {
      cfg = { ...DEFAULT_WARM_CONFIG, problems: ["config unreadable"] };
    }
    const timer = setTimeout(() => {
      void runPostCompactionWarm(ctx, state);
    }, cfg.postCompactionWarmDelayMs);
    // A warm must never be the reason a process stays alive: a shut-down session owes nobody a refresh.
    timer.unref?.();
    state.timer = timer;
  }

  /**
   * Send the post-compaction warm, or say why not.
   *
   * This is the one place in the package that issues a provider request of its own. It exists because Pi's refresh
   * timer cannot cover this case: it arms from the request that opened an agent run, and an idle compaction has no
   * such request after it - so the first post-compaction call is the *first* call, and it pays 0-7% cached. The
   * transcript is rebuilt with Pi's own helpers (`buildSessionProjection` + `convertToLlm` + `normalizeContext`),
   * which is what makes the prefix the same one the person's next turn will extend; `X-Turn-Catalyst: warm` says on
   * the wire what this request is, exactly as the approved-refresh path does.
   */
  async function runPostCompactionWarm(ctx: ExtensionContext, state: PostCompactionState): Promise<void> {
    if (postCompaction !== state) return;
    state.timer = undefined;
    const nowMs = Date.now();
    const cfg = readConfig(ctx);
    let branch: RhythmEntry[] = [];
    try {
      branch = ctx.sessionManager.getBranch() as unknown as RhythmEntry[];
    } catch {
      branch = [];
    }
    let human: ReturnType<typeof latestHumanActivity>;
    try {
      human = latestHumanActivity(branch);
    } catch {
      human = undefined;
    }
    const decision = postCompactionWarmDecision(human, nowMs, state.refreshCount, cfg.postCompactionHumanWindowMs);
    const record: PostCompactionWarmRecord = {
      at: new Date(nowMs).toISOString(),
      kind: "post-compaction-warm",
      session: ctx.sessionManager.getSessionName?.() || ctx.sessionManager.getSessionId(),
      rooterKey: rooterKey(ctx.sessionManager.getSessionId()),
      mode: cfg.mode,
      compactionAt: new Date(state.compactionAt).toISOString(),
      ageMs: nowMs - state.compactionAt,
      humanRecent: decision.humanRecent,
      ...(human?.atMs === undefined ? {} : { humanAgeMs: Math.max(0, nowMs - human.atMs) }),
      catalyst: human?.catalyst ?? "unknown",
      catalystBasis: human?.basis ?? "no literal human interaction on the branch",
      refreshCount: decision.refreshCount,
      action: decision.action,
      gateVerdict: decision.action,
      sent: false,
      reason: decision.reason,
      configProblems: cfg.problems,
    };

    if (decision.action !== "warm") {
      lastPostCompaction = record;
      await logDecision(ctx, record, cfg, nowMs);
      return;
    }
    if (cfg.mode !== "arm") {
      // Observe: the point of shipping dark is to see what a spend would have bought, without buying it.
      record.reason = `${decision.reason}; observe mode sends nothing`;
      lastPostCompaction = record;
      await logDecision(ctx, record, cfg, nowMs);
      return;
    }
    // A run that compacted mid-flight has already re-issued the request it compacted for, and that request writes
    // the cache itself; warming beside it would be a second prefill of the same tokens on the same box, in front of
    // whoever is waiting. Give the session its grace period to settle and refuse if it is still working.
    const idleBy = Date.now() + cfg.postCompactionWarmIdleWaitMs;
    while (!ctx.isIdle() && Date.now() < idleBy) {
      if (postCompaction !== state) return;
      await sleep(250);
    }
    if (!ctx.isIdle()) {
      record.reason = `${decision.reason}; the session is mid-run, and the request Pi re-issued for this compaction re-sends the prefix itself`;
      lastPostCompaction = record;
      await logDecision(ctx, record, cfg, Date.now());
      return;
    }
    const model = ctx.model as (Record<string, unknown> & { provider?: string; id?: string; promptCache?: { short?: number } }) | undefined;
    if (!model || !model.provider || !model.id) {
      record.reason = `${decision.reason}; no model selected, so there is no prefix to warm`;
      lastPostCompaction = record;
      await logDecision(ctx, record, cfg, nowMs);
      return;
    }
    // Pi's own rule: a model that declares no prompt cache lifetime has no entry for a warm to refresh.
    if (typeof model.promptCache?.short !== "number" || model.promptCache.short <= 0) {
      record.reason = `${decision.reason}; ${model.provider}/${model.id} declares no prompt-cache lifetime`;
      lastPostCompaction = record;
      await logDecision(ctx, record, cfg, nowMs);
      return;
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    state.controller = controller;
    state.inFlight = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const projection = ctx.sessionManager.buildSessionProjection();
      const messages = await convertToLlm(projection.messages as never);
      const context = normalizeContext({ messages: messages as never });
      timeout = setTimeout(() => controller.abort(), cfg.postCompactionWarmTimeoutMs);
      timeout.unref?.();
      // Thinking level on or off is part of the cached prefix on the templates these boxes run, so it is copied from
      // the session rather than defaulted: a warm sent with the wrong one refreshes a prefix nobody will ask for.
      const level = ctx.thinkingLevel;
      const stream = ctx.modelRegistry.streamSimple(model as never, context as never, {
        maxTokens: 1,
        cacheRetention: "short",
        // Not in this package's pinned Pi types (1.5.0) but honoured by the runtime: a replay must not replace the
        // real conversation's provider-side state.
        ...{ disableContinuation: true },
        signal: controller.signal,
        headers: { [HEADER_CATALYST]: "warm" },
        ...(level === undefined || level === "off" ? {} : { reasoning: level as never }),
      } as never);
      const message = await stream.result();
      const usage = (message as unknown as { usage?: Record<string, number> }).usage;
      record.sent = true;
      record.ms = Date.now() - startedAt;
      record.stopReason = (message as { stopReason?: string }).stopReason;
      const failure = (message as { errorMessage?: string }).errorMessage;
      if (failure) record.error = failure;
      if (usage) {
        record.usage = {
          input: Number(usage.input ?? 0),
          cacheRead: Number(usage.cacheRead ?? 0),
          cacheWrite: Number(usage.cacheWrite ?? 0),
          output: Number(usage.output ?? 0),
        };
      }
      if (record.stopReason === "error" || record.stopReason === "aborted") {
        record.reason = `${decision.reason}; the refresh ${record.stopReason === "aborted" ? "was aborted" : "failed"}`;
      } else {
        // Only a warm that actually went out spends one of the bounded refreshes.
        state.refreshCount += 1;
        record.reason = `${decision.reason}; warm sent`;
        record.refreshCount = state.refreshCount;
      }
    } catch (error) {
      record.sent = true;
      record.ms = Date.now() - startedAt;
      record.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      record.reason = `${decision.reason}; the refresh threw`;
    } finally {
      if (timeout) clearTimeout(timeout);
      state.controller = undefined;
      state.inFlight = false;
    }
    lastPostCompaction = record;
    await logDecision(ctx, record, cfg, nowMs);
  }

  async function decideWarming(event: CacheWarmingDecisionEvent, ctx: ExtensionContext): Promise<CacheWarmingDecisionEventResult> {
    const nowMs = Date.now();
    const cfg = readConfig(ctx);
    const branch = ctx.sessionManager.getBranch() as unknown as Parameters<typeof sessionRhythm>[0];
    const [evidence, rhythm] = [
      await readEvidence(ctx, cfg, nowMs),
      sessionRhythm(branch, nowMs, cfg.evidenceWindowMs),
    ];
    // A catalyst read that throws must not cost the session its decision, and must not be allowed to look like a
    // human turn: an unreadable tail answers `unknown`, which vetoes.
    let catalyst: CatalystRead;
    try {
      catalyst = latestRequestCatalyst(branch);
    } catch (error) {
      catalyst = { catalyst: "unknown", basis: `catalyst read failed: ${error instanceof Error ? error.name : String(error)}` };
    }
    // `continuationProbability >= 1` is Pi's own statement that the run is still streaming; `isIdle()` is the
    // session's. Either one being mid-turn is enough to veto, so a warm never lands on a box that is already
    // generating this session's request.
    const active = !ctx.isIdle() || event.continuationProbability >= 1;
    // The post-compaction warm: a session that just compacted is quiet, its prefix is cold, and the person who
    // asked for the compaction is the one who would pay the cold prefill on their next turn. The predictor is a
    // literal human interaction, not a return-band guess, because the idle path by definition cannot see when
    // anyone returns. Only a session whose last compaction is still on record is eligible; the cap is per
    // compaction. This is the *second* chance for the case: the extension already sent its own warm right after the
    // compaction, and this path is what keeps the prefix resident afterwards, while the cap holds.
    const postCompactionState = postCompaction;
    let postCompactionDecision: ReturnType<typeof postCompactionWarmDecision> | undefined;
    if (postCompactionState !== undefined) {
      let human;
      try {
        human = latestHumanActivity(branch);
      } catch {
        human = undefined;
      }
      postCompactionDecision = postCompactionWarmDecision(human, nowMs, postCompactionState.refreshCount, cfg.postCompactionHumanWindowMs);
    }
    // A post-compaction session is governed by the post-compaction decision, not by the regular gate: the
    // session just compacted, its prefix is cold, and the bounded warm is the one path that pays for it. The
    // regular gate still runs - its evidence is already computed and its detail is what the log row records -
    // and when the post-compaction decision is not warm, the action is overridden to stop. The cap is not a
    // ceiling on the regular gate either: the post-compaction decision is the gate for this session.
    const postCompactionGate = postCompactionDecision?.humanRecent === true
      ? { humanRecent: true, refreshCount: postCompactionDecision.refreshCount }
      : undefined;
    const regular = armDecision(evidence.rows, rhythm, cfg, event.action, { compacting, catalyst, active, postCompaction: postCompactionGate });
    let decision: ArmDecision;
    if (postCompactionState !== undefined && postCompactionDecision?.action === "stop") {
      decision = {
        action: "stop",
        reason: postCompactionDecision.reason,
        detail: { ...regular.detail, gateVerdict: "stop", postCompaction: true },
      };
    } else {
      decision = regular;
      // A warm that was actually sent (arm mode) consumes the bounded refresh; an observe-mode "would have"
      // warm spends nothing and must not move the count. The cap is per compaction and is enforced by the
      // post-compaction decision itself, so the pending state is not cleared here: once a session is
      // post-compaction, the post-compaction decision governs it.
      if (decision.action === "warm" && cfg.mode === "arm" && postCompactionGate && postCompaction) {
        postCompaction.refreshCount += 1;
      }
    }
    // Pi sends a warm it has just been approved for down the same provider path as a human turn, with nothing on
    // the request telling them apart. Say it here, where the approval is actually made, so the request can be
    // labelled at the header hook; a veto retracts the claim instead of leaving an older one standing.
    warmApprovedAt = decision.action === "warm" ? nowMs : undefined;
    const record: LoggedDecision = {
      at: new Date(nowMs).toISOString(),
      session: ctx.sessionManager.getSessionName?.() || ctx.sessionManager.getSessionId(),
      rooterKey: evidence.key,
      mode: cfg.mode,
      // Pi does not put the phase on the event; its continuation probability is the phase spelled out
      // (1 while the run that sent the request is still streaming, 0.15 once the agent has settled).
      phase: event.continuationProbability >= 1 ? "streaming" : "idle",
      warmCost: event.warmCost,
      missCost: event.missCost,
      continuationProbability: event.continuationProbability,
      actionFromPi: event.action,
      action: decision.action,
      reason: decision.reason,
      gateVerdict: decision.detail.gateVerdict,
      evidence: decision.detail,
      compacting,
      catalyst: catalyst.catalyst,
      catalystBasis: catalyst.basis,
      evidenceSource: { ok: evidence.ok, key: evidence.key, ...(evidence.error ? { error: evidence.error } : {}) },
      rhythm: {
        arrivals: rhythm.arrivals,
        humanArrivalsPerHour: Math.round(rhythm.humanArrivalsPerHour * 100) / 100,
        ...(rhythm.medianGapMs === undefined ? {} : { medianGapMs: Math.round(rhythm.medianGapMs / 100) * 100 }),
        ...(rhythm.sinceLastMs === undefined ? {} : { sinceLastMs: Math.round(rhythm.sinceLastMs / 100) * 100 }),
      },
      configProblems: cfg.problems,
      ...(postCompactionDecision ? { postCompaction: { humanRecent: postCompactionDecision.humanRecent, refreshCount: postCompactionDecision.refreshCount, compactionAt: postCompactionState !== undefined ? new Date(postCompactionState.compactionAt).toISOString() : undefined, reason: postCompactionDecision.reason } } : {}),
    };
    lastDecision = record;
    await logDecision(ctx, record, cfg, nowMs);
    // Pi falls back to its own decision when a handler throws, so the answer is always given explicitly here
    // and the throw path is answered by the caller above, not left to Pi's economics.
    return { action: decision.action };
  }

  pi.registerCommand("cache-warm", {
    description: "Show the cache warming policy: mode, the last decision, and the rhythm it was judged from",
    handler: async (_args, ctx) => {
      const cfg = readConfig(ctx);
      const lines = [`cache warm policy: ${cfg.mode}`];
      lines.push(
        `arms when the newest request was human-shaped (chat or terminal), nothing has been idle past ${Math.round(cfg.maxIdleMs / 60000)}m, median recompute >= ${cfg.minRecomputeTokens} tokens, human arrivals >= ${cfg.minArrivalsPerHour}/h and the prefill avoided >= ${cfg.minSavedSeconds}s; vetoes a session already reading ${Math.round(cfg.vetoCacheHitRate * 100)}% from cache`,
      );
      for (const problem of cfg.problems) lines.push(`config: ${problem}`);
      const last = lastDecision;
      if (!last) {
        lines.push("no decision taken yet in this session (Pi has not asked, or warming never armed)");
      } else {
        lines.push(
          `last decision ${last.at}: pi ${last.actionFromPi} -> us ${last.action} (warm cost $${last.warmCost.toFixed(6)}, miss cost $${last.missCost.toFixed(6)}, pi continuation ${last.continuationProbability})`,
        );
        lines.push(`  catalyst: ${last.catalyst} (${last.catalystBasis})${last.evidence.catalystVetoed ? " - the only rule that stood in the way" : ""}`);
        lines.push(`  ${last.reason}`);
        const saved = last.evidence.coldSecondsAvoided;
        lines.push(
          `  evidence: ${last.evidence.evidenceCalls} calls, median recompute ${last.evidence.medianComputedTokens ?? "n/a"} tokens${saved === undefined ? "" : `, ~${saved}s of prefill a warm would have avoided`}`,
        );
        lines.push(`  rhythm: ${last.rhythm.arrivals} human arrivals in the window, ${last.rhythm.humanArrivalsPerHour}/h (a peer or scheduled turn is not counted here)${last.rhythm.medianGapMs === undefined ? "" : `, median gap ${Math.round(last.rhythm.medianGapMs / 1000)}s`}`);
        if (last.postCompaction) {
          lines.push(`  post-compaction warm: ${last.postCompaction.humanRecent ? `human interaction inside the window (${last.postCompaction.refreshCount} refresh(es) already sent)` : "not eligible"} - ${last.postCompaction.reason}`);
        }
        if (last.evidenceSource.error) lines.push(`  evidence problem: ${last.evidenceSource.error}`);
      }
      lines.push(`decisions: ${join(ctx.cwd, LOG_FILE)}`);
      const warm = lastPostCompaction;
      if (warm) {
        // The post-compaction warm is its own path, with its own sender, so it gets its own line rather than being
        // folded into a Pi decision that never asked this question.
        lines.push(
          `last post-compaction warm ${warm.at}: ${warm.action === "warm" ? (warm.sent ? "sent" : `would have sent (${warm.mode})`) : "refused"} - ${warm.reason}`,
        );
        if (warm.sent && warm.usage) {
          const cached = warm.usage.input + warm.usage.cacheRead > 0 ? Math.round((100 * warm.usage.cacheRead) / (warm.usage.input + warm.usage.cacheRead)) : 0;
          lines.push(
            `  ${warm.ms ?? "?"}ms, ${warm.usage.input} input / ${cached}% cached before it, ${warm.usage.output} output, stop ${warm.stopReason ?? "?"}${warm.error ? `, error ${warm.error}` : ""}`,
          );
        }
      }
      if (logState.broken || logState.skipped > 0) {
        lines.push(
          `log problem: ${logState.failures + logState.stalls} write(s) failed (${logState.lastError || "no detail"}) and ${logState.skipped} decision(s) were not written while a wedged write was outstanding; the decisions still ran and still answered Pi — the log is what is missing`,
        );
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
