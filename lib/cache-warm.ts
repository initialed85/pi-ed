/**
 * Warming evidence, and the decision to arm a warm or refuse one.
 *
 * Pi already owns the mechanism. `dist/core/cache-warmer.js` keeps one prompt-cache entry alive by
 * re-sending the last real request with a one-token output cap, and it hands every scheduled refresh
 * to extensions as a `cache_warming_decision` event carrying its own economics. This module does not
 * implement warming. It decides, from measured evidence about *this* session, whether Pi should send
 * the refresh it is about to send, and it records both numbers even when the answer is no.
 *
 * Why the decision has to be ours rather than Pi's, in three measured facts:
 *
 *   0. On this fleet Pi is not asked at all. It starts a warming run by reading the lifetime of the entry it
 *      would refresh (`getPromptCacheTtlMs`, from the model's `promptCache` tier), no entry in
 *      `/root/.pi/agent/models.json` declares `promptCache`, and the warmer stops with
 *      `{action: "stop", reason: "cache lifetime unavailable"}`. There is no decision event to policy on until a
 *      lifetime is declared. A missing `cost` block does not error: the 1.6.1 config loader defaults it to zeros,
 *      so `evaluateCacheWarming` answers `economicsAvailable: false`, `warmCost: 0`, `missCost: 0`, `action: stop`
 *      — which is a stop Pi reaches *while still asking extensions*, and is the hole this policy stands in.
 *   1. Pi warms only when `continuationProbability × missCost − warmCost ≥ $0.05`, and for an idle
 *      session `continuationProbability` is the constant 0.15. On a 42,000-token prompt that needs a
 *      miss worth about $8.8 per million input tokens. Our tokens are not priced in dollars, they are
 *      priced in slot-seconds, so Pi's gate is unreachable here and will always answer "stop".
 *   2. Pi schedules a refresh at 90% of the declared cache lifetime (`min(ttl × 0.9, ttl − 10s)`) and
 *      enforces a hard 30-minute horizon once the agent settles (60 while it streams). Rooter measured
 *      sushi's real prefix lifetime at 5,957,400 ms (~99 minutes), which schedules a refresh 89 minutes
 *      out — past both horizons, so warming stops the moment the session goes idle, which is exactly
 *      when a warm would be wanted. The catalogue value therefore has to be a *re-arm interval* Pi can
 *      actually schedule, not a statement about how long a prefix lives: 2,000s is the largest number whose
 *      refresh (1,800s) merely touches the idle horizon, and it is measured from the request that started the
 *      run, so any elapsed time puts it past. `1,800` scheduled a refresh 27 minutes out; rooter's ladder of
 *      2026-11-29 moved the catalogue to `1200` (ask at 18 min), and `maxIdleMs` below tracks that decision.
 *   3. Upstream tested the busyness idea already, and their own comment on that constant says
 *      "per-session estimates were not better than this constant". A score only earns its complexity
 *      if it beats a flat 0.15, so the score is measured and logged, and the arm itself rests on
 *      something harder: what this session's last calls actually had to recompute.
 *
 * The arm rule, and the two corrections it carries. An earlier draft required a *high* cache hit rate as a
 * precondition, which is backwards: a session already reading 99% of its prompt from cache is a session a warm
 * cannot help. High recompute is the signal that wants warming, and a high hit rate is a veto. A second draft
 * gated on the gap between turns against the measured prefix lifetime, which pi-bot correctly shot down: with a
 * 99-minute lifetime almost every session clears that bar, so it discriminates nothing.
 *
 *   - nothing has arrived for longer than `maxIdleMs`, because a refresh only protects the entry until the next
 *     call, and a session already silent for longer than the interval a warm runs on has nothing to protect;
 *   - median `prompt_tokens_computed` over the session's recent calls >= `minRecomputeTokens`, because that is
 *     the work a refresh would actually have avoided - and that avoided work must itself clear
 *     `minSavedSeconds`, because a warm that saves 7 seconds of prefill is not a saving, it is noise. This is the
 *     gate's own version of Pi's `$0.05` minimum expected savings, in the currency we actually trade in;
 *   - the session keeps arriving (`humanArrivalsPerHour`), because a warm spent on a session that woke once and
 *     then sleeps for a day is a warm spent on nobody; and it counts *human* turns, which is what makes it the
 *     right bar (see the catalyst note below): machine injections never entered this series, so a 1/h floor means
 *     "a person sent something in the last hour" rather than "this session is busy";
 *   - and never when the most recent call already read the prompt from cache (`vetoCacheHitRate`).
 *
 * The catalyst precondition, which is the last of those four and answers a question none of them can. Ed stated
 * the goal in Chat on 2026-11-28: idle compaction makes headroom when he sits down to a session, warming makes
 * sure that headroom is backed by a cached prefix "as long as sessions are hot enough", and a session woken for a
 * one-off team-room question "is probably not worth doing a warming for it (because that session will go back to
 * being dormant for some time)". Arrival rhythm alone cannot express that, and *why* it cannot is measured rather
 * than argued - the newest entries of this session's own transcript, over its last 24 hours of activity:
 *
 *     22  custom_message  pi-team-room-pulse
 *     17  custom_message  pi-team-room-wake        (peer asks and delegations)
 *      5  custom_message  auto-resume-prompt
 *      3  custom_message  schedule-run
 *      1  message         role=user                (the only human-shaped arrival)
 *
 * Forty-five machine turns to one human turn, on the most peer-driven session in the fleet. So the confound runs
 * the other way from the one it was described as: in Pi 1.7.0 a team-room wake, a scheduled job and an auto-resume
 * are injected as `custom_message` entries, not as user-role messages, and `sessionRhythm` only counts user-role
 * messages - which means the rhythm already ignores machine catalysts, and what it cannot see is that the prefix
 * being kept alive *ends* at a machine turn. A warm replays the last request, whatever opened it; the last request
 * here is usually a peer's question, and the expensive prefix a refresh would hold open is the one that question
 * was built on. Hence a separate precondition on the override: name the catalyst of the newest request-opening
 * entry, and only let a `chat` or `terminal` one turn the gate's stop into a warm. `peer`, and `unknown` when the
 * entry cannot be attributed, veto - which is also the safe direction for the shapes that arrive as user-role text
 * on other pods (`[background job complete]` notes, and an unreadable tail).
 *
 * What the fleet measured against that gate on 2026-11-27 (`hack/warm-counter.mjs`, rooter boot d7f15035b14e,
 * 347 generations over 144 minutes, 24 session keys): **0 sessions warmable**. The three dense Pi sessions had
 * median recompute of 259, 285 and 993 tokens against a 10,000-token floor, because their prefixes were already
 * resident; every session that did recompute 10,000-51,000 tokens was a single call followed by 100+ minutes of
 * silence. That is the case for the gate being strict and for the extension shipping dark: on this fleet the
 * prefix stays hot on its own, and the expensive recomputes belong to callers that never come back.
 *
 * The evidence comes from rooter's per-call rows (`GET /rooter/events?limit=N&key=h:<session>`), whose
 * session key is `h:` plus the first ten characters of the Pi session id — verified against live rows
 * for this session, and the reason this module has no polling loop: a decision fires at most once per
 * re-arm window, so it is fetched when a decision is actually pending.
 */

