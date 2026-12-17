/**
 * Idle compaction
 *
 * Pi compacts when the context crosses `contextWindow - reserveTokens`, and that is the only moment it
 * has. With the shipped defaults (reserveTokens 16384, keepRecentTokens 20000) on a 131072-token model
 * that is 114688 tokens, or 87.5% of the window, which is exactly what this repository's own session
 * shows: 56 compactions with a median `tokensBefore` of 115150. It is also why the experience is what it
 * is: 51 of those 56 were preceded by less than five minutes of dense activity, i.e. they fired in the
 * middle of a run, while somebody was waiting for the next answer. Each one blocked for a median of
 * 286 s, p90 804 s, worst 1078 s.
 *
 * What they buy is large - median 82998 tokens freed, context landing at about 32600 - so the mechanism is
 * not the problem. Timing is. The same session runs 513.6 h of wall time and 92.6% of it sits in gaps
 * longer than five minutes (445 h in gaps longer than half an hour). The idle time to do this work in is
 * already there, in enormous supply, and is currently unused.
 *
 * The measurement that shapes the rest of this file: compaction time is not a function of payload. Across
 * those 56 compactions, wall time regressed against the summarised span, the summary size and the token
 * counts with r² ≤ 0.09. Measured directly against the local backends instead, one clean summarisation call
 * over 31k input tokens is 52 s on strata and 77 s on sushi, and an output sweep (600 / 1500 / 3000 / 4500
 * tokens) took 27 / 48 / 70 / 69 s. One attempt is about a minute; a median of ~five minutes is what a retry
 * ladder on a contended shared GPU looks like. So the idle path asks for **one** attempt, and a deadline
 * aborts it if it runs long. The token bill was never the issue: summarisation was 3.12M of 353.7M tokens
 * in that session, 0.9%.
 *
 * ## What it does
 *
 * 1. **Schedule.** After a run settles - and at session start, for a session resumed already near the
 *    ceiling - arm a timer. Any activity cancels it. When it fires and the session is still idle, ask Pi to
 *    compact, with `pi-ed:compaction-single-attempt` in the instructions so
 *    `extensions/compaction-summary-guard.ts` writes one summary instead of burning two more calls, and with
 *    a deadline that aborts the compaction rather than holding a returning user.
 * 2. **Pin what matters.** The instructions name what must survive, and this session's plan is read out of
 *    `.pi/plan/<session-id>.json` and quoted verbatim, so the plan is not reconstructed from a summary of a
 *    summary.
 * 3. **Measure stale tool output** (`agent_before_settle`). Tool results are 3.40M of the 5.00M characters of
 *    transcript in that session - 68% of it - and they are the part a later turn almost never needs. Default
 *    mode only counts them, because dropping stale tool output is the one context reduction that needs no
 *    model call at all and keeps the reasoning verbatim (it is what Anthropic's context editing automates,
 *    and the 100-turn eval behind it measured an 84% token cut with task performance *up* 39%). Set
 *    `prune: "on"` to replace stale text-only tool results with a one-line stub through a `context_edit`
 *    replacement - a replacement, never an omission, so the tool call keeps a result and the pairing survives.
 *
 * ## Knobs
 *
 * `.pi/idle-compaction.json`, with `IDLE_COMPACTION_*` environment overrides. `/idle-compact
 * status|on|off|dry-run|run [--force]|prune <off|report|on>`, and `--idle-compaction-off` for one session.
 * Off unless opted in: `"enabled": true` in the file, or `IDLE_COMPACTION_ON=1` (the file can still say false).
 *
 * | key | default | why that number |
 * | --- | --- | --- |
 * | `quietMs` | 120000 | 96% of the gaps inside a working exchange here are under 60 s (11217 gaps under 10 s and 2945 between 10 and 60 s, out of 14802). Two silent minutes means the burst ended. |
 * | `urgentPercent` / `urgentQuietMs` | 80 / 20000 | Above 80% the next prompt pays this cost anyway (the threshold is 87.5%). Starting 20 s after the run settled is never worse than starting when the user types. |
 * | `softPercent` | 65 | Raised from 25 on 2026-11-27 with Ed's approval, to sit *below Pi's own 87.5% auto-compaction* |
 *   and claim the band before it: 65% of 131072 is 85197 tokens, against Pi's threshold at 114688, so the idle path |
 *   now arms a session with 29491 tokens (22.5 points) of headroom before Pi summarises inside a live turn. The bar |
 *   is a placement decision, not a worth-it decision, and **it is currently inert as a gate**: what decides whether |
 *   a session may compact is `keptFloorTokens` + `minFreeTokens`, and the margin bar rescues the percent bar (see |
 *   `clearsMargin` below), so at this window any session at or above 24000 + 30000 = **54000 tokens** arms whatever |
 *   its percent says, and any session below 54000 tokens is refused whatever the bar says (54000 is 41.2% of 131072, |
 *   below any bar above 41.2%). Changing 25 to 65 therefore changes the *wording* of refusals and nothing else. That |
 *   is stated here rather than buried because the raised number was approved as a fix for cliffs, and it is not one: |
 *   eligibility already began at 54000 tokens, so the idle path was reaching the 65-87.5% band; what stopped it was |
 *   attempts aborting (see `deadlineMs` and the box pre-flight) and busy sessions never leaving a `quietMs` gap. |
 *   `hack/cliff-counter.mjs` is the test that proves either reading: it counts Pi-threshold completions inside the |
 *   65-87.5% band (a cliff: the session ran out of room on Pi's schedule) against idle completions in the same band, |
 *   before and after the roll, and predicts a zero delta from this knob alone. **And it is advisory**: percent is
 *   computed from whatever `contextWindow` Pi carries for the alias, which is not necessarily the window the model
 *   ran - pi-team-room answered a genuine 186420-token prompt (185898 of it `cacheRead`) under a 131072 constant,
 *   which is 142.23% of too small a number. So percent may arm a session too eagerly, which is only waste, but it
 *   may not refuse one the token bars already cleared. Refusing on a denominator that is wrong is how a legitimate
 *   candidate is skipped and never learns it was skipped. |
 * | `minFreeTokens` / `keptFloorTokens` | 30000 / 24000 | `minFreeTokens` is what a completed summarisation has to free |
 *   before it is worth issuing, and it is a measured number, not a preference: a completion re-sends the prefix | uncached and re-reads the kept tail, so one completion costs about 28000-35000 cache-write tokens (pi-bot's | 2026-11-27 measurement: 20513 freed against 34286 re-sent) and an aborted one costs 15-33k for nothing. Measured | across 15 sessions that cleared the old 20000 minimum, only 8 would have paid for themselves; camry freed 3388 | against a 31843 re-send. `keptFloorTokens` is Pi's 20000 keep-recent plus the measured 2565-token median summary. | **At this fleet's window the two together are the binding eligibility bar: 24000 + 30000 = 54000 tokens, reached | through `clearsMargin`, which arms a session whatever `softPercent` says.** What a finished compaction *lands* on is | 24734-40770 tokens across the six idle-path completions measured on 2026-11-26 and 2026-11-27 (inputs | 44285-103142): the landing band is an outcome of `keepRecentTokens`, not of input size. It was written as | 25667-31480 until a fleet drain produced a landing at 40770 that freed only 9474 and one at 24734 that freed | 49305, which is the point: a completion can land high and free little, or land low and free a lot, so yield and | landing are two separate measurements. |
 * | `deadlineMs` | 240000 | Sized to the tail, and the tail is not the biggest payload: 109797 tokens took 73.6 s on
 *   2026-11-26 while 55396 took 151.9 s an hour later - duration tracks backend contention, not token count. Pi's own
 *   trigger point runs median 71 s and p90 226 s, 14 of this fleet's attempts died at the old 120 s ceiling, and the
 *   one that died at 240 s ran alongside an ungated neighbour's summarisation. So 240 s is the ceiling for a **spaced**
 *   fleet: after a fleet-wide roll, a `kind:"deadline"` at 240000 is evidence something else is wrong. The residual
 *   case is named rather than hidden: this ceiling bounds the attempts *this extension* starts, and Pi's own path has
 *   no ceiling at all - see the Pi-path bullet under Hazards. |
 * | `cooldownMs` | 600000 | Stop an idle session from summarising itself over and over. **It is per-session, in-memory
 *   state: `lastCompactionAt` lives in this runtime, so a reload, a `/new`, or a pod restart erases it completely.
 *   slopyphus measured it on 2026-11-26: a pre-reload session skipped with `cooldown: 311s left` at 22:03:35Z and the
 *   post-reload session compacted 184 s inside that same cooldown. That is intended and it matters for a roll - after
 *   16 pods reload, no pod has any cooldown memory, so the only fleet ordering left is `spreadMs` and the lease. This
 *   knob is a self-churn brake, never a fleet limiter. **A session at or over its declared window bypasses it**, and
 *   the log says `overWindow` so nobody reads it as a missed check: pi-bot compacted to 31480 at 21:49Z on
 *   2026-11-26 and was back to 135735 tokens (103.55%) 17 minutes later, and the refusal left Ed with a provider 400
 *   - "This endpoint's maximum context length is 131072 tokens. However, you requested about 135838 tokens." A
 *   cooldown is a brake on self-churn, not a reason to leave a session out of room. |
 * | `spreadMs` | 90000 | The gap between fleet compactions, measured from the moment the previous attempt **let go** |
 *   rather than from the start. A solo run of this feature costs 59-107 s (the same logs that measured the burst), so
 *   a 90 s gap keeps the local backends serving one summarisation at a time without making a session wait for the
 *   fleet. Measured from the hand-back on purpose: a 107 s attempt plus a 90 s gap is 197 s between heavy calls,
 *   whereas a gap measured from the start is fully consumed by the attempt itself and the fleet goes back-to-back.
 *   The cost is stated rather than hidden, and `spacing.json` records it: a summarisation that dies at its 240 s
 *   deadline paces the fleet just as hard as one that finished. |
 * | `gateMaxWaitMs` | 5400000 | Queueing has to end. Ninety minutes is a skip with a reason, not a session that never |
 *   compacts. The number is the drain, not a mood. A fleet restarted in one breath arms every gated session inside
 *   one second, and the drain is `spreadMs + duration` per session: at the durations this fleet measured on
 *   2026-11-26 (52.7 s, 73.6 s, 75.3 s, 107.2 s, 151.9 s) that is 140-240 s each, so 13 sessions drain in 30-50
 *   minutes and 16 in 37-64. Two independent estimates agree, and both blow past the old 1800000 - a 30-minute cap
 *   made the last third of a restarted fleet give up on a backlog that was about to clear, which is what slopyphus
 *   predicted from the shared files before this number moved. |
 * | `boxCheckMs` | 1500 | Ask `GET /rooter/backends` before issuing, and stop asking after this long. The read | is 803 bytes and 1-3 ms on the LAN (rooter, 2026-11-27), so the timeout is not the cost of the question; it is the
 *   bound on a proxy that has stopped answering. `0` switches the pre-flight off and every attempt ships blind, which
 *   is worth having because of what rooter measured: three cold prompts on one box held per-call prefill at ~2,475
 *   tok/s while ttft went 18.9 -> 52.7 -> 161.5 s and `wait_ms` stayed 0.000 throughout, so a queued summarisation
 *   burns its whole ceiling waiting for a slot nobody publishes. |
 * | `boxRetryMs` | 15000 | How long to sit before looking again when every healthy box is at its slots. Fifteen | seconds is a quarter of a solo attempt, and a box that is full now is usually one that just started something: strata
 *   prefills at ~2,480 tok/s, so 15 s moves a 37k-token job along. The timer is the same cancellable one the gate
 *   wait uses, so a returning person always beats a queued compaction. |
 * | `boxMaxDefers` | 20 | Give up after this many looks at a saturated fleet - five minutes of boxes that stayed | full - which is a skip with a reason rather than a session parked indefinitely. Reset by any attempt that ran. |
 * | `prune` | `report` | `report` counts the reclaimable stale tool output and touches nothing. `on` writes the edits. |
 * | `pruneKeepRecentResults` | 12 | The newest tool results are the working set; everything older is a candidate. |
 * | `pruneMinChars` | 2000 | Under this, the edit entry costs about what it saves. |
 *
 * ## Hazards, and what this file does about them
 *
 * - **A user returning mid-compaction does not just wait: Pi refuses the prompt.** `prompt()` throws "Cannot submit
 *   a prompt while compaction is in progress. Wait for compaction to finish and retry." (dist/core/agent-session.js),
 *   and no extension event runs before that check, so nothing here can intercept it. The deadline is the only lever:
 *   at `deadlineMs` this extension calls `ctx.abort()`, which reaches `abortCompaction()` and aborts the controller
 *   the summarisation call is running on, and Pi writes no entry for an aborted compaction - the session keeps
 *   everything it had. A queued prompt, by contrast, is simply processed after the compaction finishes.
 * - **The pre-flight is a look, not a reservation.** `busy < concurrency` one hundred milliseconds before a request
 *   does not mean a slot is free when the request arrives, and a peer can fill it in between. The rule is therefore
 *   the pessimistic one - defer only when *every* healthy box is at its declared slots - and it fails open on any
 *   error, because rooter being unreachable is not a reason to stop summarising. What the boxes themselves report
 *   (`live.queued`, `live.phase`, `sushi:num_requests_waiting`) is behind rooter's backend key, which no pi pod holds.
 * - **The contention is the fleet, not the transcript.** Every model in this fleet is served by two backends, and a
 *   deploy stamp restarts every pod inside the same second, so every session's quiet window opens at the same
 *   instant. Nine of them did that on 2026-11-26 (58877 to 186420 tokens each) and every one was aborted at the
 *   deadline having freed nothing, while the sessions that fired outside that burst summarised the same sizes in
 *   59-107 s. Hence the gate: one lease file at the parent of the checkout
 *   (`/workspace/.pi/idle-compaction/lease.json`), a spacing stamp
 *   so the next fleet start is at least `spreadMs` later, a bounded poll while waiting, and a takeover path for a
 *   lease left behind by a pod that died mid-compaction. A person who runs `/idle-compact run` is not queued behind
 *   it, and a person who comes back cancels the wait.
 * - **Pi's own compaction path is the majority of what compacts this fleet, and it cannot be refused.** Counting
 *   every `log.jsonl` on the volume on 2026-11-26: 21 completed summarisations, **12 of them with
 *   `trigger:"pi:threshold"`** at 114803-119360 tokens - the biggest jobs the fleet runs - and nine on the gated
 *   idle path. Pi's path fires at 87.5% of the window, and again on overflow, where `prepareCompaction` returns
 *   ready for *any* session that reached 131072 input tokens no matter how few history entries it holds. Cancelling
 *   is available from `session_before_compact` and is deliberately never used: refusing a session that has already
 *   spent its window trades a fleet delay for a broken prompt, and every measured harm in this fleet came from
 *   starved attempts, never from a summarisation that was refused. So the gate reaches that path as a **hold**
 *   instead: `session_before_compact` takes the lease on Pi's behalf, renews it while the summarisation is in
 *   flight, and `session_compact` or `session_compact_failed` hands it back with an outcome that names which path
 *   ran (`Pi threshold completion`). Idle attempts on other pods queue behind it. On the session being compacted
 *   the idle attempt stands aside outright - "turn ends, Pi schedules a summarisation, `agent_settled` arms a quiet
 *   timer that fires 120 s later" is a race for the same job, and calling `compact()` behind Pi would log a
 *   `compact` line for a summarisation that never appears. A stand-aside outlives nothing: `session_compact`,
 *   `session_compact_failed` and the hold's renewal bound all clear it. What still cannot be prevented is
 *   an attempt already in flight when Pi's path fires - that concurrency is recorded (`Pi compacting while the gate
 *   is held elsewhere`) rather than smoothed over.
 * - **Summaries compound.** Each compaction re-summarises the previous one, which is the real price of
 *   compacting earlier and more often, and why `minFreeTokens` and `cooldownMs` exist instead of compacting
 *   on every lull. The pinned plan, and the fleet's Graphiti memory, are the counterweights: durable state
 *   does not have to live inside the summary.
 *   A session that is *only* idle still gets one compaction per cooldown, not one per timer tick.
 * - **Pruning can drop something a later turn needed.** Protected newest results, a size floor, text-only
 *   content (never an image somebody was looking at), never the same target twice, and the stub says what
 *   was dropped and how to get it back.
 * - **Print and JSON runs have no idle time worth compacting** and would only be slowed down by trying, so
 *   those modes are skipped.
 * - **Pi's idle cache warming** pays a cache write to keep a warm prefix alive, and a compaction is about to
 *   throw that prefix away. While one is in flight this extension answers `cache_warming_decision` with
 *   `stop`. Every model in this fleet declares no cache lifetime, so warming is inert here today; the rule is
 *   insurance for the day a session runs on a cache-aware provider.
 *
 * ## The box pre-flight: do not issue into a fleet that is already working
 *
 * The gate says *this fleet is not running two summarisations at once*. It does not say *a box can take this job*.
 * rooter's measurements on 2026-11-27 put the aborts there rather than on the deadline:
 *
 * - **Placement.** A cold summarisation-shaped prompt prefills at 2,512 / 2,481 / 2,486 tok/s on strata for 46,857 /
 *   83,335 / 114,772 tokens - flat with size - and at 470 / 466 / 463 tok/s on sushi, decoding at 47-63 tok/s against
 *   sushi's 8.5. An 82.7k summarisation is therefore ~214 s on one box (179 s prefill + ~35 s decode) and ~45 s on the
 *   other. `auto` chooses, and a 240 s ceiling is passable on one route and not the other.
 * - **Queueing, which is invisible from this side.** Three cold prompts on one box held per-call prefill at ~2,475
 *   tok/s while ttft went 18.9 -> 52.7 -> 161.5 s, and rooter's own `wait_ms` stayed 0.000 throughout, because the
 *   queue forms after the proxy hands the request off. That is what pi-bot's three aborts at 45,455 / 55,077 / 76,954
 *   tokens were: its sessions were provably idle (no user turn, no own call inside `[at - elapsedMs, at]`) and 45k
 *   costs ~132 s, so the remaining ~108 s was spent waiting for a slot nothing publishes.
 *
 * **The read.** `GET /rooter/backends` - 803 bytes, 1-3 ms on the LAN - returns `busy`, `concurrency`, `healthy`
 * (`ready` is an alias) per box, authenticated with the same key this session already holds for its provider (the
 * model object's `baseUrl`, which pi rewrites to the proxy url when a provider declares one, plus
 * `modelRegistry.getApiKeyAndHeaders()` or `model.apiKey`). It is asked *before* the lease is claimed, because a
 * deferral must not make this session look busy to the rest of the fleet, and the result is carried into the
 * collision arm so an attempt that ends up beside a live generation was not issued blind.
 *
 * **The rule is pessimistic on purpose:** defer only when *every* healthy box reports `busy == concurrency`. With one
 * box free the request can be placed, and `auto`'s placement is rooter's decision, not ours. A deferral re-reads on
 * `boxRetryMs` through the same cancellable timer the gate wait uses - a returning person always beats a queued
 * compaction - and stops after `boxMaxDefers` looks with one skip saying `gave up after N looks`.
 *
 * **It fails open.** A box list that cannot be read is not a saturated box list: a timeout, a non-200, a body that is
 * not a list, a provider that is not rooter, and a person who asked now (a command, `/compact`, a `pi:threshold`
 * collision) all run ungated, and the first such event logs one line saying so instead of repeating it per attempt.
 *
 * **What it cannot be.** A look, not a reservation: a peer can take the slot in the milliseconds between the read and
 * the request. The signals that would make it a reservation - `live.queued`, `live.phase`, `live.prefill_tok_s_mean`,
 * `sushi:num_requests_waiting` - sit behind rooter's backend key, which no pi pod holds and should not. Each attempt
 * records the snapshot it saw (`boxes: ["strata=1/4", "sushi=4/4"]`) so the next abort is measured against what was
 * known at issue time, which is the field this volume has never had.
 *
 * Side effects: compactions can happen unasked, at idle. Every compaction decision is logged to
 * `.pi/idle-compaction/log.jsonl`, and an arm refusal is logged once per reason rather than once per settle, so a
 * session that never compacts still leaves evidence without filling the log with the same line. Delete this file to go
 * back to Pi's behaviour.
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONFIG_DIR_NAME,
  type AgentBeforeSettleEvent,
  type AgentBeforeSettleEventResult,
  type AgentSettledEvent,
  type BeforeAgentStartEvent,
  type ContextEditEntryDraft,
  type ContextUsage,
  type ExtensionAPI,
  type ExtensionContext,
  type MessageEndEvent,
  type SessionBoundaryDraft,
  type SessionEntry,
  type ToolResultEvent,
  type TurnStartEvent,
  type UserBashEvent,
  type UIPromptStartEvent,
} from "@earendil-works/pi-coding-agent";

import { idleCompactionInstructions } from "../lib/compaction.ts";
import { compactionExperimentsEnabled, standDownLine } from "../lib/compaction-experiments.ts";
import { latestHumanActivity, latestRequestCatalyst, type Catalyst } from "../lib/cache-warm.ts";
import { planPath, readPlan, renderPlanBlock } from "../lib/plan.ts";

const MARK = "idle-compaction";
const CONFIG_FILE = "idle-compaction.json";
const LOG_FILE = join("idle-compaction", "log.jsonl");
/** The log is an operational record, not an archive: keep the tail and stop. */
const LOG_MAX_BYTES = 262144;
const LOG_KEEP_LINES = 400;

/** Provider usage is per-message; a character estimate is what a *span* costs. Same convention Pi uses. */
function tokensFromChars(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

type PruneMode = "off" | "report" | "on";

interface Config {
  enabled: boolean;
  quietMs: number;
  urgentQuietMs: number;
  urgentPercent: number;
  softPercent: number;
  minFreeTokens: number;
  keptFloorTokens: number;
  deadlineMs: number;
  rateTokensPerSecond: number;
  maxDeadlineMs: number;
  cooldownMs: number;
  retryCooldownMs: number;
  spreadMs: number;
  gateMaxWaitMs: number;
  boxCheckMs: number;
  boxRetryMs: number;
  boxMaxDefers: number;
  prune: PruneMode;
  pruneKeepRecentResults: number;
  pruneMinChars: number;
  pruneMaxPerBoundary: number;
  pinPlan: boolean;
  /** How recently a person must have opened a turn for an idle summarisation to be worth buying. 0 turns the gate off. */
  humanActivityMs: number;
}

const DEFAULT_CONFIG: Config = {
  // Off unless opted in (2026-12-17, Ed: background-compaction is a different answer to the same problem). Opt in per
  // repository with `"enabled": true` in `.pi/idle-compaction.json` (`/idle-compact on` writes it) or per process with
  // `IDLE_COMPACTION_ON=1` (a default the repository file can still overrule). The compaction-experiments switch only
  // decides whether this file loads at all.
  enabled: false,
  quietMs: 120000,
  urgentQuietMs: 20000,
  urgentPercent: 80,
  softPercent: 65,
  minFreeTokens: 30000,
  keptFloorTokens: 24000,
  deadlineMs: 240000,
  rateTokensPerSecond: 300,
  maxDeadlineMs: 900000,
  cooldownMs: 600000,
  retryCooldownMs: 1800000,
  spreadMs: 90000,
  gateMaxWaitMs: 5400000,
  boxCheckMs: 1500,
  boxRetryMs: 15000,
  boxMaxDefers: 20,
  prune: "report",
  pruneKeepRecentResults: 12,
  pruneMinChars: 2000,
  pruneMaxPerBoundary: 20,
  pinPlan: true,
  humanActivityMs: 3_600_000,
};

/** The keys that are numbers, spelled out so the limits map cannot drift onto a boolean key. */
type NumericKey =
  | "quietMs"
  | "urgentQuietMs"
  | "urgentPercent"
  | "softPercent"
  | "minFreeTokens"
  | "keptFloorTokens"
  | "deadlineMs"
  | "rateTokensPerSecond"
  | "maxDeadlineMs"
  | "cooldownMs"
  | "retryCooldownMs"
  | "spreadMs"
  | "gateMaxWaitMs"
  | "boxCheckMs"
  | "boxRetryMs"
  | "boxMaxDefers"
  | "pruneKeepRecentResults"
  | "pruneMinChars"
  | "pruneMaxPerBoundary"
  | "humanActivityMs";

const NUMERIC_LIMITS: Record<NumericKey, [number, number]> = {
  quietMs: [1000, 3600000],
  urgentQuietMs: [1000, 3600000],
  urgentPercent: [1, 99],
  softPercent: [1, 99],
  minFreeTokens: [0, 500000],
  keptFloorTokens: [0, 200000],
  deadlineMs: [5000, 900000],
  rateTokensPerSecond: [50, 5000],
  maxDeadlineMs: [5000, 3600000],
  cooldownMs: [0, 86400000],
  retryCooldownMs: [0, 86400000],
  spreadMs: [1000, 3600000],
  gateMaxWaitMs: [1000, 21600000],
  boxCheckMs: [0, 60000],
  boxRetryMs: [1000, 3600000],
  boxMaxDefers: [1, 200],
  pruneKeepRecentResults: [0, 200],
  pruneMinChars: [200, 200000],
  pruneMaxPerBoundary: [1, 100],
  humanActivityMs: [0, 86400000],
};

const ENV_NUMBERS: Array<[string, NumericKey]> = [
  ["IDLE_COMPACTION_QUIET_MS", "quietMs"],
  ["IDLE_COMPACTION_URGENT_QUIET_MS", "urgentQuietMs"],
  ["IDLE_COMPACTION_URGENT_PERCENT", "urgentPercent"],
  ["IDLE_COMPACTION_SOFT_PERCENT", "softPercent"],
  ["IDLE_COMPACTION_MIN_FREE_TOKENS", "minFreeTokens"],
  ["IDLE_COMPACTION_KEPT_FLOOR_TOKENS", "keptFloorTokens"],
  ["IDLE_COMPACTION_DEADLINE_MS", "deadlineMs"],
  ["IDLE_COMPACTION_RATE_TOKENS_PER_SECOND", "rateTokensPerSecond"],
  ["IDLE_COMPACTION_MAX_DEADLINE_MS", "maxDeadlineMs"],
  ["IDLE_COMPACTION_COOLDOWN_MS", "cooldownMs"],
  ["IDLE_COMPACTION_RETRY_COOLDOWN_MS", "retryCooldownMs"],
  ["IDLE_COMPACTION_SPREAD_MS", "spreadMs"],
  ["IDLE_COMPACTION_GATE_MAX_WAIT_MS", "gateMaxWaitMs"],
  ["IDLE_COMPACTION_BOX_CHECK_MS", "boxCheckMs"],
  ["IDLE_COMPACTION_BOX_RETRY_MS", "boxRetryMs"],
  ["IDLE_COMPACTION_BOX_MAX_DEFERS", "boxMaxDefers"],
  ["IDLE_COMPACTION_PRUNE_KEEP_RECENT", "pruneKeepRecentResults"],
  ["IDLE_COMPACTION_PRUNE_MIN_CHARS", "pruneMinChars"],
  ["IDLE_COMPACTION_PRUNE_MAX", "pruneMaxPerBoundary"],
  ["IDLE_COMPACTION_HUMAN_ACTIVITY_MS", "humanActivityMs"],
];

interface RuntimeConfig extends Config {
  /** Keys that were present but unusable. Reported by `/idle-compact status` rather than swallowed. */
  problems: string[];
}

/* ------------------------------------------------------------------ configuration */

function configPath(ctx: ExtensionContext): string {
  const override = process.env.IDLE_COMPACTION_STATE_FILE?.trim();
  if (override) return override.startsWith("/") ? override : join(ctx.cwd, override);
  return join(ctx.cwd, CONFIG_DIR_NAME, CONFIG_FILE);
}

function writeConfig(ctx: ExtensionContext, cfg: RuntimeConfig): string {
  const path = configPath(ctx);
  mkdirSync(join(path, ".."), { recursive: true });
  const { problems: _problems, ...stored } = cfg;
  writeFileSync(path, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
  return path;
}

function truthy(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function clampNumber(key: NumericKey, value: number): number {
  const [min, max] = NUMERIC_LIMITS[key];
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * When this session last read its config file, and how new that file was at the time. `readConfig` runs at
 * session start on purpose (a reload re-reads it, a running session does not change its own rules mid-flight),
 * which means a person who edits `.pi/idle-compaction.json` while working has no way to tell from the log that
 * their edit did nothing. This is the line that tells them.
 */
function configMtimeMs(path: string): number | undefined {
  try {
    return existsSync(path) ? statSync(path).mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

function readConfig(ctx: ExtensionContext): RuntimeConfig {
  const cfg: RuntimeConfig = { ...DEFAULT_CONFIG, problems: [] };
  // IDLE_COMPACTION_ON moves the default, so a repository's own `"enabled": false` still wins; IDLE_COMPACTION_OFF
  // (below) is the hard override.
  if (truthy(process.env.IDLE_COMPACTION_ON)) cfg.enabled = true;
  const path = configPath(ctx);

  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Config>;
      if (typeof parsed.enabled === "boolean") cfg.enabled = parsed.enabled;
      if (typeof parsed.pinPlan === "boolean") cfg.pinPlan = parsed.pinPlan;
      if (parsed.prune === "off" || parsed.prune === "report" || parsed.prune === "on") cfg.prune = parsed.prune;
      for (const key of Object.keys(NUMERIC_LIMITS) as NumericKey[]) {
        const value = parsed[key];
        if (typeof value === "number" && Number.isFinite(value)) cfg[key] = clampNumber(key, value);
        else if (value !== undefined) cfg.problems.push(`${key} in ${path}`);
      }
    } catch {
      // A settings file we cannot read leaves the defaults rather than guessing.
      cfg.problems.push(`unreadable ${path}`);
    }
  }

  for (const [name, key] of ENV_NUMBERS) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) cfg[key] = clampNumber(key, value);
    else cfg.problems.push(name);
  }

  const prune = process.env.IDLE_COMPACTION_PRUNE?.trim().toLowerCase();
  if (prune === "off" || prune === "report" || prune === "on") cfg.prune = prune;
  if (truthy(process.env.IDLE_COMPACTION_OFF)) cfg.enabled = false;
  if (truthy(process.env.IDLE_COMPACTION_PIN_PLAN)) cfg.pinPlan = true;

  return cfg;
}

/* ------------------------------------------------------------------ the box pre-flight
 *
 * The gate decides which session in this fleet may summarise; it says nothing about whether either box can take the
 * job the moment the lease is handed over. rooter measured both halves of that on 2026-11-27, and both belong here:
 *
 *   - placement: cold summarisation-shaped prompts run strata at 2,512 / 2,481 / 2,486 tok/s prefill (46,857 /
 *     83,335 / 114,772 tokens - flat with size, no collapse) and sushi at 470 / 466 / 463 tok/s, with decode at
 *     47-63 tok/s against sushi's 8.5. An 82.7k summarisation therefore costs ~214 s on sushi and ~45 s on strata
 *     before anybody else is counted.
 *   - queueing: three cold prompts (45k, 80k, 110k) on one box kept per-call prefill at ~2,475 tok/s while ttft
 *     went 18.9 -> 52.7 -> 161.5 s, and rooter's own `wait_ms` stayed 0.000 throughout, because the queue forms
 *     after the proxy hands the request off. So the time a summarisation can spend waiting is invisible to every
 *     number rooter has ever published, and pi-bot's three aborts at 45,455 / 55,077 / 76,954 tokens on provably
 *     idle sessions are that: 45k needs ~132 s on the slow box, yet it consumed the whole 240 s.
 *
 * `GET /rooter/backends` answers the question at arm time: per box `busy`, `concurrency`, `healthy`, `slotsFree`
 * (`concurrency`, `busy`, `healthy`, `slotsFree`, `inflight`, `coldPrefillTokS`, `restoreCachedTok`, `restoreTtftMs`,
 * `totalWait` are all
 * there), 803-1187 bytes, 49-199 ms measured from a pod over the public front door and the in-cluster service both,
 * using the key this session already holds for its provider. It is a go/no-go, not a reservation: a peer can take the
 * slot between the read and the request, and the boxes themselves (`live.queued`, `sushi:num_requests_waiting`) are
 * behind rooter's backend key, which no pi pod holds. The rule is therefore the pessimistic one - defer only when
 * *every* healthy box is out of slots, which is when a request is certain to queue rather than merely likely to.
 *
 * It runs before the lease is claimed, because a session that is going to defer must not make the fleet wait on
 * it, and it fails open: no rooter provider, an unreadable response, a timeout. rooter being down is not a reason
 * to stop summarising - the deadline already handles what a saturated box does to a request.
 */
const BOX_ENDPOINT = "/rooter/backends";

interface BackendState {
  name: string;
  busy: number;
  concurrency: number;
  healthy: boolean;
  /** rooter publishes `slotsFree` directly; where it is present it is the box's own answer, so it beats arithmetic. */
  slotsFree?: number;
}

type BoxRead = { ok: true; backends: BackendState[] } | { ok: false; error: string };

/** Where to ask. Only a session routed through rooter can answer this, and only rooter knows the boxes. */
function boxRootUrl(model: unknown): string | undefined {
  const record = model as { provider?: unknown; baseUrl?: unknown } | undefined;
  if (!record || record.provider !== "rooter") return undefined;
  const base = typeof record.baseUrl === "string" ? record.baseUrl.trim() : "";
  if (!base) return undefined;
  return base.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** The snapshot as one short word per box, so a log line can be scanned rather than parsed. */
function boxesStamp(backends: BackendState[]): string[] {
  return backends.map(
    (box) => `${box.name}=${box.busy}/${box.concurrency}${box.healthy ? "" : " unhealthy"}`,
  );
}

function boxDecision(backends: BackendState[]): { proceed: boolean; reason?: string } {
  if (backends.length === 0) return { proceed: true };
  const healthy = backends.filter((box) => box.healthy);
  if (healthy.length === 0) {
    return { proceed: false, reason: `no healthy box (${boxesStamp(backends).join(" ")})` };
  }
  // A box has headroom when it says it has. `slotsFree` is rooter's published answer; `busy < concurrency` is the
  // same statement rebuilt from the pair, for a build that does not publish the field.
  const free = (box: BackendState) => (box.slotsFree !== undefined ? box.slotsFree > 0 : box.busy < box.concurrency);
  if (healthy.some(free)) return { proceed: true };
  return {
    proceed: false,
    reason: `every healthy box is at its slots (${boxesStamp(healthy).join(" ")}); a summarisation issued now would queue`,
  };
}

async function readBackends(ctx: ExtensionContext, timeoutMs: number): Promise<BoxRead> {
  const root = boxRootUrl(ctx.model);
  if (!root) return { ok: false, error: "provider is not rooter" };
  try {
    let key: string | undefined = (ctx.model as { apiKey?: string } | undefined)?.apiKey;
    if (!key) {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model as never);
      key = auth.ok ? auth.apiKey : undefined;
      if (!auth.ok) return { ok: false, error: `no key: ${auth.error}` };
    }
    if (!key) return { ok: false, error: "no key resolved" };
    const response = await fetch(`${root}${BOX_ENDPOINT}`, {
      method: "GET",
      headers: { "x-api-key": key, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    const rows: unknown = await response.json();
    if (!Array.isArray(rows)) return { ok: false, error: "body was not a list" };
    const backends = rows
      .map((row) => row as Partial<BackendState>)
      .filter((row) => typeof row.name === "string" && typeof row.busy === "number" && typeof row.concurrency === "number")
      .map((row) => ({
        name: String(row.name),
        busy: Math.max(0, Math.round(row.busy as number)),
        concurrency: Math.max(1, Math.round(row.concurrency as number)),
        healthy: row.healthy !== false,
        ...(typeof row.slotsFree === "number" ? { slotsFree: Math.round(row.slotsFree) } : {}),
      }));
    return { ok: true, backends };
  } catch (error) {
    // A fetch failure in node arrives as a TypeError whose story is in `cause`, and an AbortSignal timeout arrives
    // as a TimeoutError with a message nobody would recognise. Name what a reader can act on.
    const name = error instanceof Error ? error.name : String(error);
    if (name === "AbortError" || name === "TimeoutError") return { ok: false, error: `timeout after ${timeoutMs}ms` };
    const cause = (error as { cause?: { code?: string } } | undefined)?.cause;
    const detail = error instanceof Error && error.message ? error.message : name;
    return { ok: false, error: cause?.code ? `${detail} (${cause.code})` : detail };
  }
}

/* ------------------------------------------------------------------ record */

function logPath(ctx: ExtensionContext): string {
  const override = process.env.IDLE_COMPACTION_LOG?.trim();
  if (!override) return join(ctx.cwd, CONFIG_DIR_NAME, LOG_FILE);
  return override.startsWith("/") ? override : join(ctx.cwd, override);
}

/**
 * One line per decision, including the decisions to do nothing. A log of only the actions cannot explain why
 * a session stayed quiet, and the whole feature is meant to be judged afterwards.
 */
function record(ctx: ExtensionContext | undefined, kind: string, data: Record<string, unknown>): void {
  if (!ctx) return;
  const path = logPath(ctx);
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    if (existsSync(path) && statSync(path).size > LOG_MAX_BYTES) {
      const kept = readFileSync(path, "utf8").split("\n").filter(Boolean).slice(-LOG_KEEP_LINES);
      writeFileSync(path, `${kept.join("\n")}\n`, "utf8");
    }
    // `build` first so a reader filtering on it does not have to know the shape of any particular build's records.
    // A record that names its own build ends the era of identifying a build by which fields its lines happened to carry.
    appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), kind, build: buildStamp().sha, ...data })}\n`, "utf8");
  } catch {
    // Recording is allowed to fail silently. It must never be the reason a session breaks.
  }
}

/* ------------------------------------------------------------------ build identity
 *
 * Which checkout a decision came from used to be inferable only from the *shape* of a record: a line carrying
 * `deadlineMs` came from f3df978 or later, a line carrying `tokensAfter` from d5edf91 or later. That inference held
 * right up to the night it did not, when one pod spent an hour proving that the commit its own `git` reported was
 * not the code it was executing. Every pod can now say what it is running, in its own log, without a reader having
 * to know what any build writes.
 *
 * The stamp is the git checkout the extension was loaded from - Pi's extension clone, not the workspace the session
 * is sitting in - resolved once per process by walking up from this module's own file until a `.git` appears. A
 * detached checkout reports the sha in `HEAD` itself; a checkout with no `.git` above it (an installed release)
 * reports `unknown`, which is a useful answer too.
 */

interface BuildStamp {
  sha: string;
  dir: string;
}

let buildStampCache: BuildStamp | undefined;

function buildStamp(): BuildStamp {
  if (buildStampCache) return buildStampCache;
  let dir = "";
  try {
    dir = dirname(fileURLToPath(import.meta.url));
  } catch {
    dir = "";
  }
  let sha = "unknown";
  let root = dir || process.cwd();
  while (root.length > 1) {
    const gitDir = join(root, ".git");
    if (existsSync(gitDir)) {
      try {
        const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
        if (head.startsWith("ref: ")) {
          const ref = head.slice(5);
          const refFile = join(gitDir, ref);
          if (existsSync(refFile)) {
            sha = readFileSync(refFile, "utf8").trim();
          } else {
            const packed = readFileSync(join(gitDir, "packed-refs"), "utf8")
              .split("\n")
              .find((line) => !line.startsWith("^") && line.endsWith(` ${ref}`));
            if (packed) sha = packed.split(" ")[0] ?? sha;
          }
        } else {
          sha = head;
        }
      } catch {
        sha = "unknown";
      }
      break;
    }
    root = dirname(root);
  }
  if (!/^[0-9a-f]{7,40}$/.test(sha)) sha = "unknown";
  buildStampCache = { sha: sha.slice(0, 12), dir: dir || "unknown" };
  return buildStampCache;
}

/** The numbers actually in force, under the names a reader of the log needs to judge a decision by. */
function cfgStamp(cfg: RuntimeConfig): Record<string, number> {
  return {
    softPercent: cfg.softPercent,
    minFreeTokens: cfg.minFreeTokens,
    keptFloorTokens: cfg.keptFloorTokens,
    deadlineMs: cfg.deadlineMs,
    rateTokensPerSecond: cfg.rateTokensPerSecond,
    maxDeadlineMs: cfg.maxDeadlineMs,
    cooldownMs: cfg.cooldownMs,
    retryCooldownMs: cfg.retryCooldownMs,
    spreadMs: cfg.spreadMs,
    gateMaxWaitMs: cfg.gateMaxWaitMs,
    boxCheckMs: cfg.boxCheckMs,
    boxRetryMs: cfg.boxRetryMs,
    boxMaxDefers: cfg.boxMaxDefers,
    quietMs: cfg.quietMs,
    urgentQuietMs: cfg.urgentQuietMs,
    urgentPercent: cfg.urgentPercent,
    humanActivityMs: cfg.humanActivityMs,
  };
}

/** Environment overrides in effect. A number that came from the pod's environment is not a drift in its config file,
 *  and the two have looked identical in this fleet more than once. */
function envOverrides(): string[] {
  return ENV_NUMBERS.map(([name]) => (process.env[name]?.trim() ? `${name}=${process.env[name]?.trim()}` : ""))
    .filter((line) => line !== "");
}

function debug(ctx: ExtensionContext | undefined, line: string): void {
  const path = process.env.IDLE_COMPACTION_DEBUG?.trim();
  if (!path || !ctx) return;
  try {
    appendFileSync(path, `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch {
    // Diagnostics are allowed to fail silently.
  }
}

/* ------------------------------------------------------------------ the fleet gate
 *
 * Why this exists is a measured fact, not a guess. On 2026-11-26 a deploy stamp restarted every pod inside the same
 * second, so every session's quiet window opened at the same instant, and nine of them issued a summarisation
 * request between 17:09:42Z and 17:09:50Z against `rooter` and `retainer`, which serve every model in this fleet.
 * Every one of them was aborted at the then-120 s deadline having spent the whole call and freed nothing, and the
 * session that fired forty-five seconds later was aborted too:
 *
 *   session          fired at        tokens summarised   freed
 *   rooter           17:09:42Z       88190               0
 *   camry            17:09:42Z       84917               0
 *   memebrary        17:09:44Z       74039               0
 *   macgrubernetes   17:09:44Z       90599               0
 *   pi-team-room     17:09:45Z       186420              0
 *   macker           17:09:45Z       71229               0
 *   home-ops         17:09:48Z       86748               0
 *   pi-bot           17:09:48Z       58877               0
 *   maclet           17:09:50Z       63058               0
 *   pi-ed            17:10:37Z       86318               0
 *
 * The two attempts in the same logs that did not fire inside that burst show what a solo call costs this feature:
 * slopyphus summarised 57181 tokens in 59.2 s, and pi-bot summarised 103142 in 107.2 s. Same sizes as the burst,
 * 59-107 s instead of "never finished". Concurrency is the difference, so the gate makes an idle summarisation a
 * fleet resource with two rules: **one in flight at a time** (a lease file) and **a minimum gap between
 * starts** (a spacing stamp, written when the previous attempt hands the gate back, whatever its outcome), both on
 * the shared `/workspace` root every pod mounts.
 *
 * The gate is cooperative, and that is its one real limit: a pod only defers to peers that claim the lease. A pod
 * running a build without the gate is invisible to it - not a leak, just nothing to read. Field proof from
 * 2026-11-26T21:08:59Z: pi-bot held the lease on a 98484-token attempt when home-ops, still on `ce1e789`, started a
 * 71940-token summarisation 74 s into it and died at its own 120 s ceiling. So a partial rollout protects nobody,
 * which is the argument for moving every pod at once.
 */

const GATE_DIR_NAME = "idle-compaction";
const LEASE_FILE = "lease.json";
const SPACING_FILE = "spacing.json";
/** A lease older than its deadline plus this is a pod that died mid-compaction, and may be taken over. */
const GATE_GRACE_MS = 30000;
/**
 * How often a waiting session re-checks. The holder usually finishes long before its lease expires, and a waiter
 * that slept for the whole TTL would sit out a compaction that ended two minutes ago. Polling at 30 s costs one
 * filesystem read per session per half minute, which is what `arm` and `blockReason` already cost.
 */
const GATE_POLL_MS = 30000;
/**
 * How long a hold taken for Pi's own compaction may be renewed for. Pi puts no timeout on that path - the only thing
 * in `dist/core/agent-session.js` around `_runAutoCompaction` is an `AbortController`, with no `setTimeout` or
 * `AbortSignal.timeout` anywhere in the file - so without a bound here, a Pi-path summarisation that never reports
 * back (cancelled by another extension's `session_before_compact` result, say, with no completion and no failure
 * event) would renew its own lease forever and the fleet would queue behind it forever.
 *
 * Two ceiling-lengths is the number, with a floor under it: the durations this fleet measured for a summarisation
 * are 52.7-151.9 s, and Pi's own trigger-point history is median 71 s, p90 226 s. Something still running at 480 s is
 * not a summarisation that is taking its time, and a pod that had lowered `deadlineMs` must not be able to shrink
 * this bound under what the fleet already measured.
 */
const PI_PATH_HOLD_MAX_MS = 480000;

interface GateLease {
  sessionId: string;
  repo: string;
  startedAt: number;
  expiresAt: number;
  deadlineMs: number;
}

interface GateHeld {
  heldBy: string;
  heldMs: number;
  waitMs: number;
}

/**
 * Where the gate lives. Every agent checkout in this fleet is a direct child of the shared `/workspace`, so the
 * gate belongs to the shared root rather than to one repo: `/workspace/.pi/idle-compaction/`. That directory is
 * outside every git tree, so it cannot dirty a working copy. Anywhere else it stays inside the repo's own `.pi`.
 * `IDLE_COMPACTION_GATE_DIR` overrides it; `IDLE_COMPACTION_GATE=off` removes it, which is what a single session
 * on a laptop wants.
 */
function gateDir(cwd: string): string | undefined {
  // Checked before the directory override: `off` is the unambiguous statement, and a leftover directory should
  // not overrule it.
  if (process.env.IDLE_COMPACTION_GATE?.trim().toLowerCase() === "off") return undefined;
  const override = process.env.IDLE_COMPACTION_GATE_DIR?.trim();
  if (override) return override.startsWith("/") ? override : join(cwd, override);
  const parent = join(cwd, "..");
  if (basename(parent) === "workspace" && existsSync(parent)) return join(parent, ".pi", GATE_DIR_NAME);
  return join(cwd, CONFIG_DIR_NAME, GATE_DIR_NAME);
}

/** Deterministic, not random: a deferral must be reproducible when it is read back in the log. */
function jitterMs(seed: string, spreadMs: number): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % Math.max(1, spreadMs);
}