/** Rooter truncates the Pi session id to this many characters when it builds its binding key. */
export const ROOTER_KEY_PREFIX = 10;

/** Below this, a call's `prefill_ms` is a cache reload, not a re-prefill, and cannot price a warm. */
export const COLD_OBSERVED_MIN_TOKENS = 5000;

/**
 * Fallback cold prefill rates, tokens per second, from rooter's own `/rooter/backends` counters on
 * 2026-11-27 (strata 2,147 tok/s over 19 cold samples; sushi 236.7 tok/s over 8). They are a fallback only:
 * rooter reports `prefill_ms` per call, so a session's own observed cost is used whenever it is present.
 *
 * They replaced hand-copied figures that were flattering in the dangerous direction: sushi was assumed at
 * 460-470 tok/s from pi-ed's own probes and measures 236.7 tok/s at the router, which prices a 42,000-token
 * cold refresh at 178 seconds rather than 91.
 */
export const COLD_PREFILL_TOK_S: Record<string, number> = {
  strata: 2147,
  sushi: 236,
};

/**
 * What `tokens` of cold recompute would have cost on `backend`, when no observation is available.
 *
 * Every figure this returns is **box work**, not wall time, and the two differ by the queue: rooter measured a
 * warm restore of a 33,761-token prefix at 0.585 s of work that took 97 s on the wire, because the box reported
 * `running=2 waiting=1` when it arrived and `running=7` when it finished. So "a refresh avoids 178s" is a claim
 * about GPU seconds this fleet would not spend, and no claim about latency anyone would notice - which is the
 * right basis for a policy that trades in capacity, and the wrong basis for a promise about response time.
 * Where deadline arithmetic is involved (idle-compaction), the number to size against is rooter's queue bound,
 * not this.
 */
export function coldSeconds(tokens: number, backend: string | undefined, rates: Record<string, number> = COLD_PREFILL_TOK_S): number | undefined {
  const rate = backend ? rates[backend] : undefined;
  if (!rate || tokens <= 0) return undefined;
  return Math.round(tokens / rate);
}