function readGateFile(path: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function gateSpacing(dir: string): { at: number; repo: string } | undefined {
  const raw = readGateFile(join(dir, SPACING_FILE));
  if (!raw || typeof raw.at !== "number") return undefined;
  return { at: raw.at, repo: typeof raw.repo === "string" ? raw.repo : "unknown" };
}

function readLease(leasePath: string): GateLease | undefined {
  const raw = readGateFile(leasePath);
  if (!raw || typeof raw.sessionId !== "string") return undefined;
  return {
    sessionId: raw.sessionId,
    repo: typeof raw.repo === "string" ? raw.repo : "unknown",
    startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
    expiresAt: typeof raw.expiresAt === "number" ? raw.expiresAt : 0,
    deadlineMs: typeof raw.deadlineMs === "number" ? raw.deadlineMs : 0,
  };
}

/** A lease that is still being honoured. A dead one is not a holder, it is debris. */
function gateLease(dir: string, now: number): GateLease | undefined {
  const lease = readLease(join(dir, LEASE_FILE));
  if (!lease) return undefined;
  if (lease.expiresAt + GATE_GRACE_MS <= now) return undefined;
  return lease;
}

type GateClaim =
  | { ok: true; tookOver?: { repo: string; heldMs: number } }
  | { ok: false; held: GateHeld; ioError?: string };

/**
 * Claim the gate, or say how long to wait. `O_EXCL` on creation is the mutual exclusion. Whatever a shared
 * filesystem does under a genuine race, the worst case is two sessions compacting at once, which is exactly what
 * happens today with no gate at all.
 */
function claimGate(
  dir: string,
  sessionId: string,
  repo: string,
  deadlineMs: number,
  spreadMs: number,
  now: number,
): GateClaim {
  const leasePath = join(dir, LEASE_FILE);
  const write = (lease: { startedAt: number }) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      leasePath,
      JSON.stringify({
        sessionId,
        repo,
        startedAt: lease.startedAt,
        expiresAt: now + deadlineMs + GATE_GRACE_MS,
        deadlineMs,
      }),
      { flag: "wx" },
    );
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const raw = readLease(leasePath);
    const live = raw && raw.expiresAt + GATE_GRACE_MS > now ? raw : undefined;

    if (live && live.sessionId !== sessionId) {
      // Poll rather than sleeping to the TTL, and jitter the poll so a fleet that started together does not
      // re-check together.
      return {
        ok: false,
        held: {
          heldBy: live.repo,
          heldMs: now - live.startedAt,
          waitMs: Math.min(Math.max(0, live.expiresAt - now), GATE_POLL_MS) + jitterMs(sessionId, GATE_POLL_MS),
        },
      };
    }

    const spacing = gateSpacing(dir);
    if (!live && spacing && now < spacing.at + spreadMs) {
      return {
        ok: false,
        held: {
          heldBy: `the spacing stamp left by ${spacing.repo}`,
          heldMs: now - spacing.at,
          waitMs: spacing.at + spreadMs - now + jitterMs(sessionId, GATE_POLL_MS),
        },
      };
    }

    // A pod that died mid-compaction leaves a file no one can release, and `wx` would fail on it forever. Debris
    // is removed, and the takeover is reported so the log says which session was taken over and for how long.
    let tookOver: { repo: string; heldMs: number } | undefined;
    if (raw && !live) {
      tookOver = { repo: raw.repo, heldMs: Math.max(0, now - raw.startedAt) };
      try {
        unlinkSync(leasePath);
      } catch {
        /* a peer already removed it; the write below will say so */
      }
    }

    if (live && live.sessionId === sessionId) {
      try {
        unlinkSync(leasePath);
        write({ startedAt: live.startedAt });
        return { ok: true };
      } catch {
        continue;
      }
    }

    try {
      write({ startedAt: now });
      return { ok: true, tookOver };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue; // a peer won the race; re-read it next iteration
      return { ok: false, held: { heldBy: "gate io error", heldMs: 0, waitMs: 0 }, ioError: String(code ?? error) };
    }
  }

  const live = gateLease(dir, now);
  return {
    ok: false,
    held: {
      heldBy: live?.repo ?? "unknown",
      heldMs: live ? now - live.startedAt : 0,
      waitMs: (live ? Math.min(Math.max(0, live.expiresAt - now), GATE_POLL_MS) : spreadMs) + jitterMs(sessionId, GATE_POLL_MS),
    },
  };
}