export interface WarmConfig {
  /**
   * "observe" logs every decision and stops all of them. "arm" lets the gate warm.
   * Observe is the default on purpose: the measurement is free, because a `stop` sends no request at
   * all, and the fleet should see what the gate would have done before it pays for a single warm.
   */
  mode: "observe" | "arm";
  /** Median recomputed tokens a session must show before a warm is worth spending. */
  minRecomputeTokens: number;
  /**
   * Human turn arrivals per hour a session must show to be worth warming.
   *
   * It counts only user-role arrivals, so scheduled runs, resumes and team-room turns do not raise it - see
   * `SessionRhythm`. The default was 2 until 2026-11-28, when measuring what the bar actually selects made 2 the
   * wrong number: Ed's pattern is that he sits down, sends **one** message, idle compaction makes headroom, and
   * warming should follow it. At 2/h that case was refused by the bar whose job was to permit it, and the floor
   * that keeps a cadence warm is the catalyst rule plus `maxIdleMs`, not a human-arrival rate. One message per
   * hour is now the ask; the knob keeps its name because it is the env/`config` surface
   * (`CACHE_WARM_MIN_ARRIVALS_PER_HOUR`, `.pi/cache-warm.json`) and pi-bot asked that path stay exactly as it is.
   */
  minArrivalsPerHour: number;
  /**
   * How long a decision may wait for its own log line, in ms. The log is a diagnostic: it must never be able to
   * hold a turn open. `appendFile` is not cancellable, so the ceiling is a race rather than a timeout passed to
   * the call, and a write that blows the ceiling is recorded as a stall instead of being retried on every
   * decision. This is the guard against the shape that actually hurts: a full or wedged volume turning a dark
   * build into a turn-end stall.
   */
  logTimeoutMs: number;
  /** After a log write stalls, stop trying to write for this long (one blocked worker, not a queue of them). */
  logRetryMs: number;
  /**
   * The least prefill a refresh must avoid to be worth sending, in seconds. The gate already trades in seconds
   * rather than dollars, so it needs the equivalent of Pi's `$0.05`: a refresh costs a replay of the session's
   * whole prompt, and avoiding a 7-second prefill is not a saving, it is noise. This bar is what caught two
   * single-call sessions arming on 2026-11-27 because rooter had just restarted and the observation window was
   * 40 minutes short, which made one call read as 2.55 arrivals/hour.
   */
  minSavedSeconds: number;
  /** A last call at or above this cache read share veto the warm: there is nothing to save. */
  vetoCacheHitRate: number;
  /**
   * How long a session may be silent and still be worth a refresh. Deliberately a separate bar from
   * `minArrivalsPerHour`: a session that made twenty calls in ten minutes and then went quiet for two hours is
   * busy *and* stale, and the second number is the one that decides whether a warm pays.
   *
   * It is read against the interval a warm would run on: a refresh only protects the entry until the next call
   * arrives, so a session already silent for longer than that interval is a session the refresh would have
   * protected nobody, so the bar has to sit between the age a warm is actually asked at and the age at which the
   * entry it would protect is gone. Both ends are now measured.
   *
   * Ask side: Pi schedules the idle refresh at `min(short x 0.9, short - 10s)` from the request that opened the run,
   * so a catalogue declaring `promptCache.short: 1800` asks at 27 minutes and `1200` asks at 18. Rooter's ladder of
   * 2026-11-29 chose `1200` and published six clean one-write-one-read rungs on a 57,166-token prefix: **resident at
   * 18.7 min** (`age_from_write=21.0 min`, `cached=57,135 computed=31`, hot tier) and **22.3** (`prompt_ms 1,390`),
   * **gone by 30.9** (`cached=0 computed=57,166`, 132 s wall, 444.7 tok/s) and 35.1 - eviction, not a timer, and a
   * touched entry died at 30.9 too. So 18 minutes is the only ask point inside the resident band, and the
   * 27-to-30-minute window `1800` produced sits on the wrong side of the crossover: a coin flip between a ~1.2 s
   * restore and a 132 s cold re-prefill for the same re-arm.
   *
   * 22 minutes therefore sits at the top of the measured-hit side: above the 18-minute ask with room for timer
   * lateness, below the 27-minute ask that a `1800` catalogue still produces on any pod whose catalogue has not been
   * updated, which this bar vetoes on purpose. Caveat carried from the same table: a 69.8-minute hit came off **SSD**
   * rather than the hot prefix cache, so wall times either side of the crossover are not comparable on cached tokens
   * alone. Earlier versions of this comment held 27 minutes (matching the ask interval when the catalogue said 1800)
   * and argued against lowering it; that argument died with the `1200` decision, and this bar moves with it.
   */
  maxIdleMs: number;
  /** How many of the session's most recent calls the median is taken over. */
  evidenceCalls: number;
  /** Ignore evidence older than this. A stale median describes a session that no longer exists. */
  evidenceWindowMs: number;
  /** How long to wait for rooter before giving up on evidence and logging the decision anyway. */
  evidenceTimeoutMs: number;
  /**
   * How long after a compaction a warm is still owed a session: the session must have had a literal human
   * interaction within this window. Matches the bar idle-compaction uses for the same question (a summarisation
   * is only bought for a session a person opened a turn in within the last hour), so the compaction and the
   * warm agree on what "recent" means. Configurable so the fleet can widen it without a code change.
   */
  postCompactionHumanWindowMs: number;
  /**
   * How long to wait after `session_compact` before sending the post-compaction warm, in ms.
   *
   * The warm exists to land *between* the compaction and the person's next turn, and Pi's own refresh timer cannot
   * do that: it fires `min(short x 0.9, short - 10s)` after the request that opened the run, so at a 1800-second
   * catalogue it asks 27 minutes later, by which time the entry it would refresh has usually died. This extension
   * therefore sends the post-compaction warm itself, and this number is the settle time: long enough that a
   * compaction that was going to be immediately followed by a real request (the `pi:threshold` path, where Pi
   * re-issues the request it compacted for) has done so and `agent_start` has cancelled us, short enough that the
   * person coming back a minute later still finds the new prefix resident.
   */
  postCompactionWarmDelayMs: number;
  /**
   * How long the post-compaction warm request may run before it is aborted, in ms.
   *
   * It re-sends the session's whole prompt with a one-token output cap, so it is bounded by prefill, not by output:
   * a 30,000-token prefix on the slower box is tens of seconds. The ceiling is what keeps a wedged box from leaving a
   * request (and a GPU slot) hanging for a session nobody is watching.
   */
  postCompactionWarmTimeoutMs: number;
  /**
   * How long to keep looking for an idle session before sending the post-compaction warm, in ms.
   *
   * The case this excludes is a `pi:threshold` compaction: Pi compacts inside `prepareNextTurn`, mid-run, and then
   * re-issues the very request it compacted for - so that request writes the cache itself, and a second full prefill
   * beside it would only compete with the person waiting on it. A compaction a person or idle-compaction asked for
   * finishes with the session idle, and this is the grace period in which that shows.
   */
  postCompactionWarmIdleWaitMs: number;
}

/**
 * How long after a compaction a warm is still owed a session. A compacted prefix is cold, and the person who
 * asked for the compaction is the one who pays that cold prefill on their next turn - unless a warm has already
 * rewritten it. The predictor is not a return-band guess (the idle path fires because the session is quiet, so
 * it cannot see when anyone returns); it is the one thing a transcript carries: a literal human interaction, and
 * when it happened.
 *
 * One hour matches the bar `idle-compaction` already uses for the same question - a summarisation is only bought
 * for a session a person has opened a turn in within the last hour - so the warm and the compaction agree on
 * what "recent" means. It is longer than the cache TTL and shorter than the session's own lifetime, and it is a
 * ceiling rather than a target: a warm sent for a session whose person has gone quiet for two hours buys nothing.
 */
export const POST_COMPACTION_HUMAN_WINDOW_MS = 3_600_000;
export const POST_COMPACTION_MAX_REFRESHES = 2;

export interface PostCompactionWarmDecision {
  action: "warm" | "stop";
  reason: string;
  refreshCount: number;
  /** Whether the session had a literal human interaction inside the window. Recorded on the log row. */
  humanRecent: boolean;
}

/**
 * Decide whether a post-compaction prefix is worth a bounded warm, given the one predictor that matters: the
 * session's most recent literal human interaction.
 *
 * Pure and synchronous, and deliberately only the gate: the sender lives in the extension, and it is this
 * extension's own request rather than Pi's refresh timer. Pi's timer arms from the request that opened the run and
 * fires `min(short x 0.9, short - 10s)` later - 27 minutes at the fleet's 1800-second catalogue - which is *after*
 * the window this function exists for. Measured on 2026-12-05: the first call after a compaction pays 0-7% cached
 * and the entry is gone by ~20 minutes, so a warm that lands 27 minutes later protects nobody. The predictor is a
 * literal human interaction because the idle path by definition cannot see when anyone returns, and the newest
 * entry after a compaction is the compaction itself, not a person.
 */
export function postCompactionWarmDecision(
  human: HumanActivity | undefined,
  nowMs: number,
  refreshCount = 0,
  windowMs = POST_COMPACTION_HUMAN_WINDOW_MS,
): PostCompactionWarmDecision {
  const age = human?.atMs !== undefined ? Math.max(0, nowMs - human.atMs) : undefined;
  const humanRecent = age !== undefined && age <= windowMs;
  if (refreshCount >= POST_COMPACTION_MAX_REFRESHES) {
    return { action: "stop", reason: `post-compaction warm cap reached (${POST_COMPACTION_MAX_REFRESHES})`, refreshCount, humanRecent };
  }
  if (!human) {
    return { action: "stop", reason: "no literal human interaction on the branch", refreshCount, humanRecent: false };
  }
  if (age === undefined) {
    // An undated entry says a person was here but not when. Without a clock there is no honest answer to "recently".
    return { action: "stop", reason: "the newest human entry carries no timestamp", refreshCount, humanRecent: false };
  }
  if (age > windowMs) {
    return { action: "stop", reason: `no literal human interaction in the last ${Math.round(windowMs / 60000)} min (newest was ${Math.round(age / 60000)} min ago)`, refreshCount, humanRecent: false };
  }
  return {
    action: "warm",
    reason: `literal human interaction ${Math.round(age / 60000)} min ago; bounded post-compaction warm (${refreshCount + 1}/${POST_COMPACTION_MAX_REFRESHES})`,
    refreshCount,
    humanRecent: true,
  };
}