/**
 * How many releases one spacing file remembers. Tonight's rollout questions were all "who claimed when", and three
 * agents had to read four pods' logs to answer them; the newest stamp alone cannot show a pair.
 */
const SPACING_HISTORY = 12;

interface SpacingStamp {
  at: number;
  repo: string;
  /** Why the stamp exists. A dead attempt paces the fleet as hard as a finished one, and a reader should be able to tell. */
  outcome: string;
}

/** Give the gate back, and stamp when it was handed back so peers space their starts after it. Only a holder may release it. */
function releaseGate(dir: string, sessionId: string, repo: string, now: number, outcome: string): void {
  try {
    const lease = readGateFile(join(dir, LEASE_FILE));
    if (lease && lease.sessionId === sessionId) unlinkSync(join(dir, LEASE_FILE));
    stampGate(dir, repo, now, outcome);
  } catch {
    // A gate that cannot be released expires by itself; it must never become the reason a session breaks.
  }
}

/**
 * Take the lease on behalf of a compaction Pi started on its own path.
 *
 * That path cannot be refused, deferred or cancelled from here, and it is not tried: Pi summarises at 87.5% of the
 * window because the alternative is paying for an over-full session at the next prompt. What it *can* do is stop
 * being invisible. On 2026-11-26 the volume logged 21 completed summarisations and **12 of them arrived through
 * `pi:threshold`** at 114803-119360 tokens - the biggest jobs the fleet runs - and not one of them left a lease or
 * a spacing stamp. A gated idle attempt beside them queued for nobody and starved, which is exactly the contention
 * the deadline aborts were read as. Holding the lease here is what makes those attempts deferrable.
 *
 * Two differences from `claimGate` are deliberate. It does not honour the spacing stamp, because the summarisation
 * is already running and pretending otherwise would only hide it. And it will not stomp a *live* lease held by
 * another pod: two summarisations running at once is the thing the gate exists to prevent, and Pi's path proceeding
 * anyway is recorded rather than smoothed over.
 */
function holdGateForPiPath(
  dir: string,
  sessionId: string,
  repo: string,
  deadlineMs: number,
  now: number,
): { ok: boolean; heldBy?: string; ioError?: string } {
  const leasePath = join(dir, LEASE_FILE);
  const raw = readLease(leasePath);
  const live = raw && raw.expiresAt + GATE_GRACE_MS > now ? raw : undefined;
  if (live && live.sessionId !== sessionId) return { ok: false, heldBy: live.repo };
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      leasePath,
      JSON.stringify({
        sessionId,
        repo,
        // A hold this session already owns keeps its original start, so `heldMs` stays honest across renews.
        startedAt: live ? live.startedAt : now,
        expiresAt: now + deadlineMs + GATE_GRACE_MS,
        deadlineMs,
      } satisfies GateLease),
      "utf8",
    );
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, heldBy: "gate io error", ioError: String(code ?? error) };
  }
}

/**
 * Push a Pi-path hold's expiry forward while the summarisation is still running.
 *
 * Pi's own path has no ceiling - `deadlineMs` bounds the attempts this extension starts, not the ones Pi starts -
 * and the fleet has never measured how long a threshold summarisation takes, because the builds that ran them did
 * not stamp the start. So the lease is renewed on the poll interval for as long as the compaction is in flight: a
 * long one cannot expire the gate out from under itself, and a pod that dies stops renewing and expires inside
 * `deadlineMs + GATE_GRACE_MS`.
 */