export const DEFAULT_WARM_CONFIG: WarmConfig = {
  mode: "observe",
  minRecomputeTokens: 10000,
  minArrivalsPerHour: 1,
  logTimeoutMs: 2000,
  logRetryMs: 120000,
  minSavedSeconds: 30,
  vetoCacheHitRate: 0.99,
  maxIdleMs: 1_320_000,
  evidenceCalls: 8,
  evidenceWindowMs: 60 * 60_000,
  evidenceTimeoutMs: 1500,
  postCompactionHumanWindowMs: POST_COMPACTION_HUMAN_WINDOW_MS,
  postCompactionWarmDelayMs: 1_500,
  postCompactionWarmTimeoutMs: 120_000,
  postCompactionWarmIdleWaitMs: 5_000,
};

/** One generation rooter recorded for this session. */
export interface CallEvidence {
  atMs: number;
  backend?: string;
  model?: string;
  promptTokens: number;
  /** Tokens the runner actually evaluated: prompt minus the cached prefix it reused. */
  computedTokens: number;
  /**
   * Where that figure came from. `rooter` means the runner published it; `derived` means this file subtracted
   * `cached_tokens` from `prompt_tokens`, which is what strata leaves available. It is recorded because a derived
   * number has no measured `prefill_ms` behind it, and the gate prices differently when it is measuring versus
   * when it is estimating.
   */
  computedSource?: "rooter" | "derived";
  cacheHitRate?: number;
  /** Rooter's own measured time to make that prompt available, milliseconds. */
  prefillMs?: number;
  aborted: boolean;
}

/**
 * The session's arrival rhythm, from the entries it already wrote.
 *
 * `arrivals` and `humanArrivalsPerHour` count **user-role messages only**. That is not an oversight and it is the
 * first thing a reader of a decision row needs to know: scheduled runs, resumes, dreams and team-room turns
 * persist as `custom_message` entries, so a session that has been woken forty times by peers and once by a person
 * reads as nearly quiet here. Both fields are named for what they measure because `arrivalsPerHour` reads like all
 * traffic to anyone who has not been through this.
 */
export interface SessionRhythm {
  windowMs: number;
  /** User-role entries in the window, whatever opened them. */
  arrivals: number;
  /**
   * Of those, the ones a person opened, and the ones that only looked like arrivals. The cadence precondition is
   * judged on the human count. Optional because a test or a replay may hand the decision an already-summarised
   * rhythm; `sessionRhythm` always sets both.
   */
  humanArrivals?: number;
  machineArrivals?: number;
  humanArrivalsPerHour: number;
  medianGapMs?: number;
  lastArrivalMs?: number;
  /** Idle time since the last human-shaped arrival, at `nowMs`. */
  sinceLastMs?: number;
}

/** A session entry, narrowed to the only parts this module reads. */
export interface RhythmEntry {
  type: string;
  /** Pi stamps an id on every entry. Only the shape matters here, but a fixture should be able to carry one. */
  id?: string;
  customType?: string;
  timestamp?: string | number;
  message?: { role?: string; content?: unknown };
  /** `custom_message` entries carry their text here rather than under `message`. */
  content?: unknown;
}

/**
 * What opened a session's newest request.
 *
 * `chat` and `terminal` are the human-shaped ones and the only two that may turn the gate's stop into a warm.
 * `peer` is a team-room ask or delegation, and `unknown` is anything the gate cannot attribute - an unreadable
 * entry, a harness note, a scheduled job, an auto-resume. `unknown` vetoes for the same reason the others do:
 * nobody has been shown to want this prefix kept.
 */
export type Catalyst = "chat" | "terminal" | "peer" | "unknown";

/** What the gate read the catalyst from, in words. Never the message itself: the log must not carry prompt text. */
export interface CatalystRead {
  catalyst: Catalyst;
  basis: string;
  /** Timestamp of the entry it was read from, when one was found. */
  atMs?: number;
}

const HUMAN_CATALYSTS: ReadonlySet<Catalyst> = new Set<Catalyst>(["chat", "terminal"]);

export function isHumanCatalyst(catalyst: Catalyst | undefined): boolean {
  return catalyst !== undefined && HUMAN_CATALYSTS.has(catalyst);
}

/**
 * Classify the text of a turn by its leading markers, from what the agent actually receives.
 *
 * Pure, synchronous, no fs and no network, and it never returns the text it read. pi-bot's bridge tags
 * Chat-originated user messages with a leading `[pi-chat:<digest>]`; the team-room extension delivers peer
 * follow-ups as `[Team inbox ...]` and replies/delegations with an `[owns: <agent>;` line; a person typing at a
 * terminal carries neither. Machine notes that do reach a user-role message (`[background job complete]`, the
 * `(auto-resume)` prompt) are named rather than allowed, because a note arriving on a human's turn is still not a
 * human coming back.
 */
export function classifyCatalystText(text: string | undefined): { catalyst: Catalyst; basis: string } {
  const body = typeof text === "string" ? text : "";
  if (!body.trim()) return { catalyst: "unknown", basis: "no readable text on the entry" };
  const stripped = body.replace(/^\s+/, "");
  const firstLine = stripped.split("\n", 1)[0] ?? stripped;
  if (firstLine.includes("[pi-chat:")) return { catalyst: "chat", basis: "marker [pi-chat:" };
  if (/^\[Team (inbox|message)/.test(stripped)) return { catalyst: "peer", basis: "marker [Team inbox" };
  if (firstLine.includes("[owns:")) return { catalyst: "peer", basis: "peer message header [owns:" };
  // A peer relay that arrives as an ordinary user message. rooter's bridge and the fleet's own relays open with
  // `INCOMING MESSAGE FROM AGENT <name>` and a `From: <name> [<session>] (owns: <lane>)` header, and carry none of
  // the markers above. Measured on 2026-11-29: both fell through to `terminal`, which is the human answer, while Ed
  // had touched no agent for eight hours. A relay is a peer speaking, not a person arriving.
  // The header block, not just the first line: rooter's bridge puts a queue notice ("⚠️ queued behind 13 earlier
  // message(s)") above the relay it is delivering, so the relay's own header can sit three lines down.
  const head = stripped.split("\n", 8).join("\n");
  if (head.toUpperCase().includes("INCOMING MESSAGE FROM AGENT")) {
    return { catalyst: "peer", basis: "relay header INCOMING MESSAGE FROM AGENT" };
  }
  if (/^From: \S+ \[[0-9a-f-]{6,}/im.test(head) || head.includes("(owns:")) {
    return { catalyst: "peer", basis: "relay header (owns:" };
  }
  // Pi's own nudge when a follow-up is waiting. It arrives as a user message and is not a person.
  if (/^\(queued message\b/i.test(stripped)) return { catalyst: "unknown", basis: "Pi's queued-message nudge" };
  if (/^\((auto-resume|scheduled|dream)\b/i.test(stripped)) return { catalyst: "unknown", basis: "harness nudge" };
  if (/^\[background job (complete|failed|cancelled)\]/i.test(stripped)) return { catalyst: "unknown", basis: "background job note" };
  return { catalyst: "terminal", basis: "no peer or chat marker on a user-role turn" };
}

/** `custom_message` types that open a request from a peer rather than from a person. */
const PEER_CUSTOM_TYPES: readonly string[] = ["pi-team-room-wake", "pi-team-room-pulse"];

function entryText(entry: RhythmEntry): string | undefined {
  const raw = (entry.content ?? entry.message?.content) as unknown;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const parts = raw
      .map((block) => (block && typeof block === "object" && (block as { type?: unknown }).type === "text" ? (block as { text?: unknown }).text : undefined))
      .filter((part): part is string => typeof part === "string");
    if (parts.length) return parts.join("\n");
  }
  return undefined;
}

function stampMs(entry: RhythmEntry): number | undefined {
  if (typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp)) return entry.timestamp;
  const parsed = Date.parse(String(entry.timestamp ?? ""));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * How strongly a catalyst claims the prefix, used only to break an exact timestamp tie. See `latestRequestCatalyst`.
 * Ordering is by specificity of evidence, not by what we would like to be true: a `[pi-chat:` marker or a bare
 * user-role turn are both affirmative signs of a person, and neither may be downgraded because a machine arrival
 * happened to be stamped in the same millisecond.
 */
const CATALYST_CLAIM: Record<Catalyst, number> = { unknown: 0, peer: 1, terminal: 2, chat: 3 };

/**
 * The catalyst of the newest entry that opened a request on this session.
 *
 * Both shapes have to be consulted, and that is the whole point of the function: a person's turn persists as a
 * user-role message, while a peer wake, a scheduled job, a dream and an auto-resume persist as `custom_message`
 * (measured 45 of those against 1 user-role message in this session's last 24 h of activity). Whichever of the two
 * is newest is the turn the prefix now ends at, and is therefore the thing a refresh would be keeping alive.
 *
 * Arrivals routinely share a millisecond, because the harness appends an injected message and the team-room pulse
 * that came with it in one write (measured on this session: `auto-resume-prompt` at 07:18:04.878Z and
 * `pi-team-room-pulse` at 07:18:04.878Z). So the newest timestamp is not always a single entry, and taking "last one
 * wins by branch order" makes the label a coin toss: it decided `peer` on 73 of my requests and `unknown` on 41
 * over one rooter window, in one continuous prefix chain, for the same reason. Ties therefore resolve to the
 * strongest claim, which is stable under reordering and never weaker than the truth.
 *
 * Never throws and never reads the filesystem: Pi hands the branch to extensions in memory, and a decision must not
 * be lost because an entry was shaped unexpectedly. An empty or unreadable branch answers `unknown`.
 */
export function latestRequestCatalyst(entries: RhythmEntry[]): CatalystRead {
  let best: { atMs: number; read: CatalystRead } | undefined;
  const consider = (atMs: number | undefined, read: CatalystRead) => {
    if (atMs === undefined) return;
    if (!best || atMs > best.atMs) {
      best = { atMs, read: { ...read, atMs } };
      return;
    }
    if (atMs !== best.atMs) return;
    // Exact tie: keep the stronger claim, and say in the basis that we did, so a reader can tell a tie-break from a
    // single opener.
    if (CATALYST_CLAIM[read.catalyst] <= CATALYST_CLAIM[best.read.catalyst]) return;
    best = { atMs, read: { ...read, atMs, basis: `${read.basis} (tied with ${best.read.catalyst})` } };
  };
  for (const entry of entries ?? []) {
    if (entry?.type === "custom_message") {
      const customType = typeof entry.customType === "string" ? entry.customType : "";
      const basis = `customType ${customType || "<unnamed>"}`;
      const catalyst: Catalyst = PEER_CUSTOM_TYPES.includes(customType)
        ? "peer"
        : customType === "pi-chat"
          ? "chat"
          : "unknown";
      consider(stampMs(entry), { catalyst, basis });
      continue;
    }
    if (entry?.type === "message" && entry.message?.role === "user") {
      consider(stampMs(entry), classifyCatalystText(entryText(entry)));
    }
  }
  return best ? best.read : { catalyst: "unknown", basis: "no user or custom_message entry on the branch" };
}

/**
 * The post-compaction state the gate was handed: the session had a literal human interaction inside the window
 * and the bounded refresh this warm is allowed is not exhausted. When it is true, the two bars that do not fit the
 * post-compaction case are relaxed: a warm that protects a cold prefix for a person who was here recently is the
 * point of the extension, not a reason to stop one, and the newest entry on a quiet post-compaction branch is the
 * compaction entry rather than the human's turn. Every other rule still applies.
 */
export interface PostCompactionGate {
  humanRecent: boolean;
  refreshCount: number;
}

export interface ArmDecision {
  action: "warm" | "stop";
  reason: string;
  /** Everything the decision was made from, so the log can be re-judged later. */
  detail: {
    mode: WarmConfig["mode"];
    compacting?: boolean;
    /** What opened the newest request. Only a human-shaped one may arm. See `latestRequestCatalyst`. */
    catalyst?: Catalyst;
    /** What the catalyst was read from, in words - never the message text. */
    catalystBasis?: string;
    /**
     * The other rules all cleared and the catalyst vetoed the warm. This is the number observe mode exists to
     * produce: how often Ed's rule would have mattered, without spending a GPU second to find out.
     */
    catalystVetoed?: boolean;
    /** True when a request of this session was still generating at decision time. Warms belong to the quiet window. */
    agentActive?: boolean;
    /** Whether the recompute figures were published by the runner or subtracted here: `rooter`, `derived` or `mixed`. */
    evidenceAccounting?: "rooter" | "derived" | "mixed";
    medianComputedTokens?: number;
    lastComputedTokens?: number;
    lastCacheHitRate?: number;
    coldSecondsAvoided?: number;
    /** Whether that figure was measured on this session's calls or priced from the fallback table. */
    coldSource?: "observed" | "rate table";
    evidenceCalls: number;
    humanArrivalsPerHour?: number;
    medianGapMs?: number;
    sinceLastMs?: number;
    /** In observe mode, what the gate would have said. `action` is what actually happened. */
    gateVerdict?: "warm" | "stop";
    /** True when this decision is a post-compaction warm (bounded, human-gated). */
    postCompaction?: boolean;
  };
}

/** Rooter's binding key for a Pi session id. */
export function rooterKey(sessionId: string): string {
  return `h:${sessionId.trim().slice(0, ROOTER_KEY_PREFIX)}`;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Rooter's event rows, filtered to this session and to the calls that can carry evidence.
 *
 * Non-generation rows (`kind` other than "gen") and rows with no token accounting are dropped: rooter
 * also logs health probes and proxied calls that never touched a prompt, and a median over those reads
 * as a session that never recomputes anything.
 *
 * Measured 2026-11-29 on `.pi/telemetry/events.jsonl` (726 rows): the accounting fields are not uniform across
 * backends. Of 217 sushi rows, 208 carry `prompt_tokens_computed`, `prefill_ms` and `cache_hit_rate`; of 509
 * strata rows, none carry any of those three, but 507 carry `cached_tokens`. Dropping the strata shape made a
 * session that made 509 calls read as a session that made none, so the recompute is derived there instead.
 * A strata session therefore has no measured prefill time and is priced from the rate table, which is stated
 * in the decision row rather than hidden behind a number that looks measured.
 */
export function parseCallEvents(body: unknown, key: string, nowMs: number, cfg: WarmConfig): CallEvidence[] {
  const rows = Array.isArray(body)
    ? body
    : Array.isArray((body as { events?: unknown })?.events)
      ? ((body as { events: unknown[] }).events)
      : [];
  const out: CallEvidence[] = [];
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    if (row.key !== key) continue;
    if (typeof row.kind === "string" && row.kind !== "gen") continue;
    const promptTokens = numberOrUndefined(row.prompt_tokens);
    if (promptTokens === undefined) continue;
    const cachedTokens = numberOrUndefined(row.cached_tokens);
    let computedTokens = numberOrUndefined(row.prompt_tokens_computed);
    let computedSource: CallEvidence["computedSource"] = "rooter";
    if (computedTokens === undefined && cachedTokens !== undefined) {
      computedTokens = Math.max(0, promptTokens - cachedTokens);
      computedSource = "derived";
    }
    if (computedTokens === undefined) continue;
    const stamp: unknown = typeof row.ts === "string" ? Date.parse(row.ts) : row.ts;
    const atMs = typeof stamp === "number" && Number.isFinite(stamp) ? stamp : undefined;
    if (atMs === undefined) continue;
    if (nowMs - atMs > cfg.evidenceWindowMs) continue;
    out.push({
      atMs,
      backend: typeof row.backend === "string" ? row.backend : undefined,
      model: typeof row.model === "string" ? row.model : undefined,
      promptTokens,
      computedTokens,
      computedSource,
      cacheHitRate:
        numberOrUndefined(row.cache_hit_rate) ??
        (cachedTokens !== undefined && promptTokens > 0 ? cachedTokens / promptTokens : undefined),
      prefillMs: numberOrUndefined(row.prefill_ms),
      aborted: row.aborted === true || numberOrUndefined(row.status) === 499,
    });
  }
  out.sort((a, b) => a.atMs - b.atMs);
  return out;
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Turn arrivals, taken from the user-role messages on the branch.
 *
 * Machine catalysts are already excluded here, which is not what an earlier version of this comment claimed: a
 * team-room wake, a scheduled job, a dream and an auto-resume persist as `custom_message` entries and are not
 * counted as arrivals, while a Chat message and a person typing persist as user-role messages. Measured on this
 * session's own transcript over its last 24 h of activity: 45 `custom_message` injections (22 pulse, 17 wake, 5
 * auto-resume, 3 schedule-run) against 1 user-role arrival. So this rhythm is close to a count of human turns,
 * and it is *not* a count of how often the session is woken - which is why the catalyst of the newest request is
 * a separate question, answered by `latestRequestCatalyst`, and why a session that is busy with peer traffic reads
 * as quiet here. That is the right direction for a warm: the prefix a refresh protects is the one the last request
 * was built on, and if the last request was a peer's one-off question there is nobody coming back to read it.
 */
export function sessionRhythm(entries: RhythmEntry[], nowMs: number, windowMs: number): SessionRhythm {
  const stamps: number[] = [];
  let machineArrivals = 0;
  for (const entry of entries) {
    if (entry?.type !== "message" || entry.message?.role !== "user") continue;
    const at = stampMs(entry);
    if (at === undefined || nowMs - at > windowMs) continue;
    // An arrival is a person arriving. A peer relay, a `(queued message…)` nudge or a background-job note ends a
    // turn and opens another one, so counting those as arrivals lets a session that has not seen a person for hours
    // satisfy the cadence precondition with its own agent traffic.
    if (humanArrivalOf(entry)) stamps.push(at);
    else machineArrivals += 1;
  }
  stamps.sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < stamps.length; i++) gaps.push(stamps[i] - stamps[i - 1]);
  const last = stamps.length > 0 ? stamps[stamps.length - 1] : undefined;
  const hours = Math.max(1 / 60, windowMs / 3_600_000);
  return {
    windowMs,
    arrivals: stamps.length + machineArrivals,
    humanArrivals: stamps.length,
    machineArrivals,
    humanArrivalsPerHour: stamps.length / hours,
    medianGapMs: median(gaps),
    lastArrivalMs: last,
    sinceLastMs: last === undefined ? undefined : Math.max(0, nowMs - last),
  };
}

/**
 * The person-shaped part of an entry, or nothing.
 *
 * The role is the claim and the markers subtract from it: Pi injects its own notes as `custom_message`, and the
 * relays that arrive as user messages carry a header (`[Team inbox`, `INCOMING MESSAGE FROM AGENT`, `From: … (owns:`).
 * A user-role entry with no text to mark - a slash command, an image - keeps the claim its role makes.
 */
function humanArrivalOf(entry: RhythmEntry | undefined | null): { catalyst: Catalyst; basis: string } | undefined {
  if (!entry) return undefined;
  if (entry.type === "custom_message") {
    const customType = typeof entry.customType === "string" ? entry.customType : "";
    return customType === "pi-chat" ? { catalyst: "chat", basis: "customType pi-chat" } : undefined;
  }
  if (entry.type !== "message" || entry.message?.role !== "user") return undefined;
  const text = entryText(entry);
  if (!text || !text.trim()) return { catalyst: "terminal", basis: "user-role entry with no text to mark" };
  const read = classifyCatalystText(text);
  return isHumanCatalyst(read.catalyst) ? { catalyst: read.catalyst, basis: read.basis } : undefined;
}

export interface HumanActivity {
  /**
   * When the newest person-shaped entry is, when the branch carries a clock for it. Entries written before Pi
   * stamped them, and fixtures, do not: then this is undefined, which means "no clock to judge by", and a gate must
   * not refuse work it cannot measure.
   */
  atMs?: number;
  catalyst: Catalyst;
  basis: string;
  /** What opened the newest entry of any kind on the branch, so a refusal can name what was there instead. */
  newest: CatalystRead;
}

/**
 * When a person last opened a turn on this branch, and what has been opening turns since.
 *
 * `latestRequestCatalyst` answers what opened the newest request; this answers when a human last did, which is the
 * question an idle gate asks. A session driven only by peers, schedules, dreams and harness notes has no human
 * activity at all, however many turns it has run - which is the eight-hour case measured 2026-11-29.
 */
export function latestHumanActivity(entries: RhythmEntry[]): HumanActivity | undefined {
  let newest: { atMs?: number; catalyst: Catalyst; basis: string } | undefined;
  let newestAnyAt = -1;
  let newestAny: CatalystRead | undefined;
  for (const entry of entries ?? []) {
    const human = humanArrivalOf(entry);
    const atMs = stampMs(entry);
    if (atMs !== undefined && atMs > newestAnyAt) {
      newestAnyAt = atMs;
      newestAny = latestRequestCatalyst([entry]);
    }
    if (!human) continue;
    // A stamped claim beats an undated one: an undated entry says only that a person was here, not when.
    if (!newest || (newest.atMs === undefined && atMs !== undefined) || (atMs !== undefined && newest.atMs !== undefined && atMs > newest.atMs)) {
      newest = { atMs, ...human };
    }
  }
  if (!newest) return undefined;
  return { ...newest, newest: newestAny ?? { catalyst: newest.catalyst, basis: newest.basis, atMs: newest.atMs } };
}

/**
 * Whether to let Pi send the refresh it has scheduled.
 *
 * `evidence` must be in chronological order (`parseCallEvents` guarantees it) and is the session's own
 * recent generations, not the fleet's.
 */
function gateDecision(
  evidence: CallEvidence[],
  rhythm: SessionRhythm,
  cfg: WarmConfig,
  piAction: "warm" | "stop",
  session: { compacting: boolean; catalyst?: CatalystRead; active?: boolean; postCompaction?: PostCompactionGate },
): ArmDecision {
  const recent = evidence.slice(-cfg.evidenceCalls);
  // The post-compaction warm is the same warm with two bars that do not fit it relaxed. It is deliberately not a
  // bypass: the compacting, active, evidence, recompute-floor, human-arrivals-floor and cold-seconds bars all
  // still apply, and the bounded refresh ceiling is enforced by the caller before this gate is reached.
  const postCompaction = session.postCompaction?.humanRecent === true && session.postCompaction.refreshCount < POST_COMPACTION_MAX_REFRESHES;
  const detail: ArmDecision["detail"] = {
    mode: cfg.mode,
    compacting: session.compacting,
    catalyst: session.catalyst?.catalyst ?? "unknown",
    catalystBasis: session.catalyst?.basis ?? "not supplied to the gate",
    agentActive: session.active === true,
    evidenceCalls: recent.length,
    humanArrivalsPerHour: Math.round(rhythm.humanArrivalsPerHour * 100) / 100,
    medianGapMs: rhythm.medianGapMs === undefined ? undefined : Math.round(rhythm.medianGapMs / 100) * 100,
    sinceLastMs: rhythm.sinceLastMs === undefined ? undefined : Math.round(rhythm.sinceLastMs / 100) * 100,
  };
  const stop = (reason: string): ArmDecision => ({ action: "stop", reason, detail });
  // Pi's own economics are kept visible even when they are not what we act on, because the difference between
  // "Pi said stop" and "we said stop for a measured reason" is the whole point of the log.
  const base = `pi said ${piAction}`;

  // A refresh mid-summarisation replays the pre-compaction prompt against a box the summarisation is already
  // queued on, and Pi's `cacheReplayable` guard does not catch it because the replay request is still identical
  // to the last one it sent. idle-compaction vetoes the same thing; it is stated here as well so the veto does
  // not depend on which of the two extensions Pi happened to load first.
  if (session.compacting) {
    return stop(`${base}; a summarisation is in flight, so a refresh would replay the pre-compaction prompt onto a busy box`);
  }

  // A warm sent while a turn is live is a second request queued on the box that is already generating this one.
  // It buys nothing (the turn's own call rewrites the prefix it would have protected) and it is precisely the
  // slot contention rooter has said it cannot price. Note what this implies for configuration: Pi's default mode is
  // already `idle` (`settings-defaults.js:60` on 1.6.0, `:64` on 1.7.0) and `shouldAsk` refuses asks once a run's
  // phase is idle, so mid-turn refreshes are the opt-in `"streaming"` mode. This rule is what stops an opted-in
  // streaming fleet from spending on them at all - it is not a prerequisite for warming, warming is reachable in the
  // default mode once a session is quiet long enough (see README: the ask clock restarts at every request).
  if (session.active) {
    return stop(`${base}; the agent is mid-turn, so a refresh would queue onto the box already generating this one`);
  }

  // Checked before the recompute evidence, because it is the sharper of the two questions. A warm protects the
  // entry until the next call arrives; a session that has already been silent for longer than the interval a
  // warm runs on has nothing left to protect. A post-compaction warm is the one exception: the session is quiet
  // *because* it just compacted, and the whole point is that a person may return to it inside the window.
  if (!postCompaction && rhythm.sinceLastMs !== undefined && rhythm.sinceLastMs > cfg.maxIdleMs) {
    return stop(
      `${base}; nothing has arrived for ${Math.round(rhythm.sinceLastMs / 60000)}m, longer than the ${Math.round(cfg.maxIdleMs / 60000)}m a refresh would have to cover`,
    );
  }
  if (recent.length === 0) {
    return stop(`${base}; no rooter call rows for this session in the last ${Math.round(cfg.evidenceWindowMs / 60000)}m`);
  }

  const last = recent[recent.length - 1] as CallEvidence;
  const medians = median(recent.map((row) => row.computedTokens)) as number;
  const sources = new Set(recent.map((row) => row.computedSource ?? "rooter"));
  detail.evidenceAccounting = sources.size > 1 ? "mixed" : (sources.values().next().value as "rooter" | "derived");
  detail.medianComputedTokens = Math.round(medians);
  detail.lastComputedTokens = last.computedTokens;
  detail.lastCacheHitRate = last.cacheHitRate;

  // The observed cost beats the rate table: rooter times the prefill of every call it proxies, so a session that
  // has already paid for a cold recompute in this window has stated its own price.
  const observed = median(
    recent.filter((row) => row.computedTokens >= COLD_OBSERVED_MIN_TOKENS && row.prefillMs !== undefined).map((row) => row.prefillMs as number),
  );
  let coldSec: number | undefined;
  if (observed !== undefined) {
    coldSec = Math.round(observed / 1000);
    detail.coldSource = "observed";
  } else {
    coldSec = coldSeconds(medians, last.backend);
    if (coldSec !== undefined) detail.coldSource = "rate table";
  }
  if (coldSec !== undefined) detail.coldSecondsAvoided = coldSec;

  // The two figures mean different things and must not read alike: an observed cost is time this session already
  // paid, a priced cost is what its cold calls would cost on that box.
  const costNote =
    coldSec === undefined
      ? ""
      : detail.coldSource === "observed"
        ? ` (${coldSec}s of ${last.backend ?? "box"} prefill this session already paid in this window)`
        : ` (${coldSec}s at ${last.backend ?? "box"}'s measured ${COLD_PREFILL_TOK_S[last.backend ?? ""] ?? "?"} tok/s)`;

  const hitText = last.cacheHitRate === undefined ? "no hit rate" : `${Math.floor(last.cacheHitRate * 100)}% cache read`;
  if (last.cacheHitRate !== undefined && last.cacheHitRate >= cfg.vetoCacheHitRate) {
    return stop(`${base}; the last call was ${hitText} on ${last.promptTokens} prompt tokens, so the prefix is resident and a refresh saves nothing`);
  }
  if (medians < cfg.minRecomputeTokens) {
    return stop(`${base}; median recompute ${Math.round(medians)} tokens over ${recent.length} calls is under the ${cfg.minRecomputeTokens} floor${costNote}`);
  }
  if (rhythm.humanArrivalsPerHour < cfg.minArrivalsPerHour) {
    return stop(
      `${base}; ${rhythm.humanArrivalsPerHour.toFixed(2)} human arrivals/h is under the ${cfg.minArrivalsPerHour}/h bar (a machine woken this session does not raise this number; nobody has sent a turn in the window)`,
    );
  }
  // Last, because it is the summary of everything above: a refresh replays the session's whole prompt, and a
  // saving this small does not pay for it. An unknown price does not trip the bar, since absence of a rate is not
  // evidence of a cheap warm - it is evidence of an unpriced box.
  if (coldSec !== undefined && coldSec < cfg.minSavedSeconds) {
    return stop(`${base}; a refresh avoids only${costNote}, under the ${cfg.minSavedSeconds}s a replay of ${last.promptTokens} prompt tokens is worth`);
  }

  const cold = coldSec === undefined ? "" : ` a refresh avoids${costNote}`;
  // The last gate, and a precondition on the *override* only: everything above can arm a warm on evidence, and
  // this is the one question evidence cannot answer - whether a person is the reason the prefix exists. It runs
  // after the evidence rules so that a vetoed decision still records what the evidence said, and so observe mode
  // can count how often this rule alone would have stopped a spend.
  if (!postCompaction && !isHumanCatalyst(detail.catalyst)) {
    detail.catalystVetoed = true;
    const avoid = coldSec === undefined ? "" : ` (the other rules cleared, and a refresh would have avoided${costNote})`;
    return stop(
      `${base}; the turn that opened this run was a ${detail.catalyst} catalyst (${detail.catalystBasis ?? "unnamed"}), not a human coming back, so the prefix it was built on is left to expire${avoid}`,
    );
  }
  return {
    action: "warm",
    reason: `${base}; median recompute ${Math.round(medians)} tokens over ${recent.length} calls, ${rhythm.humanArrivalsPerHour.toFixed(2)} human arrivals/h, catalyst ${detail.catalyst}${cold}${postCompaction ? ", post-compaction warm" : ""}`,
    detail: { ...detail, postCompaction: postCompaction || undefined },
  };
}

/**
 * What to tell Pi. In "arm" mode the gate's answer is the answer. In "observe" mode the gate still runs and its
 * verdict is recorded, but the action is stop: a `stop` sends no request, so measuring what the gate would have
 * armed costs the fleet nothing, and that is the order the fleet should do these things in.
 */
export function armDecision(
  evidence: CallEvidence[],
  rhythm: SessionRhythm,
  cfg: WarmConfig,
  piAction: "warm" | "stop",
  session: { compacting: boolean; catalyst?: CatalystRead; active?: boolean; postCompaction?: PostCompactionGate } = { compacting: false },
): ArmDecision {
  const gate = gateDecision(evidence, rhythm, cfg, piAction, session);
  if (cfg.mode === "arm") return gate;
  return {
    action: "stop",
    reason: `observe mode sends nothing; the gate would have said ${gate.action}: ${gate.reason}`,
    detail: { ...gate.detail, gateVerdict: gate.action },
  };
}