function renewPiPathHold(dir: string, sessionId: string, repo: string, deadlineMs: number, now: number): boolean {
  const leasePath = join(dir, LEASE_FILE);
  const raw = readLease(leasePath);
  if (!raw || raw.sessionId !== sessionId) return false;
  try {
    writeFileSync(
      leasePath,
      JSON.stringify({ ...raw, expiresAt: now + deadlineMs + GATE_GRACE_MS } satisfies GateLease),
      "utf8",
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Stamp when an attempt let go, so peers space their starts after it. `at`/`repo` stay at the top level because
 * that is what the gate reads; `prior` is the history, newest first, for whoever is reading the shared directory.
 */
function stampGate(dir: string, repo: string, now: number, outcome: string): void {
  try {
    const previous = readGateFile(join(dir, SPACING_FILE));
    const history: SpacingStamp[] = [];
    if (previous && typeof previous.at === "number") {
      history.push({
        at: previous.at,
        repo: typeof previous.repo === "string" ? previous.repo : "unknown",
        outcome: typeof previous.outcome === "string" ? previous.outcome : "unknown",
      });
    }
    if (Array.isArray(previous?.prior)) {
      for (const entry of previous.prior as unknown[]) {
        if (entry && typeof entry === "object" && typeof (entry as SpacingStamp).at === "number") {
          history.push(entry as SpacingStamp);
        }
      }
    }
    const stamp: SpacingStamp = { at: now, repo, outcome };
    writeFileSync(join(dir, SPACING_FILE), JSON.stringify({ ...stamp, prior: history.slice(0, SPACING_HISTORY - 1) }), "utf8");
  } catch {
    /* a stamp that cannot be written costs nothing */
  }
}

/* ------------------------------------------------------------------ state */

interface Stats {
  armed: number;
  /** Quiet windows that opened on a session that was not worth compacting. */
  notArmed: number;
  fired: number;
  skipped: number;
  failed: number;
  abortedAtDeadline: number;
  gateWaits: number;
  freedTokens: number;
  lastNote: string;
  lastAt: string | undefined;
}

interface Tally {
  candidates: number;
  candidateTokens: number;
  applied: number;
  reclaimedTokens: number;
}

/**
 * Which way the human-activity gate went for *this* decision, and what it read to decide it.
 *
 * A refusal is already self-describing (`no human-shaped turn on the branch (newest entry was opened by peer)`), so
 * the only thing missing from the log was the pass: without it a `compact` row cannot tell "the gate let this
 * through" from "the gate was never consulted", and a review can only count what was stopped. Stamped per call in
 * `blockReason`, so the row records the evidence the decision actually used.
 */
interface GateEvidence {
  gate: "pass" | "pass-undated-clock" | "exempt-over-window" | "switched-off" | "human-present";
  catalyst: Catalyst;
  catalystBasis: string;
  /** How long ago the newest person-shaped entry was, when the branch carries a clock for it. */
  humanAgeMs?: number;
}

interface State {
  cfg: RuntimeConfig;
  forcedOff: boolean;
  lastCtx: ExtensionContext | undefined;
  timer: NodeJS.Timeout | undefined;
  armedFor: string | undefined;
  deadline: NodeJS.Timeout | undefined;
  compacting: boolean;
  startedAt: number;
  /** Set while this session holds the shared gate file. */
  gateHeld: boolean;
  /** When a compaction began, whichever asked for it: `session_before_compact` fires on Pi's own path too, and this
   *  is what makes Pi's compaction duration computable when its completion event carries no duration. */
  compactionHookAt: number | undefined;
  gateDir: string | undefined;
  gateNote: string;
  /** Wall time spent queueing for the gate in the current chain. Reset on release and on session start. */
  gateWaitedMs: number;
  /** Set when a forced run went ahead without holding the lease: it still gets to stamp the spacing. */
  gateStamp: boolean;
  /** Set while a summarisation *Pi* started is running on this session. The idle attempt stands aside during it. */
  piPathInFlight: boolean;
  /** Set while this session holds the gate for a summarisation *Pi* started. Released by `session_compact` or
   *  `session_compact_failed`, never by a decision this extension makes - it has no authority over that path. */
  piPathHold: boolean;
  /** Pushes that hold's expiry forward while the summarisation is in flight, and stops the moment it is not. */
  piPathRenew: NodeJS.Timeout | undefined;
  /** Set when this session's own deadline aborted an attempt, so the failure that follows is named as ours. */
  deadlineFiredAt: number | undefined;
  /** Set when this extension stopped a summarisation because a turn arrived. Same reason as above: a failure that
   *  follows is named by what caused it, and `Compaction cancelled` on its own does not say who cancelled. */
  arrivalAbortAt: number | undefined;
  /** What was read from `.pi/idle-compaction.json` and when. `readConfig` runs at session start on purpose, and a
   *  person editing that file mid-session is entitled to know that their edit is not live yet. */
  configStamp: { path: string; readAt: string | undefined; mtimeMs: number | undefined };
  lastCompactionAt: number | undefined;
  /** The human-activity gate's verdict for the most recent `blockReason` call, or `undefined` when that call never
   *  reached the gate (a token bar or a cooldown refused it first). */
  gateEvidence: GateEvidence | undefined;
  /** When an attempt started and how it ended: `completed`, `did not finish at its deadline`, `stopped part way`,
   *  `failed`, `could not start`. An attempt that burned its ceiling without finishing is the most expensive thing
   *  this extension does to the fleet - it held the gate, queued every neighbour behind it and freed nothing - so it
   *  is held off longer than one that finished. On 2026-11-27 macgrubernetes (90599 tokens) and home-ops (82704) each
   *  re-armed in the same window and burned 480 s between them for 3151 tokens freed. */
  lastAttemptAt: number | undefined;
  lastAttemptOutcome: string | undefined;
  /** The last box snapshot this session read, so a status line can say what the fleet looked like. */
  lastBoxes: BackendState[] | undefined;
  /** Why the pre-flight last declined to speak, so one failure is logged once and not every attempt. */
  lastBoxError: string | undefined;
  /** Consecutive headroom deferrals. Bounded so a permanently saturated box cannot park a session forever. */
  headroomDefers: number;
  entriesAtCompaction: number | undefined;
  stats: Stats;
  tally: Tally;
  /** The latest measurement, not a running total: the same stale result is still one result after four settles. */
  lastPruneReport: { candidates: number; tokens: number };
  /** The arm refusal already written to the decision log, so a session that keeps refusing writes one line, not one per settle. */
  lastLoggedArmReason: string | undefined;
}

function freshStats(): Stats {
  return {
    armed: 0,
    notArmed: 0,
    fired: 0,
    skipped: 0,
    failed: 0,
    abortedAtDeadline: 0,
    gateWaits: 0,
    freedTokens: 0,
    lastNote: "nothing yet",
    lastAt: undefined,
  };
}

function freshTally(): Tally {
  return { candidates: 0, candidateTokens: 0, applied: 0, reclaimedTokens: 0 };
}

/* ------------------------------------------------------------------ eligibility */

/**
 * How long one attempt may run, scaled from its own size.
 *
 * A flat ceiling is a guess about a job whose duration is proportional to its input. Measured on this fleet: idle-
 * path completions ran 400-816 tok/s through the 02:17-02:24Z startup regime and 255-540 tok/s once Pi's own path
 * was summarising beside them, so the 240000 ms default serves a 50000-token session comfortably and falls far short
 * of a 90000-token one - which is how two 480 s windows went past for 3151 tokens freed. Scaling from the token
 * count at a rate taken from the poor end of the measured band is what lets a big session finish; `maxDeadlineMs`
 * is what stops a big session from holding the gate indefinitely.
 */
function attemptDeadlineMs(cfg: RuntimeConfig, tokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return cfg.deadlineMs;
  const scaled = Math.ceil((tokens / cfg.rateTokensPerSecond) * 1000);
  return Math.min(Math.max(cfg.deadlineMs, scaled), cfg.maxDeadlineMs);
}


function usageOf(ctx: ExtensionContext): ContextUsage | undefined {
  try {
    return ctx.getContextUsage();
  } catch {
    // A context handed to a timer that a reload has since invalidated.
    return undefined;
  }
}

/**
 * Why a compaction is not allowed right now, or `undefined` when it is.
 *
 * Asked twice: once when the quiet timer is armed, so a session that would never compact does not sit with a
 * timer running, and again when it fires, because two minutes is long enough for all of this to change.
 */
/**
 * The held-turn flag: one file *per writer*, `<prefix><app>`, refreshed on every hold and removed when that writer's
 * queue empties.
 *
 * Per writer because a single shared file has many writers and one remover: whichever bridge drains first unlinks the
 * flag while another still holds a person's turn, and that holder does not re-touch it until its next queued message
 * (pi-bot, 2026-12-10 - they asked for this before writing the single-file form, and they were right). One file per
 * writer makes the removal trivially owned, and the read side is a prefix filter.
 */
const HUMAN_PENDING_PREFIX = "human-pending";
/** Past this age a flag is assumed stuck and stops refusing: a bug in a bridge must not freeze compaction. */
const HUMAN_PENDING_MAX_MS = 900_000;

/**
 * Whether any bridge is holding a human turn, and the longest-held one (`undefined` = no).
 *
 * Deliberately a file and not an HTTP probe of one pod: this extension runs in nineteen pods across ten apps, and a
 * fleet-wide scheduler that depends on one application's endpoint would need every future application to grow one.
 */
function humanTurnPending(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  let oldest: { name: string; ageMs: number } | undefined;
  for (const name of names) {
    if (!name.startsWith(HUMAN_PENDING_PREFIX)) continue;
    let ageMs: number;
    try {
      ageMs = Date.now() - statSync(join(dir, name)).mtimeMs;
    } catch {
      continue;
    }
    // A stale flag is one writer that died, not a person: it must not refuse on its own.
    if (ageMs > HUMAN_PENDING_MAX_MS) continue;
    if (!oldest || ageMs > oldest.ageMs) oldest = { name, ageMs };
  }
  if (!oldest) return undefined;
  return `${oldest.name} held for ${Math.round(oldest.ageMs / 1000)} s`;
}

function blockReason(ctx: ExtensionContext, state: State, cfg: RuntimeConfig, options: { force?: boolean; humanPresent?: boolean } = {}): string | undefined {
  // Cleared on every call: a stamped pass must be this call's evidence, not the last call's.
  state.gateEvidence = undefined;
  if (!cfg.enabled || state.forcedOff) return "disabled";
  // Print and JSON runs have no idle time worth compacting, and a compaction there only delays the exit.
  if (ctx.mode !== "tui" && ctx.mode !== "rpc") return `mode ${ctx.mode}`;
  if (!ctx.model) return "no model selected";
  if (!ctx.isIdle()) return "the agent is running";
  if (ctx.hasPendingMessages()) return "a message is queued";
  const usage = usageOf(ctx);
  if (!usage) return "no context window known";
  if (usage.tokens === null || usage.percent === null) return "context usage unknown (right after a compaction)";
  if (options.force) return undefined;
  // Pi's own summarisation of this session and this attempt are after the same job, and only one of them can have
  // it. Without this, the sequence "turn ends - Pi schedules an auto-compaction - `agent_settled` arms - the quiet
  // timer fires 120 s later" can call `compact()` behind a compaction already running, and the log then carries a
  // `compact` line for a summarisation that never happens: the false success pi-bot was told to stop writing.
  if (state.piPathInFlight) return "Pi is compacting this session; the idle attempt stands aside";
  // The two token bars are computed from provider-reported counts. The percent bar is computed from whatever
  // `contextWindow` Pi carries for this alias, and pi-bot's 2026-11-26 audit found that constant is wrong in both
  // directions: pi-team-room ran a genuine 186420-token prompt (185898 of it `cacheRead`) under a 131072 window
  // constant, i.e. 142.23% of a number that was too small. So percent may arm a session too eagerly, which is
  // waste, but it must not refuse one the token bars already cleared - that is the direction where a legitimate
  // candidate is skipped and never learns it was skipped.
  const free = usage.tokens - cfg.keptFloorTokens;
  const clearsMargin = free >= cfg.minFreeTokens;
  if (usage.percent < cfg.softPercent && !clearsMargin) {
    // Both bars failed here, and the message names both: saying only "under the 65% floor" is what let a pod running
    // a custom bar read its own arm-stage skips as bar behaviour (pi-bot, 2026-11-27 04:05Z), when what refused those
    // sessions was the token margin.
    const freeShown = free > 0 ? `about ${free} tokens` : `nothing`;
    return `context at ${usage.percent.toFixed(1)}% is under the ${cfg.softPercent}% floor (and would free ${freeShown}, under the ${cfg.minFreeTokens} minimum)`;
  }
  if (!clearsMargin) return `would free about ${free} tokens, under the ${cfg.minFreeTokens} minimum`;
  const branch = ctx.sessionManager.getBranch();
  if (branch.length > 0 && branch[branch.length - 1].type === "compaction") return "the last entry is already a compaction";
  if (state.entriesAtCompaction !== undefined && branch.length <= state.entriesAtCompaction) return "nothing new since the last compaction";
  // A cooldown is a brake on self-churn, not a protection for a session that is out of room now. pi-bot reached
  // 135735 tokens (103.55%) on 2026-11-26 after compacting to 31480 only 17 minutes earlier - a long peer turn
  // refills a window faster than a 10 minute cooldown protects it - and the answer Ed got was a provider 400:
  // "This endpoint's maximum context length is 131072 tokens. However, you requested about 135838 tokens."
  const overWindow = usage.tokens >= usage.contextWindow;
  // Nobody is coming back to a session that only other agents have been talking to. Measured 2026-11-29: Ed had
  // touched no agent for eight hours and the fleet still ran 71 idle-compaction attempts (37 on pi-ed, 25 on pi-bot),
  // because peer relays, scheduled runs, dreams and auto-resumes all end turns and `agent_settled` arms on any turn.
  // A summarisation bought for a session no person will resume is pure cost, and it is the summarisation itself that
  // rewrites the prefix and throws the cache away. A session already past its window is exempt: the next request
  // needs the room whether or not anyone is there.
  const opened = latestRequestCatalyst(branch);
  const humanPresent = options.humanPresent === true;
  // A person waiting outside Pi. A bridge that holds a human turn in its own process cannot be seen by
  // `hasPendingMessages`: it has to hold it there because `pi.sendUserMessage` during a compaction is refused by Pi
  // core (`agent-session.js:2910`, routed to `runner.emitError` as `<runtime>`, and `runner.onError` is not on
  // `ExtensionAPI` - so no extension can catch it). The bridge drops a flag instead, and the person is not made to
  // wait behind a compaction they did not ask for. Bounded, because a flag nobody removes must degrade to the old
  // behaviour rather than to no compaction at all; over-window is exempt, since that session needs the room
  // whatever is waiting.
  if (!overWindow) {
    const waiting = humanTurnPending(state.gateDir);
    if (waiting) return `a human turn is waiting outside Pi (${waiting})`;
  }
  if (overWindow) {
    // The exemption is the most consequential branch in this function, so it is named on the row rather than left
    // to be inferred from the token count.
    state.gateEvidence = { gate: "exempt-over-window", catalyst: opened.catalyst, catalystBasis: opened.basis };
  } else if (cfg.humanActivityMs <= 0) {
    state.gateEvidence = { gate: "switched-off", catalyst: opened.catalyst, catalystBasis: opened.basis };
  } else if (humanPresent) {
    // Today only `/idle-compact run` sets this: typing the command is the human activity the gate asks about.
    state.gateEvidence = { gate: "human-present", catalyst: opened.catalyst, catalystBasis: opened.basis };
  } else {
    const human = latestHumanActivity(branch);
    // No person-shaped entry at all: the turns since the last one were peers, schedules, dreams and harness notes.
    if (!human) {
      return `no human-shaped turn on the branch (newest entry was opened by ${opened.catalyst})`;
    }
    // An entry with no timestamp says a person was here but not when. Not judging is the honest answer, and refusing
    // on an unreadable clock is the direction that silently stops compaction everywhere.
    if (human.atMs !== undefined && Date.now() - human.atMs > cfg.humanActivityMs) {
      return `no human turn in the last ${Math.round(cfg.humanActivityMs / 60000)} min (newest entry was opened by ${human.newest.catalyst})`;
    }
    state.gateEvidence =
      human.atMs === undefined
        ? { gate: "pass-undated-clock", catalyst: human.catalyst, catalystBasis: human.basis }
        : { gate: "pass", catalyst: human.catalyst, catalystBasis: human.basis, humanAgeMs: Date.now() - human.atMs };
  }
  // An attempt that burned its ceiling without finishing is the most expensive thing this extension can do to the
  // fleet: it held the gate, queued everyone else behind it, and freed nothing. The success cooldown alone did not
  // cover it - on 2026-11-27 macgrubernetes (90599 tokens) and home-ops (82704) each re-armed in the same window and
  // burned 480 s for 3151 tokens between them - so a failed attempt is held off longer than a finished one.
  // Unlike the success cooldown, this one is not bypassed when the session is already over its window: an attempt
  // that just burned its ceiling is exactly the attempt that must not be re-bought immediately, and Pi's own auto-
  // compaction at 87.5% is what serves an out-of-room session in the meantime.
  if (state.lastAttemptAt !== undefined && state.lastAttemptOutcome && state.lastAttemptOutcome !== "completed") {
    const since = Date.now() - state.lastAttemptAt;
    if (since < cfg.retryCooldownMs) return `cooldown after an attempt that ${state.lastAttemptOutcome}: ${Math.ceil((cfg.retryCooldownMs - since) / 1000)}s left`;
  }
  if (state.lastCompactionAt !== undefined && !overWindow) {
    const since = Date.now() - state.lastCompactionAt;
    if (since < cfg.cooldownMs) return `cooldown: ${Math.ceil((cfg.cooldownMs - since) / 1000)}s left`;
  }
  return undefined;
}

/** This session's plan, straight out of `.pi/plan/<session-id>.json`, for the summary to carry verbatim. */
function pinnedPlan(ctx: ExtensionContext): string | undefined {
  const sessionId = ctx.sessionManager.getSessionId();
  if (!planPath(ctx.cwd, sessionId)) return undefined;
  const read = readPlan(ctx.cwd, sessionId);
  if (!read.plan) return undefined;
  const block = renderPlanBlock(read.plan);
  return block.trim() ? block : undefined;
}

/* ------------------------------------------------------------------ extension */

export default function (pi: ExtensionAPI) {
  if (!compactionExperimentsEnabled()) {
    // Nothing is scheduled, so nothing is armed, gated, or written: the extension's log stays untouched and its
    // state file is not created, which is what makes "was this pod even trying" answerable from the switch alone.
    process.stderr.write(`${standDownLine("idle-compaction")}\n`);
    return;
  }
  const state: State = {
    cfg: { ...DEFAULT_CONFIG, problems: [] },
    forcedOff: false,
    lastCtx: undefined,
    timer: undefined,
    armedFor: undefined,
    deadline: undefined,
    compacting: false,
    startedAt: 0,
    gateHeld: false,
    gateDir: undefined,
    gateNote: "not claimed",
    gateWaitedMs: 0,
    gateStamp: false,
    piPathHold: false,
    piPathInFlight: false,
    piPathRenew: undefined,
    deadlineFiredAt: undefined,
    arrivalAbortAt: undefined,
    compactionHookAt: undefined,
    lastCompactionAt: undefined,
    lastAttemptAt: undefined,
    lastAttemptOutcome: undefined,
    lastBoxes: undefined,
    lastBoxError: undefined,
    headroomDefers: 0,
    entriesAtCompaction: undefined,
    stats: freshStats(),
    tally: freshTally(),
    lastPruneReport: { candidates: 0, tokens: 0 },
    configStamp: { path: "", readAt: undefined, mtimeMs: undefined },
    lastLoggedArmReason: undefined,
    gateEvidence: undefined,
  };

  /** `defaults` when this session read no config file, otherwise the file it read. Pod-local drift is the recurring
   *  failure in this fleet, so every arm line says where its numbers came from. */
  const cfgFrom = (): string =>
    state.configStamp.path && existsSync(state.configStamp.path) ? state.configStamp.path : "defaults";

  function clearTimer(): void {
    if (state.timer) clearTimeout(state.timer);
    state.timer = undefined;
    state.armedFor = undefined;
  }

  function clearDeadline(): void {
    if (state.deadline) clearTimeout(state.deadline);
    state.deadline = undefined;
  }

  /**
   * An arm refusal goes in the decision log, but only when the reason changes.
   *
   * A session that never compacts still has to leave evidence - the live run that first exercised this extension
   * settled eleven times under the floor and left an empty log, which reads exactly like a broken extension. Logging
   * every settle would be the other failure: the same line, over and over, pushing the interesting ones out of the
   * tail the log keeps.
   */
  function logArmRefusal(ctx: ExtensionContext, trigger: string, reason: string): void {
    if (state.lastLoggedArmReason === reason) return;
    state.lastLoggedArmReason = reason;
    record(ctx, "skip", { stage: "arm", trigger, reason });
  }

  /** Anything that means a turn is happening or about to happen. */
  function activity(ctx: ExtensionContext, what: string): void {
    state.lastCtx = ctx;
    if (state.timer) {
      debug(ctx, `arm cancelled (${state.armedFor}) by ${what}`);
      clearTimer();
    }
  }

  function arm(ctx: ExtensionContext, trigger: string, quietMs: number): void {
    state.lastCtx = ctx;
    if (!state.cfg.enabled || state.forcedOff) return;
    // Worth a visible refusal rather than a silent one: a settle during a compaction is the moment a user wonders
    // why nothing is happening.
    if (state.compacting) {
      state.stats.notArmed += 1;
      state.stats.lastNote = "not armed: a compaction is already in flight";
      debug(ctx, `arm refused (${trigger}): a compaction is already in flight`);
      logArmRefusal(ctx, trigger, "a compaction is already in flight");
      return;
    }
    // Already armed: keep the window that is already running rather than restarting it.
    if (state.timer) return;
    const blocked = blockReason(ctx, state, state.cfg);
    if (blocked) {
      state.stats.notArmed += 1;
      state.stats.lastNote = `not armed: ${blocked}`;
      debug(ctx, `arm refused (${trigger}): ${blocked}`);
      logArmRefusal(ctx, trigger, blocked);
      return;
    }
    const usage = usageOf(ctx);
    state.armedFor = trigger;
    state.stats.armed += 1;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      state.armedFor = undefined;
      fire(trigger, quietMs, false);
    }, quietMs);
    // Housekeeping must not hold an idle session open.
    state.timer.unref?.();
    debug(ctx, `armed ${quietMs}ms after ${trigger} at ${usage?.tokens ?? "?"} tokens (${(usage?.percent ?? 0).toFixed(1)}%)`);
  }

  function sessionIdOf(ctx: ExtensionContext): string {
    try {
      return ctx.sessionManager.getSessionId();
    } catch {
      return "unknown-session";
    }
  }

  /** Only a holder hands the gate back, and it stamps when it let go. */
  function handBackGate(note: string, outcome: string): void {
    const ctx = state.lastCtx;
    if (!ctx || !state.gateDir) return;
    if (state.gateHeld) {
      releaseGate(state.gateDir, sessionIdOf(ctx), basename(ctx.cwd), Date.now(), outcome);
      state.gateHeld = false;
    } else if (state.gateStamp) {
      // It never owned the lease, so it cannot release one; but a compaction just happened here, and peers
      // should space their next starts after it all the same.
      stampGate(state.gateDir, basename(ctx.cwd), Date.now(), outcome);
      state.gateStamp = false;
    } else {
      return;
    }
    state.gateWaitedMs = 0;
    state.gateNote = note;
    debug(ctx, `gate released (${note})`);
  }

  /**
   * Decide, then start. The decision includes whether either box can take the job right now, which is why that
   * check is not inside `startAttempt`: a session that defers on headroom must not have claimed the fleet lease
   * first, and a session whose provider is not rooter never waits on a network call at all.
   */
  function fire(trigger: string, quietMs: number, force: boolean, humanPresent = false): void {
    const ctx = state.lastCtx;
    if (!ctx) return;
    const cfg = state.cfg;
    // A person who asked now is not queued behind a read, and neither is a session that cannot ask.
    if (force || cfg.boxCheckMs <= 0 || !boxRootUrl(ctx.model)) {
      void startAttempt(ctx, trigger, quietMs, force, undefined, humanPresent);
      return;
    }
    void (async () => {
      const read = await readBackends(ctx, cfg.boxCheckMs);
      if (!read.ok) {
        if (state.lastBoxError !== read.error) {
          state.lastBoxError = read.error;
          record(ctx, "skip", { stage: "preflight", trigger, reason: `box read unavailable (${read.error}); running ungated` });
        }
        void startAttempt(ctx, trigger, quietMs, force, undefined, humanPresent);
        return;
      }
      state.lastBoxes = read.backends;
      const decision = boxDecision(read.backends);
      if (decision.proceed || force) {
        state.headroomDefers = 0;
        void startAttempt(ctx, trigger, quietMs, force, read.backends, humanPresent);
        return;
      }
      state.headroomDefers += 1;
      if (state.headroomDefers > cfg.boxMaxDefers) {
        state.headroomDefers = 0;
        state.stats.skipped += 1;
        state.stats.lastNote = `skipped: ${decision.reason}, and the boxes stayed full`;
        record(ctx, "skip", {
          stage: "preflight",
          trigger,
          reason: `${decision.reason}; gave up after ${cfg.boxMaxDefers} looks`,
          boxes: boxesStamp(read.backends),
          defers: cfg.boxMaxDefers,
        });
        return;
      }
      state.stats.skipped += 1;
      state.stats.lastNote = `deferred for box headroom: ${decision.reason}`;
      record(ctx, "skip", {
        stage: "preflight",
        trigger,
        reason: decision.reason,
        boxes: boxesStamp(read.backends),
        defer: state.headroomDefers,
      });
      debug(ctx, `pre-flight deferred (${decision.reason})`);
      // The same cancellable timer the gate wait uses, so a returning person always beats a queued compaction.
      state.timer = setTimeout(() => {
        state.timer = undefined;
        fire(trigger, quietMs, false);
      }, cfg.boxRetryMs);
      state.timer.unref?.();
    })();
  }

  function startAttempt(
    ctx: ExtensionContext,
    trigger: string,
    quietMs: number,
    force: boolean,
    boxes: BackendState[] | undefined,
    humanPresent = false,
  ): void {
    const blocked = blockReason(ctx, state, state.cfg, { force, humanPresent });
    if (blocked) {
      state.stats.skipped += 1;
      state.stats.lastNote = `skipped: ${blocked}`;
      record(ctx, "skip", { trigger, quietMs, reason: blocked });
      return;
    }

    const usage = usageOf(ctx);
    const tokensBefore = usage?.tokens ?? 0;
    // This attempt's own ceiling, scaled from its token count. Decided once, here, so the lease expiry, the watchdog
    // and the log line all name the same number: a lease that outlives its attempt is how a queue makes a neighbour
    // wait for something that already stopped.
    const attemptMs = attemptDeadlineMs(state.cfg, tokensBefore);

    // The gate is claimed here, at the moment of the decision, not when the quiet window opened: ten sessions
    // that armed in the same second must still end up summarising one at a time.
    if (state.gateDir && !state.gateHeld) {
      const claim = claimGate(
        state.gateDir,
        sessionIdOf(ctx),
        basename(ctx.cwd),
        attemptMs,
        state.cfg.spreadMs,
        Date.now(),
      );
      const askedNow = force || trigger.startsWith("command:") || trigger === "command";
      if (!claim.ok && askedNow) {
        // A person who asked now is not queued behind a peer. The claim failed, so this session does not hold
        // the lease and must not remove somebody else's; it only reports that it went ahead.
        record(ctx, "gate", { trigger, quietMs, action: "asked now", ...claim.held, dir: state.gateDir });
        state.gateNote = `went ahead while ${claim.held.heldBy} held the gate`;
        state.gateStamp = true;
      } else if (!claim.ok) {
        if (claim.ioError) {
          record(ctx, "gate", { trigger, error: claim.ioError, dir: state.gateDir });
          state.gateNote = `gate unavailable (${claim.ioError}); running ungated`;
        } else {
          state.stats.gateWaits += 1;
          state.gateWaitedMs += claim.held.waitMs;
          if (state.gateWaitedMs > state.cfg.gateMaxWaitMs) {
            state.stats.skipped += 1;
            state.stats.lastNote = `skipped: queueing for the gate passed ${Math.round(state.cfg.gateMaxWaitMs / 60000)} minutes`;
            record(ctx, "skip", {
              trigger,
              quietMs,
              reason: `gate held by ${claim.held.heldBy}; gave up after ${Math.round(state.gateWaitedMs / 1000)}s of queueing`,
              queuedMs: state.gateWaitedMs,
            });
            return;
          }
          state.gateNote = `waiting on ${claim.held.heldBy} for ${Math.round(claim.held.waitMs / 1000)}s`;
          state.stats.lastNote = `gate wait ${state.stats.gateWaits}: ${state.gateNote}`;
          record(ctx, "gate", { trigger, quietMs, ...claim.held, dir: state.gateDir });
          debug(ctx, `gate held by ${claim.held.heldBy} (${claim.held.heldMs}ms); waiting ${claim.held.waitMs}ms`);
          // The wait is cancellable by anything that means a turn is happening, which is the point: a
          // returning person always beats an idle compaction.
          state.timer = setTimeout(() => {
            state.timer = undefined;
            fire(trigger, quietMs, false);
          }, claim.held.waitMs);
          state.timer.unref?.();
          return;
        }
      } else {
        state.gateHeld = true;
        state.gateWaitedMs = 0;
        state.gateNote = "held";
        if (claim.tookOver) {
          // Worth reading back: this session started because it took over a lease nobody released.
          record(ctx, "gate", {
            trigger,
            quietMs,
            action: "took over",
            from: claim.tookOver.repo,
            heldForMs: claim.tookOver.heldMs,
            dir: state.gateDir,
          });
          debug(ctx, `took over a stale lease from ${claim.tookOver.repo} (held ${claim.tookOver.heldMs}ms)`);
        }
      }
    }

    const planBlock = state.cfg.pinPlan ? pinnedPlan(ctx) : undefined;
    const startedAt = Date.now();
    state.compacting = true;
    state.startedAt = startedAt;
    state.lastAttemptAt = startedAt;
    state.lastAttemptOutcome = "in flight";

    clearDeadline();
    state.deadline = setTimeout(() => {
      state.deadline = undefined;
      if (!state.compacting) return;
      state.stats.abortedAtDeadline += 1;
      state.deadlineFiredAt = Date.now();
      state.lastAttemptOutcome = "did not finish at its deadline";
      state.stats.lastNote = `aborted at the ${attemptMs}ms deadline`;
      state.stats.lastAt = new Date().toISOString();
      record(ctx, "deadline", { trigger, quietMs, deadlineMs: attemptMs, tokens: tokensBefore, elapsedMs: Date.now() - startedAt });
      try {
        // Pi's abort() cancels an in-flight compaction. The session keeps everything it had.
        ctx.abort();
      } catch (error) {
        debug(ctx, `abort failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, attemptMs);
    state.deadline.unref?.();

    record(ctx, "compact", {
      trigger,
      quietMs,
      // The ceiling this attempt actually ran under. Without it, a session that aborts at a deadline cannot tell
      // anybody which ceiling it hit - which is how one pod's five-hour experiment came back void.
      deadlineMs: attemptMs,
      deadlineCeilingMs: state.cfg.maxDeadlineMs,
      tokens: tokensBefore,
      percent: usage?.percent,
      cfgFrom: cfgFrom(),
      // The four numbers a drain read is judged against, on the line that was produced under them.
      cfg: cfgStamp(state.cfg),
      // Which boxes had headroom when this attempt was issued. Recorded because what the fleet has since been
      // blamed on is placement and queueing, and neither is judgeable afterwards without a snapshot taken at the
      // moment of the decision.
      ...(boxes && boxes.length ? { boxes: boxesStamp(boxes) } : {}),
      // Recorded when it is true, because it is the fact that explains a compaction that ran inside the cooldown:
      // the cooldown was bypassed on purpose, not missed.
      ...(usage?.tokens !== undefined && usage.tokens !== null && usage.contextWindow !== undefined && usage.tokens >= usage.contextWindow ? { overWindow: true } : {}),
      // The human-activity gate's own verdict, on the row that proves an attempt ran. `blockReason` reaches this
      // point only after the gate, so `gateEvidence` is always set here; a missing field would mean the gate was
      // bypassed, which is the thing pi-bot could not measure on 2026-11-30.
      ...(state.gateEvidence ?? {}),
      pinnedPlanChars: planBlock?.length ?? 0,
    });

    try {
      ctx.compact({
        customInstructions: idleCompactionInstructions(planBlock),
        onComplete: (result) => {
          const ms = Date.now() - startedAt;
          const after = result.estimatedTokensAfter;
          const freed = typeof after === "number" ? Math.max(0, tokensBefore - after) : 0;
          state.compacting = false;
          clearDeadline();
          handBackGate(`compacted in ${ms}ms`, "compacted");
          state.stats.fired += 1;
          state.stats.freedTokens += freed;
          state.stats.lastNote = `compacted ${tokensBefore} to ${after ?? "?"} tokens (freed ${freed}) in ${Math.round(ms / 1000)}s`;
          state.stats.lastAt = new Date().toISOString();
          state.lastCompactionAt = Date.now();
          state.lastAttemptOutcome = "completed";
          state.entriesAtCompaction = ctx.sessionManager.getBranch().length;
          ctx.ui.notify(`${MARK}: freed about ${freed} tokens in ${Math.round(ms / 1000)}s while idle; context now about ${after ?? "?"} tokens`, "info");
          record(ctx, "compacted", {
            trigger,
            ms,
            tokensBefore,
            tokensAfter: after,
            freed,
            summaryChars: result.summary.length,
            pinnedPlan: planBlock !== undefined,
          });
        },
        onError: (error) => {
          const ms = Date.now() - startedAt;
          state.compacting = false;
          clearDeadline();
          // Named by what actually killed it: our deadline, or Pi saying no. That distinction is what the shared
          // spacing stamp now carries too, and tonight it was the difference between a backend failure and a ceiling
          // that was simply too short.
          const diedAtOurCeiling = state.deadlineFiredAt !== undefined;
          state.deadlineFiredAt = undefined;
          const stoppedByArrival = state.arrivalAbortAt !== undefined;
          state.arrivalAbortAt = undefined;
          state.lastAttemptOutcome = diedAtOurCeiling
            ? "did not finish at its deadline"
            : stoppedByArrival
              ? "stopped because a turn arrived"
              : "stopped part way";
          handBackGate(
            `error after ${ms}ms`,
            diedAtOurCeiling ? "aborted at deadline" : stoppedByArrival ? "cancelled by an arriving turn" : "error",
          );
          // "Already compacted" and "Nothing to compact (session too small)" are Pi saying the work was
          // already done or there is none: a skip, not a fault worth a warning.
          const benign = /already compacted|too small|cancelled/i.test(error.message);
          state.stats[benign ? "skipped" : "failed"] += 1;
          state.stats.lastNote = benign ? `skipped: ${error.message}` : `failed after ${Math.round(ms / 1000)}s: ${error.message}`;
          state.stats.lastAt = new Date().toISOString();
          if (!benign) ctx.ui.notify(`${MARK}: ${error.message}`, "warning");
          record(ctx, benign ? "skip" : "failed", {
            trigger,
            ms,
            error: error.message,
            // `Compaction cancelled` is what Pi says when an abort lands, and it never says who asked for the abort.
            // Named here so a fleet review does not have to guess: on 2026-11-30 a 302 s startup attempt on pi-bot's
            // pod ended exactly this way, with the arriving turn recorded as nothing.
            cancelledBy: diedAtOurCeiling
              ? "this extension's deadline"
              : stoppedByArrival
                ? "a turn arriving"
                : "Pi or the model, not this extension",
          });
        },
      });
    } catch (error) {
      // A context invalidated by a reload throws instead of acting on the wrong session.
      state.compacting = false;
      clearDeadline();
      handBackGate("could not start", "could not start");
      state.lastAttemptOutcome = "could not start";
      state.stats.failed += 1;
      state.stats.lastNote = `could not start: ${error instanceof Error ? error.message : String(error)}`;
      debug(ctx, state.stats.lastNote);
    }
  }

  /* ---------------------------------------------------------------- stale tool output */

  interface Candidate {
    id: string;
    toolName: string;
    chars: number;
  }

  /**
   * Tool results a later turn almost certainly does not need.
   *
   * The rules, in the order they matter: keep the newest `pruneKeepRecentResults` whole, because that is the
   * working set; only touch text (an image somebody was looking at is not stale output); only touch ones big
   * enough that an edit entry is cheaper than what it saves; never touch one already edited.
   *
   * Measured over what Pi would actually send, which is not the whole session file. `getBranch()` is every entry
   * ever written; `buildContextEntries()` is the compaction-aware view Pi builds: the newest compaction entry,
   * everything from its `firstKeptEntryId` to that boundary, and everything after it. A tool result behind that
   * boundary is already out of the request, and counting it invents a saving - pi-bot's pod reported 405 candidates
   * and 409532 "tokens" reclaimable on an 83819-token window, which was the file rather than the reclaimable part.
   */
  function candidatesFor(ctx: ExtensionContext, cfg: RuntimeConfig): Candidate[] {
    const window = windowEntries(ctx);
    const alreadyEdited = new Set<string>();
    for (const entry of window) {
      if (entry.type === "context_edit") alreadyEdited.add((entry as { targetId: string }).targetId);
    }
    const out: Candidate[] = [];
    let seen = 0;
    for (let i = window.length - 1; i >= 0; i--) {
      const entry = window[i];
      if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
      seen += 1;
      if (seen <= cfg.pruneKeepRecentResults) continue;
      if (alreadyEdited.has(entry.id)) continue;
      const content = entry.message.content;
      if (!Array.isArray(content) || content.length === 0) continue;
      if (!content.every((block) => block.type === "text")) continue;
      const chars = content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
      if (chars < cfg.pruneMinChars) continue;
      out.push({ id: entry.id, toolName: entry.message.toolName || "tool", chars });
    }
    return out;
  }

  /** The entries a reclaim could reach, and the size of the file they sit in, so a reader never confuses the two. */
  function windowEntries(ctx: ExtensionContext): SessionEntry[] {
    const manager = ctx.sessionManager as { buildContextEntries?: () => SessionEntry[]; getBranch: () => SessionEntry[] };
    try {
      return manager.buildContextEntries ? manager.buildContextEntries() : manager.getBranch();
    } catch {
      return manager.getBranch();
    }
  }

  /** Short, and honest about what it replaced: the point of the stub is that the reader can get the real thing back. */
  function stubFor(candidate: Candidate, at: string): string {
    return `[${MARK} ${at}: ${candidate.toolName} output dropped from context, about ${Math.round(candidate.chars / 1000)}k characters. It was reported, read and acted on earlier in this session; re-run the command or read the file again if the detail is needed.]`;
  }

  /* ------------------------------------------------------------------ lifecycle */

  pi.on("session_start", (event, ctx) => {
    // Read the flag when a session starts rather than at load: a reload re-reads it, and `enabled` then means
    // the same thing on the second session as on the first.
    state.forcedOff = pi.getFlag("idle-compaction-off") === true;
    state.cfg = readConfig(ctx);
    state.configStamp = { path: configPath(ctx), readAt: new Date().toISOString(), mtimeMs: configMtimeMs(configPath(ctx)) };
    // A new session may be starting because a deploy restarted the pod, i.e. at the same instant as every other
    // session in the fleet. The gate is re-resolved here rather than at load so `IDLE_COMPACTION_GATE_DIR` and a
    // changed cwd both take effect on reload.
    state.gateDir = gateDir(ctx.cwd);
    state.gateHeld = false;
    state.gateNote = "not claimed";
    state.gateWaitedMs = 0;
    state.gateStamp = false;
    clearTimer();
    clearDeadline();
    state.compacting = false;
    state.lastCtx = ctx;
    // A resumed session is the moment being described: sitting down with the context already near the ceiling.
    // Arm the ordinary quiet window rather than compacting on the spot, so the work happens when he is not
    // about to type, and does not happen at all when he is.
    // One line per session start saying who this pod is: which build it loaded, which config it read, where the gate
    // is. It goes *before* the arm, because arming decides and can log a refusal on the spot, and a reader should
    // meet the pod before they meet its first decision. Before this, a restart was only detectable as a side effect
    // of something else happening, and a pod that never compacts reported nothing at all.
    const boot = latestRequestCatalyst(ctx.sessionManager.getBranch());
    record(ctx, "start", {
      trigger: `session_start:${event.reason}`,
      // What opened this session's newest entry at the moment of boot, so a later refusal or pass has a baseline
      // that was read at boot rather than reconstructed afterwards.
      bootCatalyst: boot.catalyst,
      bootCatalystBasis: boot.basis,
      cfgFrom: cfgFrom(),
      gateDir: state.gateDir ?? "none",
      cfg: cfgStamp(state.cfg),
      // Whether this pod can even ask, said once at the moment it starts rather than discovered when an attempt
      // silently skips the read. A pod whose model carries no rooter base url runs blind, and that is worth knowing
      // before somebody reads its aborts.
      ...(boxRootUrl(ctx.model)
        ? { boxRoot: boxRootUrl(ctx.model) }
        : { boxRoot: `inactive (${state.cfg.boxCheckMs <= 0 ? "switched off" : "model carries no rooter base url"})` }),
      ...(envOverrides().length ? { cfgEnv: envOverrides() } : {}),
      ...(state.cfg.problems.length ? { problems: state.cfg.problems } : {}),
    });
    arm(ctx, `session_start:${event.reason}`, state.cfg.quietMs);
    debug(
      ctx,
      `start: enabled=${state.cfg.enabled && !state.forcedOff} quiet=${state.cfg.quietMs}ms urgent=${state.cfg.urgentQuietMs}ms@${state.cfg.urgentPercent}% soft=${state.cfg.softPercent}% deadline=${state.cfg.deadlineMs}ms rate=${state.cfg.rateTokensPerSecond}tok/s maxDeadline=${state.cfg.maxDeadlineMs}ms cooldown=${state.cfg.cooldownMs}ms retry=${state.cfg.retryCooldownMs}ms box=${state.cfg.boxCheckMs}ms/${state.cfg.boxRetryMs}ms x${state.cfg.boxMaxDefers} prune=${state.cfg.prune}` +
        (state.cfg.problems.length ? ` problems: ${state.cfg.problems.join(", ")}` : ""),
    );
  });

  /**
   * A turn arriving beats a summarisation already running.
   *
   * A queued message can already refuse an attempt (`a message is queued`) and a wait in the shared gate is already
   * cancelled by activity, but an attempt that had started used to run whatever happened. Measured 2026-11-30 on
   * pi-bot's pod: a `session_start:startup` attempt burned 302 s on a 90,688 token context and the person who
   * arrived mid-run was logged as nothing - the row said `Compaction cancelled`, which names Pi's abort and not who
   * asked for it. Pi keeps everything the session had before a summarisation when one is aborted, so cancelling
   * costs the summarisation's own tokens (which the deadline was going to spend anyway) and hands the gate back
   * minutes earlier. Wired to the events that can only mean something arriving at this session from outside: a person
   * typing (`ui_prompt_start`), a person in the terminal (`user_bash`), and a turn beginning (`before_agent_start`,
   * `agent_start`) which is how a queued chat or relay delivery lands. Deliberately not `turn_start`/`message_end`/
   * `tool_result`: pi-bot probed a live Pi `compact()` on 2026-11-30 and those three fired zero times during it - Pi
   * does not run a summarisation as a turn - so the events I am aborting on are not the ones Pi emits itself.
   */
  function abortForArrival(ctx: ExtensionContext, what: string): void {
    if (!state.compacting || state.piPathInFlight) return;
    state.arrivalAbortAt = Date.now();
    debug(ctx, `arriving turn (${what}) stops the idle compaction in flight`);
    try {
      ctx.abort();
    } catch (error) {
      debug(ctx, `abort on arrival failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  pi.on("before_agent_start", (event: BeforeAgentStartEvent, ctx) => {
    activity(ctx, event.type);
    abortForArrival(ctx, event.type);
  });
  pi.on("agent_start", (_event, ctx) => {
    activity(ctx, "agent_start");
    abortForArrival(ctx, "agent_start");
  });
  pi.on("turn_start", (event: TurnStartEvent, ctx) => activity(ctx, event.type));
  pi.on("tool_result", (event: ToolResultEvent, ctx) => activity(ctx, event.type));
  pi.on("message_end", (event: MessageEndEvent, ctx) => activity(ctx, event.type));
  pi.on("user_bash", (event: UserBashEvent, ctx) => {
    activity(ctx, event.type);
    abortForArrival(ctx, event.type);
  });
  pi.on("ui_prompt_start", (event: UIPromptStartEvent, ctx) => {
    activity(ctx, event.type);
    abortForArrival(ctx, event.type);
  });

  pi.on("agent_settled", (event: AgentSettledEvent, ctx) => {
    state.lastCtx = ctx;
    // An aborted run is a human interrupting: the next thing they do is the next thing the session does.
    if (event.aborted) {
      clearTimer();
      return;
    }
    const usage = usageOf(ctx);
    const urgent = usage !== undefined && usage.tokens !== null && usage.percent !== null && usage.percent >= state.cfg.urgentPercent;
    arm(ctx, `agent_settled${urgent ? ":urgent" : ""}`, urgent ? state.cfg.urgentQuietMs : state.cfg.quietMs);
  });

  /**
   * A compaction is starting, whoever asked for it. No decision is taken about *whether* it runs - the guard for
   * Pi's own path is `compaction-summary-guard.ts`, and this extension's own path already has its ceiling.
   *
   * Two things happen. The start stamp makes Pi's duration computable, because Pi's completion event carries none:
   * the volume logged 12 threshold summarisations on 2026-11-26 and every one reported no duration at all, so the
   * fleet has never measured how long its biggest summarisations take. And the gate is held on that path's behalf,
   * so the idle attempts on every other pod queue behind it instead of queueing for nobody.
   *
   * Cancelling Pi's compaction is available (`SessionBeforeCompactResult.cancel`) and is deliberately never used.
   * Pi fires this path at 87.5% of the window, and again on overflow at any input size above it; refusing either
   * leaves a session that has already spent its window, and the next prompt pays for that. The measured harm in
   * this fleet came from starved attempts, never from a summarisation that was refused. Hold, renew, hand back.
   */
  pi.on("session_before_compact", (event, ctx) => {
    state.compactionHookAt = Date.now();
    state.lastCtx = ctx;
    // Our own attempt already owns its deadline, its lease and its completion bookkeeping; this event fires for it
    // too, because `ctx.compact()` enters through Pi's manual path.
    if (state.compacting) return undefined;
    // Pi has taken this session's summarisation. The idle attempt stands aside until it reports back, and the
    // renewal bound below is what guarantees "until" is finite even if it never reports back at all.
    state.piPathInFlight = true;
    // Our own attempt already holds the gate when it is mid-flight, and holding it twice would only confuse the
    // release: the one `handBackGate` would let go of is the one the attempt took at claim time.
    if (state.gateHeld || !state.gateDir) return undefined;
    const repo = basename(ctx.cwd);
    const hold = holdGateForPiPath(state.gateDir, sessionIdOf(ctx), repo, state.cfg.deadlineMs, Date.now());
    if (hold.ok) {
      state.gateHeld = true;
      state.piPathHold = true;
      state.gateNote = `held for Pi's own ${event.reason} compaction`;
      state.piPathRenew = setInterval(() => {
        // Renewing forever is its own failure mode: a Pi-path summarisation that never reports back would keep
        // pushing a lease nobody can release, and every idle session in the fleet would queue behind it.
        const age = Date.now() - (state.compactionHookAt ?? Date.now());
        const maxHoldMs = Math.max(PI_PATH_HOLD_MAX_MS, state.cfg.deadlineMs * 2);
        if (age > maxHoldMs) {
          stopPiPathHold();
          handBackGate(
            `Pi's compaction held the gate ${Math.round(age / 1000)}s with no completion`,
            "Pi hold expired",
          );
          record(ctx, "gate", {
            action: "released because Pi's compaction never reported back",
            heldMs: age,
            maxHoldMs,
            ...(state.gateDir ? { dir: state.gateDir } : {}),
          });
          return;
        }
        const stillOurs =
          state.gateDir !== undefined &&
          renewPiPathHold(state.gateDir, sessionIdOf(ctx), repo, state.cfg.deadlineMs, Date.now());
        if (!stillOurs) stopPiPathHold();
      }, GATE_POLL_MS);
      state.piPathRenew.unref?.();
      record(ctx, "gate", { action: "held for Pi's own compaction", trigger: `pi:${event.reason}`, repo, dir: state.gateDir });
      debug(ctx, `gate held for Pi's own ${event.reason} compaction; peers queue behind it`);
    } else if (hold.ioError) {
      record(ctx, "gate", { action: "Pi compacting ungated", error: hold.ioError, trigger: `pi:${event.reason}`, dir: state.gateDir });
    } else {
      // Pi's summarisation runs beside another pod's held lease, and that is recorded rather than smoothed over:
      // it is the contention a reader would otherwise have to infer from two pods' deadline aborts.
      record(ctx, "gate", {
        action: "Pi compacting while the gate is held elsewhere",
        heldBy: hold.heldBy,
        trigger: `pi:${event.reason}`,
        dir: state.gateDir,
      });
      debug(ctx, `Pi compacting on its own while ${hold.heldBy} holds the gate`);
    }
    return undefined;
  });

  function stopPiPathHold(): void {
    if (state.piPathRenew) clearInterval(state.piPathRenew);
    state.piPathRenew = undefined;
    state.piPathHold = false;
    state.piPathInFlight = false;
  }

  /**
   * A compaction that never completed. On Pi's path this is where a held gate is let go early: a summarisation
   * that died must not leave the rest of the fleet waiting out a TTL it has no evidence about.
   */
  pi.on("session_compact_failed", (event, ctx) => {
    state.lastCtx = ctx;
    // Cleared before the hold check: a failed compaction that never managed to hold the gate still has to stop
    // this session standing aside for it, or the stand-aside becomes a permanent refusal to compact.
    state.piPathInFlight = false;
    if (!state.piPathHold) return undefined;
    stopPiPathHold();
    const outcome = `Pi ${event.reason} ${event.aborted ? "aborted" : "failed"}`;
    handBackGate(`Pi's own compaction ${event.aborted ? "was aborted" : "failed"}`, outcome);
    record(ctx, "gate", {
      action: "released after Pi's compaction did not complete",
      trigger: `pi:${event.reason}`,
      aborted: event.aborted,
      outcome,
      ...(event.errorMessage ? { error: event.errorMessage } : {}),
      ...(state.gateDir ? { dir: state.gateDir } : {}),
    });
    return undefined;
  });

  pi.on("session_compact", (event, ctx) => {
    // A compaction Pi started itself counts against the cooldown too, and is the evidence that the idle path
    // did not get there first.
    state.lastCompactionAt = Date.now();
    const usage = usageOf(ctx);
    const after = usage && typeof usage.tokens === "number" ? usage.tokens : undefined;
    state.entriesAtCompaction = ctx.sessionManager.getBranch().length;
    if (!state.compacting) {
      const ms = state.compactionHookAt ? Date.now() - state.compactionHookAt : undefined;
      state.compactionHookAt = undefined;
      state.piPathInFlight = false;
      record(ctx, "compacted", {
        trigger: `pi:${event.reason}`,
        tokensBefore: event.compactionEntry.tokensBefore,
        summaryChars: event.compactionEntry.summary.length,
        // Named `tailMs`, not `ms`, because it is not the summarisation's duration. `compaction-summary-guard.ts`
        // loads before this extension and does the summarising inside its own `session_before_compact` handler,
        // returning the result to Pi, so by the time *this* handler's stamp is taken the work is done and what is
        // measured is the tail: 40-92 ms on 2026-11-27, against 132-239 s for the idle path's genuine `ms`.
        ...(ms === undefined ? {} : { tailMs: ms, tailMsSource: "this handler's stamp to session_compact; the summarisation ran in an earlier handler" }),
        // Pi's completion event carries no landing size (`CompactionEntry` has `tokensBefore` only), so this is this
        // session's own estimate taken at completion, labelled as such rather than passed off as Pi's number.
        ...(after === undefined ? {} : { tokensAfter: after, tokensAfterSource: "getContextUsage at session_compact", freed: Math.max(0, event.compactionEntry.tokensBefore - after) }),
      });
      debug(ctx, `Pi compacted on its own (${event.reason}${ms === undefined ? "" : `, ${ms}ms tail`}); the idle path did not get there first`);
      // The hold taken at `session_before_compact` is released here, and the spacing stamp says *which* path ran,
      // so a reader of the shared directory can tell a gated idle completion from a Pi threshold completion.
      stopPiPathHold();
      handBackGate(
        `Pi compacted on its own${ms === undefined ? "" : ` in ${ms}ms`}`,
        `Pi ${event.reason} completion`,
      );
    }
  });

  /**
   * Which config this session is running on, and whether the file has moved since it was read.
   *
   * The fleet proved why this line is needed: pi-bot wrote `deadlineMs: 600000` into its own config file at 17:29,
   * watched an attempt abort at 17:39 with the 120 s default, and could only prove afterwards, by reading the
   * source, that the edit had never been read. Saying "defaults" is not enough when a person is mid-experiment.
   */
  function describeConfig(ctx: ExtensionContext): string {
    const path = state.configStamp.path;
    const shown = path.startsWith(ctx.cwd) ? path.slice(ctx.cwd.length + 1) : path;
    const written = state.configStamp.mtimeMs;
    if (written === undefined) return `config: ${shown} does not exist; this session runs on the built-in defaults`;
    const at = (ms: number) => new Date(ms).toISOString().slice(11, 19);
    const now = configMtimeMs(path);
    const changed = now !== undefined && now > written;
    return `config: ${shown}, read at session start (${at(written)})${
      state.configStamp.readAt ? ` this session read it at ${state.configStamp.readAt.slice(11, 19)}` : ""
    }${changed ? ` - and the file was written again at ${at(now)}: those values are NOT applied to this session, reload to apply them` : ""}`;
  }

  /** The shared gate as the fleet sees it, read from disk rather than remembered. */
  function describeGate(): string {
    if (!state.gateDir) return "fleet gate: off (IDLE_COMPACTION_GATE=off); this session compacts ungated";
    const now = Date.now();
    const lease = gateLease(state.gateDir, now);
    const spacing = gateSpacing(state.gateDir);
    const parts: string[] = [];
    if (state.gateHeld) parts.push("held by this session");
    else if (lease) parts.push(`held by ${lease.repo} for ${Math.round((now - lease.startedAt) / 1000)}s`);
    else parts.push("free");
    if (!state.gateHeld && spacing) {
      const left = spacing.at + state.cfg.spreadMs - now;
      parts.push(left > 0 ? `next start allowed in ${Math.round(left / 1000)}s (after ${spacing.repo})` : `spacing clear`);
    }
    parts.push(`spread ${state.cfg.spreadMs / 1000}s`);
    if (state.stats.gateWaits) parts.push(`waited ${state.stats.gateWaits}x`);
    return `fleet gate (${state.gateDir}): ${parts.join(" · ")}`;
  }

  pi.on("session_shutdown", (event, ctx) => {
    clearTimer();
    clearDeadline();
    stopPiPathHold();
    // A pod killed mid-compaction would otherwise leave the fleet waiting on a lease nobody can release.
    // The TTL is the backstop; this is the prompt one.
    handBackGate("session shutdown", "session shutdown");
    // Recorded, not just debugged, because a reload is otherwise invisible in the log: the observable people look
    // for is the *next* session's `trigger:"session_start:reload"`, and that only proves a reload happened if this
    // line is there to show where the old session ended.
    record(ctx, "session-shutdown", {
      reason: event.reason,
      gate: state.gateNote,
      ...(event.targetSessionFile ? { targetSessionFile: event.targetSessionFile } : {}),
      armed: state.armedFor,
    });
    const s = state.stats;
    debug(
      ctx,
      `shutdown: armed=${s.armed} notArmed=${s.notArmed} fired=${s.fired} skipped=${s.skipped} failed=${s.failed} deadlineAborts=${s.abortedAtDeadline} freed=${s.freedTokens} pruneCandidates=${state.tally.candidates} pruneApplied=${state.tally.applied}`,
    );
  });

  /**
   * A warm prefix is about to be replaced, so do not keep paying to hold it. Inert for models that declare no
   * cache lifetime - which is every model in this fleet - and the whole point of it is the day a session runs
   * on a cache-aware provider.
   */
  pi.on("cache_warming_decision", () => (state.compacting ? { action: "stop" as const } : undefined));

  /**
   * The stale-tool-output pass. `report` (the default) only counts. `on` writes `context_edit` replacements,
   * which Pi counts in its own idea of how full the context is, so the saving is real rather than a view that
   * has to be re-created on every request.
   */
  pi.on("agent_before_settle", (event: AgentBeforeSettleEvent, ctx): AgentBeforeSettleEventResult | undefined => {
    state.lastCtx = ctx;
    const cfg = state.cfg;
    if (!cfg.enabled || state.forcedOff || cfg.prune === "off") return undefined;

    const candidates = candidatesFor(ctx, cfg);
    if (candidates.length === 0) return undefined;

    const reclaimable = candidates.reduce((sum, candidate) => sum + tokensFromChars(candidate.chars), 0);
    state.tally.candidates += candidates.length;
    state.tally.candidateTokens += reclaimable;
    state.lastPruneReport = { candidates: candidates.length, tokens: reclaimable };

    if (cfg.prune === "report") {
      record(ctx, "prune-report", {
        candidates: candidates.length,
        tokens: reclaimable,
        largestChars: candidates[0]?.chars ?? 0,
        // Both counts, because the difference is the whole point of the label.
        contextEntries: windowEntries(ctx).length,
        sessionEntries: ctx.sessionManager.getBranch().length,
      });
      debug(ctx, `prune report: ${candidates.length} stale tool results in the context Pi would send, about ${reclaimable} tokens reclaimable`);
      return undefined;
    }

    const at = new Date().toISOString().slice(0, 16).replace("T", " ");
    const chosen = candidates.slice(0, cfg.pruneMaxPerBoundary);
    const drafts: SessionBoundaryDraft[] = chosen.map((candidate): ContextEditEntryDraft => ({
      type: "context_edit",
      targetId: candidate.id,
      // A replacement, never `null`: the tool call keeps a result, so the pairing Pi warns about survives.
      replacement: { content: [{ type: "text", text: stubFor(candidate, at) }] },
    }));
    const stubChars = chosen.reduce((sum, candidate) => sum + stubFor(candidate, at).length, 0);
    state.tally.applied += drafts.length;
    state.tally.reclaimedTokens += Math.max(0, tokensFromChars(chosen.reduce((sum, candidate) => sum + candidate.chars, 0) - stubChars));
    record(ctx, "prune-apply", { applied: drafts.length, candidates: candidates.length, tokens: state.tally.reclaimedTokens });
    debug(ctx, `prune applied: ${drafts.length} of ${candidates.length} stale tool results`);
    return { entries: [...event.entries, ...drafts] };
  });

  /* ------------------------------------------------------------------ surface */

  pi.registerFlag("idle-compaction-off", {
    description: "Do not compact this session while it is idle (Pi's own threshold compaction still applies)",
    type: "boolean",
    default: false,
  });

  pi.registerCommand("idle-compact", {
    description: "Idle compaction: status, switch it on or off, measure stale tool output, or do one now",
    handler: async (args, ctx) => {
      state.lastCtx = ctx;
      const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const path = configPath(ctx);

      if (sub === "on" || sub === "off" || sub === "dry-run") {
        state.cfg = { ...state.cfg, enabled: sub !== "off", prune: sub === "dry-run" ? "report" : state.cfg.prune };
        const written = writeConfig(ctx, state.cfg);
        clearTimer();
        const meaning = sub === "off" ? "off (Pi's own threshold compaction still applies)" : sub === "on" ? "on" : "dry-run: measure stale tool output, touch nothing";
        ctx.ui.notify(`${MARK}: ${meaning} for this repository (${written})`, "info");
        record(ctx, "config", { set: sub });
        return;
      }

      if (sub === "prune") {
        const mode = rest[0];
        if (mode !== "off" && mode !== "report" && mode !== "on") {
          ctx.ui.notify(`${MARK}: /idle-compact prune <off|report|on> - report counts stale tool output, on replaces it with a stub`, "info");
          return;
        }
        state.cfg = { ...state.cfg, prune: mode };
        const written = writeConfig(ctx, state.cfg);
        ctx.ui.notify(`${MARK}: stale tool output set to ${mode} (${written})`, "info");
        record(ctx, "config", { prune: mode });
        return;
      }

      if (sub === "run") {
        const force = rest.includes("--force");
        // Typing the command is the human activity the gate asks about, so it is not refused by its own absence.
        const blocked = blockReason(ctx, state, state.cfg, { force, humanPresent: true });
        if (blocked) {
          ctx.ui.notify(`${MARK}: would not compact right now: ${blocked}. Force it with "run --force"`, "info");
          return;
        }
        clearTimer();
        const forcedAgainst = force ? blockReason(ctx, state, state.cfg, { force: false, humanPresent: true }) : undefined;
        fire(forcedAgainst ? `command:forced-against-${forcedAgainst}` : "command", 0, force, true);
        return;
      }

      const usage = usageOf(ctx);
      const cfg = state.cfg;
      const s = state.stats;
      const planBlock = pinnedPlan(ctx);
      /*
       * Two lines this readout used to get wrong, both caught in a live run rather than in a test.
       *
       * Pi has no measurement for `getContextUsage()` right after a compaction - it re-measures on the next turn -
       * and the readout printed `context ? of 131072 (?%)`, which looks like a broken extension rather than an
       * answer of "not measured yet". And the plan line said `yes, from .pi/plan/<session-id>.json` for a session
       * that had no plan file at all, one line above its own decision log recording `pinnedPlanChars: 0`.
       */
      const contextLine = !usage
        ? "context usage unknown: no context window known for this model"
        : usage.tokens === null || usage.percent === null
          ? "context usage not measured yet: Pi re-measures on the next turn, which right after a compaction is exactly when it is asked"
          : `context ${usage.tokens} of ${usage.contextWindow} (${usage.percent.toFixed(1)}%)`;
      const planLine = !cfg.pinPlan
        ? "plan pinned in the summary: off"
        : planBlock
          ? `plan pinned in the summary: yes, ${planBlock.length} chars from .pi/plan/${ctx.sessionManager.getSessionId()}.json`
          : "plan pinned in the summary: on, but nothing to pin - this session has no plan file";
      const lines = [
        `${MARK}: ${cfg.enabled && !state.forcedOff ? "on" : "off"}${state.forcedOff ? " (--idle-compaction-off)" : ""}`,
        `${contextLine} · floor ${cfg.softPercent}% · quiet ${cfg.quietMs / 1000}s · urgent ${cfg.urgentQuietMs / 1000}s at ${cfg.urgentPercent}% · deadline ${cfg.deadlineMs / 1000}s · cooldown ${Math.round(cfg.cooldownMs / 1000)}s · this session's ceiling ${attemptDeadlineMs(cfg, usage?.tokens ?? 0) / 1000}s at ${cfg.rateTokensPerSecond} tok/s` +
        // The human bar belongs on the same line as the quiet one: "quiet 120s" alone reads as "it waits two minutes
        // for a person", and since 2026-11-29 it does not arm at all unless a person spoke within this window.
        ` · a human turn within ${cfg.humanActivityMs > 0 ? `${Math.round(cfg.humanActivityMs / 60000)} min` : "no limit (gate off)"}` +
        (state.lastBoxes && state.lastBoxes.length
          ? ` · boxes ${boxesStamp(state.lastBoxes).join(" ")}${state.headroomDefers ? ` (deferred ${state.headroomDefers}x for headroom)` : ""}`
          : "") +
          (state.lastAttemptOutcome && state.lastAttemptOutcome !== "completed" ? ` · last attempt ${state.lastAttemptOutcome}` : ""),
        `armed ${s.armed} · not armed ${s.notArmed} · compacted ${s.fired} · skipped ${s.skipped} · failed ${s.failed} · deadline aborts ${s.abortedAtDeadline} · freed ${s.freedTokens} tokens`,
        `last: ${s.lastNote}${s.lastAt ? ` at ${s.lastAt}` : ""}`,
        `stale tool output (${cfg.prune}): ${state.lastPruneReport.candidates} candidates, about ${state.lastPruneReport.tokens} tokens reclaimable in the context Pi would send now, ${state.tally.applied} replaced this session · newest ${cfg.pruneKeepRecentResults} results kept whole, ${cfg.pruneMinChars} char floor`,
        planLine,
        describeConfig(ctx),
      ];
      if (state.compacting) {
        lines.push(`a compaction started ${Math.round((Date.now() - state.startedAt) / 1000)}s ago; deadline in ${Math.max(0, Math.round((state.startedAt + cfg.deadlineMs - Date.now()) / 1000))}s`);
      }
      if (state.armedFor) lines.push(`quiet timer armed ${cfg.quietMs / 1000}s after ${state.armedFor}`);
      lines.push(describeGate());
      if (cfg.problems.length) lines.push(`config problems: ${cfg.problems.join(", ")}`);
      lines.push(`decisions: ${logPath(ctx)}`);
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  if (pi.getFlag("idle-compaction-off") === true) state.forcedOff = true;
}