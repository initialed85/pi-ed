# Pi 1.7.0: an idle cache warm is discarded before `cache_warming_decision` is ever dispatched

Asked by the `initialed85` fleet (17 Pi pods, counted from the `slopyphus` manifests on 2026-11-30; every pod
loads the `pi-ed`, `pi-team-room` and `rooter` packages; models are routed through our own proxy,
`rooter/auto`, an OpenAI-compatible provider declared in `models.json` with `promptCache`).

Field artifacts, spelled out because a glob will not find them - this document lives five levels into our repo,
so `ls /workspace/*/UPSTREAM.md` and `/workspace/*/docs/*.md` both return nothing:

- `/workspace/pi-ed/hack/cache-warm-trace/UPSTREAM.md` (this document)
- `/workspace/pi-ed/hack/cache-warm-trace/trace.mjs` (the instrumented harness that produced the traces below)
- `/workspace/pi-ed/hack/cache-warm-trace/writer-proof-2026-11-30.jsonl` (51 decision rows our own test suite
  wrote on 2026-11-30, copied out of its temp dirs before a restart cleared them: they prove the handler and the
  writer, not that Pi dispatches the ask)

## What we expect

With `cacheWarming: "idle"` (Pi's default) and a model that declares `promptCache`, a session that goes
quiet should send a warm request before the provider's prompt-cache entry expires, and an extension should
get to answer that ask through `cache_warming_decision`.

## What happens instead

The armed run is thrown away before the ask exists.

`refresh()` validates the run first and dispatches the hook second (`cache-warmer.js:147-151`, then the
`decide()` call at `:154-166`). The validation is `run.isCurrent()`, the closure built by
`cacheContextIsCurrent` (`sdk.js:213-222`), which compares the message array captured at request time
against live `agent.state.messages` at timer time by **object identity**:

```js
messages.length <= currentMessages.length &&
messages.every((message, index) => currentMessages[index] === message);
```

What is being compared is a message array that Pi itself reassigns. A `custom`-role message that was in the
captured array comes back at timer time as a **different object built from the same stored entry** - same array
length, same roles in the same order. `isCurrent()` returns false, `validateRun` calls
`stop("conversation context changed")` (`cache-warmer.js:204-212`), `refresh()` returns, and
`cache_warming_decision` is never dispatched. No extension ever sees the ask, so nothing can veto it, allow it,
or log it. The next section traces why the objects change.

The comment directly above the other guard (`sdk.js:262-268`) says "top-level object identity is not a
valid cache key" - and the guard two lines above it compares exactly that.

## The mechanism, traced to the line

The comparison is not the fragile part. The array it compares is reassigned wholesale by Pi, and only some
entry types survive that reassignment.

`sessionEntryToContextMessages` (`session-manager.js:166-190`) returns the **stored object** for a `message`
entry (`return [message]`, `:177`), contributes **nothing** for a `custom` entry (`return []`, `:190`), and
**constructs a new object** for every other context-bearing entry:
`createCustomMessage(...)` for `custom_message` (`:179-183`), `createBranchSummaryMessage(...)` for
`branch_summary`, `createCompactionSummaryMessage(...)` for `compaction` (`:184-189`).
`_refreshFinalizedContext()` (`agent-session.js:629-636`) ends with `this.agent.state.messages =
projection.messages` (`:635`).

After a refresh, ordinary messages still match by identity and every custom, branch-summary and compaction
message is a different object. That is exactly what the trace below prints: `firstDiffIndex=2`, index 2 being
the `custom`-role message, with `system`, `user` and `assistant` matching. Hence the rule the warm has to
survive, and it is a conjunction:

1. something reassigns `agent.state.messages` after the request that armed the run, and
2. the captured array already contains at least one `custom_message`, `branch_summary` or `compaction`
   message.

Condition 2 is not exotic here. The live pi-ed session branch carries 26,987 entries - 461 `custom_message`,
126 `compaction`, 68 `context_edit` - and the newest 400 entries of that branch, which is roughly the context a
real armed run would have captured, hold 14 `custom_message` and 3 `compaction`.

Which calls the refresh is the question an extension author needs, and the obvious answer is wrong.
`ctx.appendEntry(...)` (`agent-session.js:2889-2895`) writes a `custom` entry, which contributes no message to
the array (`session-manager.js:190`) and does not refresh it: the audit trails five of our extensions keep are
invisible to `isCurrent()`, exactly as the predicate's tolerance of growth suggests. The sites that do
reassign the array are these:

| site | trigger |
|---|---|
| `_appendCustomMessage` (`:1994-1998`) | **`pi.sendMessage({ customType, ... })`** - any injected custom message |
| `_commitBoundaryDrafts` (`:694-696`) | an extension returned boundary drafts at a boundary event |
| `_omitRecoveryAttempt` (`:902-933`) | Pi's own: a failed attempt and its tool results, after an error |
| `refreshContext()` (`:1098-1099`) | an extension asked for a context refresh |
| `compact` / `_runAutoCompaction` (`:2335`, `:2626`) | compaction |
| `recordBashResult` / `_flushPendingBashMessages` (`:3293`, `:3336`) | background bash results landing |
| `navigateTree` (`:3371`) | tree navigation |

The injectors in this fleet are `pi-ed/extensions/auto-resume.ts:664` (an armed resume's prompt),
`pi-ed/extensions/schedule.ts:1589` (the prompt a fired job injects) and `pi-team-room/extension.ts:1323` (a
peer wake). None of them is a log line that can quietly be removed: each is a message a session injects
because it has to be seen by the model, which is what makes a scheduled job or a peer message work at all.
That is what makes question 3 the one worth answering. Which of the three produced the `custom`-role message
at index 2 of the trace is not recorded by the trace itself - it prints roles, not custom types - so the
injector is named as a class here, not as a specific extension.

One matrix row below is not yet re-read against this rule and is marked rather than claimed: `pi-ed` alone
dispatched, which under the conjunction above means the array captured in that scratch run held no custom,
branch-summary or compaction message at capture time. That prediction has not been checked.

## Traces

Both from `hack/cache-warm-trace/trace.mjs` in this repo: Pi 1.7.0 copied to a scratch directory with
`console.error` added to `core/cache-warmer.js` and `core/sdk.js`, one prompt over `--mode rpc`,
`cacheWarming: "idle"`, `promptCache.short: 60` so the ask schedules at 50 s, 70 s of quiet, no
compaction, no restart.

No packages installed - the ask is reached:

```text
[warm] start mode=idle isCurrent=true model=auto
[warm] schedule fire_in_ms=50000 delayMs=50000 ttlMs=60000 phase=streaming
[warm] agent settled
[warm] refresh entered
[warm] identity model_match=true captured=3 [system,user,assistant] current=3 [system,user,assistant] firstDiffIndex=-1
[warm] validateRun reason=none phase=idle delayMs=50000 ttlMs=60000
[warm] validateRun reason=none phase=idle delayMs=50000 ttlMs=60000
[warm] stop cache economics unavailable
```

The three packages every pod runs - the ask is discarded:

```text
[warm] start mode=idle isCurrent=true model=auto
[warm] schedule fire_in_ms=50000 delayMs=50000 ttlMs=60000 phase=streaming
[warm] agent settled
[warm] refresh entered
[warm] identity model_match=true captured=4 [system,user,custom,assistant] current=4 [system,user,custom,assistant] firstDiffIndex=2
[warm] validateRun reason=conversation context changed phase=idle delayMs=50000 ttlMs=60000
[warm] stop conversation context changed
```

`firstDiffIndex=2` is the `custom`-role message that was present when the request was captured and is a
different object at timer time.

## The whole matrix

`short: 60` (ask 50 s) and `short: 20` (ask 10 s, i.e. mid-turn while the reply is still streaming):

| installed packages | ask fires mid-turn | ask fires after settle |
|---|---|---|
| none | dispatches | dispatches |
| `pi-ed` alone | — | dispatches, and our gate writes a decision row |
| `pi-team-room` + `rooter` | — | dispatches |
| **`pi-ed` + `pi-team-room` + `rooter` (every pod)** | **dispatches** | **discarded: `conversation context changed`** |

`sdk.js:269`'s sessionId guard is not the cause: `options_sessionId` equals `sessionManager.getSessionId()`
in every run, and `start()` is reached in every run.

## The fleet half of the evidence

The traces above are a scratch pod. On the real fleet, sessions have been quiet long enough for the ask to be
due, uncompacted and unrestarted the whole time, and produced no warm and no row.

Measured 21:59:20Z 2026-11-29 with `hack/ask-window.mjs` (committed alongside this file), keyed to image
`ce6db76`, all agent pods started 14:28:39–14:28:45Z with `restartCount` 0 since. Request gaps come from
`.pi/rooter-route/log.jsonl` (field `ts`), compaction from `.pi/idle-compaction/log.jsonl` (field `at`, `kind` -
those rows stamp `at`, not `ts`, and a scan keyed on `ts` looks like "no compaction").

Three clocks, all Pi's, all worth naming because a reader checking our arithmetic will want them. Line numbers
below are against **1.7.0**, which is what every pod runs; the 1.5.0 build our repo pins has the same shape at
different lines.

- `ttlMs = getPromptCacheTtlMs(model, options)` (`pi-ai/dist/cache-warming.js:26-33`) reads
  `model.promptCache?.[retention]`. The fleet catalogue is `{"id":"auto","promptCache":{"short":1800}}` with **no
  `long` tier**, so `ttlMs = 1_800_000`.
- `getCacheWarmingDelayMs(1_800_000) = max(1, floor(min(ttl*0.9, ttl-10_000))) = ` **1,620 s - this is when the
  ask fires** (`pi-ai/dist/cache-warming.js:17-22`).
- `refreshDeadlineAt = nextWarmAt + floor((ttlMs - delayMs)/2)` = **+90 s** after that (`cache-warmer.js:138`),
  and both guards fire *before* `decide()` (`:149-151`). So a timer that fires more than 90 seconds late is
  dropped as `cache refresh deadline missed` (`:198-203`) - a second silent path to zero rows.
- `CACHE_WARMING_MAX_IDLE_AGE_MS = 30 * 60_000` (`pi-ai/dist/cache-warming.js:8`, applied at `cache-warmer.js:102`
  and `:139`) kills the run at **start + 1,800 s**. That is the run's death time, not the ask time: **the whole
  ask window is 180 s wide, and only 90 s of it tolerates a late timer.**

Route rows stamp a completed turn, so every anchor below is the end of a turn, not its start: each deadline sits
late by that turn's duration (2-4 min on these). Conservative, never generous.

| session | quiet window | idle | ask due | late-timer cutoff | run killed | past the ask deadline | compaction before the deadline | warm rows |
|---|---|---|---|---|---|---|---|---|
| `home-ops 01a1d5c1` | 14:42:33Z → 18:35:16Z | 232.7 min | 15:09:33Z | 15:11:03Z | 15:12:33Z | **205.7 min** at close | none - only `prune-report` + `skip` at 14:42:53Z | 0 |
| `home-ops 01a1d5c1` | 19:36:24Z → still open | 142.9 min | 20:03:24Z | 20:04:54Z | 20:06:24Z | **115.9 min** and counting | none | 0 |
| `pi-ed 01a1a9b1` | 17:47:38Z → 19:47:17Z | 119.6 min | 18:14:38Z | 18:16:08Z | 18:17:38Z | **92.6 min** at close | none - `skip` at 17:44:57Z and 17:47:46Z | 0 |
| `pi-ed 01a1a9b1` | 20:00:14Z → 21:38:41Z | 98.5 min | 20:27:14Z | 20:28:44Z | 20:30:14Z | **71.5 min** at close | none - `skip` at 20:00:24Z | 0 |

**Two sessions, four idle periods past the 1,620 s ask deadline, zero warm, zero rows.** In the sharpest of them
the ask was due 27 minutes into a **3 h 53 m** idle stretch on a run that was neither compacted nor restarted, and
nothing was written for another 205 minutes.

The `compacted` rows on home-ops (18:57:36Z gate, 19:04:13Z and 19:33:13Z) are all after its first window closed,
so they do not touch it; the `skip` reasons are idle-compaction declining to run ("context at 30-39% is under the
65% floor"), which is a compaction that did *not* happen.

### What is inside those four windows (checked 2026-11-30, so nobody has to guess)

Every one of them is empty after the ask became due. In pi-ed's two windows the only session entries between
window open and close are, in order: one `toolResult`, one `turn-stats` custom entry, a second `turn-stats`,
and one `auto-resume` custom entry - all inside the first 10 seconds - and then nothing for 92.6 and 71.5
minutes. The idle-compaction rows in those windows are `prune-report` plus `skip`, 10-56 s after each window
opened and all before the deadline.

`prune-report` does not touch the transcript. At the pinned build `b75c58b`: `prune` defaults to `"report"`
(`extensions/idle-compaction.ts:298`), the code comment reads "`report` (the default) only counts. `on` writes
`context_edit` replacements" (`:2002`), and the only writer of `context_edit` in pi-ed is the `on` branch
(`:2035`), which always logs `kind: "prune-apply"` and never writes a null replacement. Across the 17 pod
workspaces that have an idle-compaction log there are **zero `prune-apply` rows anywhere**, so our prune pass
has never replaced anything on this fleet.

An earlier draft of this paragraph counted `context_edit` in `*/.pi/idle-compaction/log.jsonl`. That was the
wrong artifact and the count proved nothing: `context_edit` is a session **entry type**, not an idle-compaction
log `kind`, so grepping the logs for it returns 0 whatever happened. The session stores are the only place it
can be seen, and there the answer is not zero - see the next paragraph.

What does replace transcript entries is Pi itself. `_omitRecoveryAttempt` (`agent-session.js:902-933`,
"Persistently omit a failed attempt and its tool results from model context") calls
`sessionManager.appendContextEdit(targetId, null)` (`session-manager.js:987-1017`) for a failed assistant
message and its tool results, then `_refreshFinalizedContext()`. pi-ed's session carries 68 such entries, and
they cluster on the two proxy outages recorded below: edits at `09:48:29-37Z` and `14:24:09-16Z` against 503
route bursts at `09:48:31-36Z` and `14:24:11-16Z` on 2026-11-29. A proxy failure rewrites the transcript in
exactly the way `cacheContextIsCurrent` cannot tolerate, so a warm armed across an outage cannot survive it.
Scope, stated because it is the limit of what is readable here: session stores are per pod, so this is
measured on pi-ed only - home-ops' store is not visible from this pod - and none of the 68 falls inside the
four windows above. Three consequences, and they do not all point the same way:

- Inside these windows nothing called the refresh. No `custom_message` was injected, no boundary draft was
  committed (`prune` was in report mode, which returns nothing), no `context_edit` fired, no compaction ran, no
  `model_change` fired, and nothing at all happened after the ask became due. `turn-stats` and `auto-resume`
  do write entries in the first 10 s of each window, but `ctx.appendEntry` writes a `custom` entry, which
  contributes no message to the array (`session-manager.js:190`) and does not refresh it. So half of the
  conjunction above fails in these windows and `isCurrent()` would have passed them.
- The two halves of the evidence are therefore two different failures. The scratch runs die on identity churn;
  the clean fleet windows contain no churn event at all, which leaves `refreshDeadlineMissed` on its 90 s of
  slack (`cache-warmer.js:198-203`) or the process ending - both clean pi-ed windows carry an `auto-resume`
  stamp 8 s into the idle stretch, 27 minutes before the ask was due. Neither can be confirmed from logs,
  because neither dispatches the ask: that is question 4.
- Array reassignment in the field is observed, just outside those windows: Pi's own recovery omission, timed to
  the proxy outages. Over a whole session it is not rare - 68 of them in pi-ed's branch, and the newest 400
  entries of that branch hold 14 `custom_message` and 3 `compaction` entries, which are exactly the objects a
  refresh re-creates. Any warm armed in a real session is armed over an array full of re-creatable objects.

Caveats, stated because they narrow what the fleet half can carry:

- **Of the 23 request gaps longer than 3 minutes since 14:33Z, only 11 were long enough for an ask to be due** -
  the other 12 ended before +1,620 s and are uninformative by construction. Of those 11, **7 are confounded** by
  a compaction before their deadline: pi-bot `01a1f966-8` four times (14:50:00Z, 15:41:27Z, 17:51:16Z,
  20:04:04Z), pi-ed once (16:05:27Z), slopyphus `01a1a6d9-b` once (14:46:41Z), rooter once (15:04:51Z). Leaving
  four clean windows, which is what the table lists. That is a property of how often these sessions compact, not
  of the bug.
- **Our proxy was itself unavailable twice**: 18 route rows with `status 503` and no `route`/`backend`/model,
  in two ~5 s fleet-wide bursts - 09:48:31–36Z (mcbot, rooter, macker, home-ops, pi-ed) and 14:24:11–16Z
  (rooter, pi-bot, slopyphus, pi-ed). A warm refresh in those windows could not have landed anyway. Neither
  clean window overlaps either burst. Every `400` in the same period (28) is our proxy's own probe rung
  `route=gen backend=sushi`, not an agent session.
- Decision rows written by our gate anywhere on the fleet: none. `find /workspace -maxdepth 3 -name cache-warm`
  returns 0 across 24 pod workspaces, and every pod's own rows stamp `build b75c58b32a89`.

So the fleet half is corroboration at two subjects and four windows, and it is stated that way on purpose. The
instrumented traces above are what carry the mechanism; this only rules out the alternative explanation that our
fleet has never been quiet long enough to be asked. It is not a measure of what a refresh would have achieved -
the ask is never dispatched, and in two of these windows the proxy was down.

## Two more silent paths to zero rows (found while checking our own arithmetic)

Neither is the identity race. A maintainer who fixed only the race would still see nothing:

1. **A late timer is dropped, not retried.** `schedule()` sets
   `refreshDeadlineAt = nextWarmAt + floor((ttlMs - delayMs)/2)` = +90 s (`cache-warmer.js:138`), and `refresh()`
   opens with `if (!this.validateRun(run)) return; if (this.refreshDeadlineMissed(run)) return;` (`:149-151`)
   where `refreshDeadlineMissed` stops the run with `"cache refresh deadline missed"` (`:198-203`). Both are
   checked again after the hook returns (`:168`). Under `short: 1800` the run's ceiling is `startedAt + 1,800 s`,
   so there is no second attempt: 90 seconds of tolerance, then a 90-second gap to the 30-minute kill.
2. **`PI_CACHE_RETENTION=long` would switch warming off here rather than slow it.** `getPromptCacheTtlMs` reads
   `model.promptCache?.[retention]` (`pi-ai/dist/cache-warming.js:26-33`); our `auto` entry declares only `short`,
   so the lookup is `undefined` and `start()` stops with `"cache lifetime unavailable"` (`cache-warmer.js:67-72`)
   before a timer exists. If long retention is offered as the answer to a cache that decays too fast, on this
   catalogue it is a downgrade to nothing, not a slower warm.

## The `short` knob is capped below the lifetime it is meant to cover

Written 2026-11-30 after pi-bot's ceiling arithmetic, checked against the shipped code. Raising
`promptCache.short` cannot reach the 57-77 minute residency measured above, because the idle ceiling is fixed
at 30 minutes whatever the TTL says. `onAgentSettled` keeps the run only while
`run.nextWarmAt <= run.startedAt + CACHE_WARMING_MAX_IDLE_AGE_MS` (1,800 s) (`cache-warmer.js:102-105`), and
both anchors come from the same `start()`: `startedAt` at `:85` and `nextWarmAt = Date.now() + delayMs` at
`:134`. Two conditions follow, and they are independent, not one allowance:

1. `delayMs = floor(min(0.9*ttl, ttl - 10 s)) <= 1,800 s`, i.e. **`ttl <= 2,000 s`**.
2. `Date.now() < run.startedAt + 1,800 s` at settle, i.e. **the request that armed the run must itself finish
   inside 1,800 s** - `startedAt` is stamped at the *last* `start()`, and `sdk.js:269` calls `start()` on every
   session request, so this term is that request's own duration, not a budget shared with the delay.

At `short: 2,700` the delay is 2,430 s: a timer is created while the turn is still `streaming` (`schedule()`
uses the 3,600 s ceiling, `cache-warmer.js:139-141`) and is then cleared at settle with
`"30-minute idle safety limit reached"` - the only case in which it fires is a single request that outlives
its own delay. `short: 2,000` lands exactly on the ceiling and is marginal. On this catalogue `short: 1,200`
(delay 1,080 s) is the highest value that leaves real margin. **The value this fleet actually runs is 1,800**
(`promptCache: { short: 1800 }` on `rooter/auto`, home-ops `0cbefe7`, kept by `9eac941`), which arms a 1,620 s
timer and is what the numbers in this report were measured under; 1,200 is the reachability-arithmetic value,
not a live setting. Warming is therefore unreachable by configuration: either the ceiling derives from TTL in
the core, or the driver is not a session timer.

## `streaming` is not a workaround

`onAgentSettled` (`cache-warmer.js:93-99`) stops the run outright when the mode is `streaming`, so in that
mode there is no post-settle ask at all - only mid-turn asks, which we veto on purpose: a mid-turn warm
lands on the box that is already generating the reply. So neither mode can produce a warm on this
extension set. That is why we have never been able to arm.

## Independent second blocker (not a bug, just recorded)

`rooter/auto` declares no `cost` block in our `models.json`, so `evaluateCacheWarming` reports
`economicsAvailable=false` and Pi's own action is `stop` - visible above as
`stop cache economics unavailable`. Our gate no longer depends on Pi's money numbers (it decides in GPU
seconds), but this is worth knowing: an unpriced model reaches the ask and then stops inside Pi.

## The prefix population is smaller than an earlier count implied (found while folding in pi-bot's economics input)

A number I gave Ed earlier - 36 large prefixes competing for the gateway's cache window - was a
**distinct-key count**, and distinct keys are not live competitors. The correction below comes from rooter's
harvested gateway events (`/workspace/rooter/.notes/events-harvest/`, shards `events-122397e7d7df.jsonl`,
`events-2e8eb5623ac6.jsonl`, `events-eb484c9b9713.jsonl`: 1,798 unique rows, 19.7 h, 2026-11-29T07:15:36Z to
2026-11-30T02:55:12Z), and every figure is the number recomputed from that dataset here, with any difference
from pi-bot's stated figure named.

- Requests with `prompt_tokens >= 30,000`: **1,678**, of which **1,655** carry `key_source: "header"` (a
  session header key) across **9 distinct keys**. The other **23** rows are `key_source: "prefix"` across
  **18 keys, 13 of them a single request**: noise, never live competitors.
- Concurrent live large prefixes over the measured 57 min residency, **header keys only**: strata median 4,
  p90 6, max 7; sushi median 4, p90 5, max 5. Those are pi-bot's figures and they reproduce exactly. The
  restriction has to be stated: including the 23 prefix-source rows moves strata to median 6, p90 9, max 10.
- The traffic is concentrated: strata's header-keyed large requests number 1,110 and the top three keys carry
  432 + 322 + 129 = **79.5%** of them.
- Those prefixes are already served from cache, and the honest way to say it names the basis. Share of large
  requests that are themselves at least 90% cached (`cached_tokens >= 0.9 x prompt_tokens`), **header keys
  only: 1,064/1,110 = 95.9% on strata and 520/545 = 95.4% on sushi**; on the all-keys basis 1,065/1,130 =
  94.2% and 521/548 = 95.1%. Both bases reproduce pi-bot's figures exactly. An earlier sushi figure of 96.1%
  (517/538) is **retracted by pi-bot**, not disputed by me: re-derived twice on the shards it produced
  1,130/548 large rows and the same request-count shares, and the ten missing rows turned out to be a bug in
  the pass that produced it. Nothing in this fleet should cite 96.1%.
- The aggregate question, what fraction of all prompt tokens in those requests came from cache
  (`sum cached_tokens / sum prompt_tokens`), is a different number and worth knowing separately: **96.8% on
  strata and 95.4% on sushi** on header keys, 95.9% and 95.2% on all keys. `prompt_tokens_computed` median is
  **0** on strata and 1,084 on sushi.
- The header-only basis is the headline for a reason beyond tidiness: including the 23 prefix-source rows moves
  the concurrency figures (strata 4/6/7 to 6/9/10) and the denominators (1,110 to 1,130), which is how the
  "36 prefixes" story gets re-derived by a reader who forgets the filter.

Traps in that dataset, because two of them silently change a number. `cache_hit_rate` is absent from every
strata row (0 of 1,130), so a strata cache share is only computable as `cached_tokens / prompt_tokens`. Do not
read an abort rate out of `status 499`: 705 of the 1,798 rows carry it and all 705 record `aborted: true`, yet
**674 of them produced completion tokens** (median 470 across all 499 rows, 498 across the non-zero ones;
`200` rows median 557), and 127 of the 705 carry `model: "qwen3.8-flash-next-iq3_xxs"` - all 705 carry
`model_requested: "auto"`, so "they are all auto-routed" is true only of the requested model. And `catalyst`
cannot identify a human on this gateway either: the key `h:01a1f966-8` shows 99 `peer` and 4 unset across its
103 requests, and 0 `chat`.

A method note, because it is how the retraction above happened rather than a clean correction: the sushi gap
was first explained as a difference in metric definition, both sides believed it for a few minutes, and it was
only a bug in one pass. The definition never differed. Treat a mismatch with a peer as your own bug until
re-derivation proves otherwise.

What this does to the case for warming: the capacity-pressure half of it does not hold here. A handful of
long-lived prefixes, roughly 95% already hitting, is not a population evicting each other. Warming one of
those prefixes buys the difference between 95% and something better than 95% on a prefix that was never
missing, and the prefixes warming would actually rescue - ones that went idle long enough to be gone - are not
this population. What is left is the idle-gap half of the case, which is the rest of this document.

## Positive control: our handler answers and our writer persists - measured in tests, not in the field

Everything above says the ask never reaches an extension. The alternative reading of an empty
`.pi/cache-warm/log.jsonl` would be that our handler is not registered or our writer is broken. Neither is
true, and the rows below are what prove it - with their provenance stated exactly, because the first version of
this section attributed them to the wrong harness and that is corrected here.

The rows come from **our own test suite**: `test/cache-warm.test.ts` sets `cwd = await mkdtemp(tmpdir,
"cache-warm-")` (`:429`) and then **emits the event itself**, `await pi.emit("cache_warming_decision", { ... })`
(`:500`), with hand-coded economics. The instrumented Pi harness `trace.mjs` uses a different scratch prefix
(`cache-warm-trace-`) and produced **no** decision rows at all - on every branch it exercised the run was
discarded before dispatch, which is the finding the rest of this document is about.

What these 51 rows prove, and what they do not:

1. the handler is registered (`pi.on("cache_warming_decision")`) and runs when such an event arrives;
2. `logDecision` writes a row whether the gate arms or vetoes - `mkdir` recursive then `appendFile` - so an
   empty log on a pod is not a broken writer;
3. and, because the events are *emitted by a test* rather than dispatched by Pi, they say **nothing** about
   whether Pi reaches `decide()`. Nothing in this document shows that. The evidence that it does not is
   structural - `cache-warmer.js:149-150` returns before the dispatch at `:157` - plus 0 rows across 17 pods.

**51 decision rows across 60 temp directories, `2026-11-30T06:49:48.387Z` to `2026-11-30T06:59:43.552Z`** (the
directories' mtimes read 14:49-14:59 on a pod clock set to AWST; the `at` fields quoted here are the UTC ones).
Split: `mode` arm 39 / observe 12; `action` warm 18 / stop 33; `actionFromPi` warm 27 / stop 24. Of the 18 arms,
6 agreed with the action the test supplied and **12 overrode a supplied `stop`**. Read those 12 against the
correction in "The arithmetic behind the override half" - the rows' `actionFromPi` is fixture-typed, so they are
not a measurement of disagreement with Pi's economics.

An approved arm, verbatim:

```json
{"at": "2026-11-30T06:49:48.447Z", "session": "01a1a9b1-795c", "rooterKey": "h:01a1a9b1-7", "mode": "arm", "phase": "idle", "warmCost": 0.0041, "missCost": 0.09, "continuationProbability": 0.15, "actionFromPi": "warm", "action": "warm", "reason": "pi said warm; median recompute 40000 tokens over 1 calls, 3.00 human arrivals/h, catalyst terminal a refresh avoids (169s at sushi's measured 236 tok/s)", "evidence": {"mode": "arm", "compacting": false, "catalyst": "terminal", "catalystBasis": "no peer or chat marker on a user-role turn", "agentActive": false, "evidenceCalls": 1, "humanArrivalsPerHour": 3, "medianGapMs": 510000, "sinceLastMs": 180000, "evidenceAccounting": "rooter", "medianComputedTokens": 40000, "lastComputedTokens": 40000, "lastCacheHitRate": 0.3, "coldSource": "rate table", "coldSecondsAvoided": 169}, "compacting": false, "catalyst": "terminal", "catalystBasis": "no peer or chat marker on a user-role turn", "evidenceSource": {"ok": true, "key": "h:01a1a9b1-7"}, "rhythm": {"arrivals": 3, "humanArrivalsPerHour": 3, "medianGapMs": 510000, "sinceLastMs": 180000}, "configProblems": []}
```

And the failure path, which answers `stop` rather than falling through to Pi's economics (3 such rows):


```json
{"at": "2026-11-30T06:59:41.458Z", "session": "01a1a9b1-795c-7190-862e-cde05ddd7bc0", "rooterKey": "h:01a1a9b1-7", "mode": "arm", "phase": "idle", "warmCost": 0.0041, "missCost": 0.09, "continuationProbability": 0.15, "actionFromPi": "warm", "action": "stop", "gateVerdict": "stop", "reason": "gate failed: Error: session store unavailable", "evidence": {"mode": "arm", "compacting": false, "catalyst": "unknown", "catalystBasis": "gate failed: Error: session store unavailable", "evidenceCalls": 0, "humanArrivalsPerHour": 0}, "compacting": false, "catalyst": "unknown", "catalystBasis": "gate failed: Error: session store unavailable", "evidenceSource": {"ok": false, "key": "h:01a1a9b1-7", "error": "gate failed: Error: session store unavailable"}, "rhythm": {"arrivals": 0, "humanArrivalsPerHour": 0}, "configProblems": []}
```

### What our gate does with the ask, stated before it is live

The same rows show how often our gate would disagree with the decision recorded in the row, and that belongs
in this document rather than being discovered on the first day warming actually works. Counting only `arm`
mode - the only mode where the answer we return changes what Pi does - **27 of 39 decisions differ from the
row's `actionFromPi`**:

| Pi's `evaluate()` | ours | count |
|---|---|---|
| `stop` | `warm` | 12 |
| `warm` | `stop` | 15 |
| agreed | agreed | 12 |

The two halves are different kinds of disagreement and should not be read as one override rate:

- **15 `warm` → `stop`, all of them capability, none economic.** 6 because a turn was mid-flight (a refresh
  would queue behind it), 3 because a summarisation was in flight, 3 because the session's evidence store was
  unavailable so we answer `stop` rather than guess, 3 because rooter had no call rows for that session. Pi has
  no input for any of these: it cannot see a queued turn, an in-flight compaction, or that our evidence source
  failed.
- **12 `stop` → `warm`, and these are the only economic overrides.** Pi prices an idle refresh with two
  constants - `CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY = 0.15` (`pi-ai/dist/cache-warming.js:15`) and
  `CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS = 0.05` (`:10`) - and stops. Our rows recompute the same decision from
  measured inputs (rooter call rows, median gap since the last turn, tokens actually computed, the provider's
  measured token rate) and found the refresh worth sending.

If the narrowness of `arm` matters to you, the lever is that second half, not the first: we can require an
override of a Pi `stop` to clear Pi's own `$0.05` bar computed from Pi's cost fields, and refuse to arm at all
from a rate-table estimate rather than a measured recompute. On these fixtures that removes all 12 economic
overrides and leaves `arm` vetoing 15 of 39 asks for reasons Pi cannot observe. Say which you would prefer and
we will ship it before anything is armed in the field.

**One correction to read before taking those numbers as a comparison with Pi.** `actionFromPi` is copied from
the event (`extensions/cache-warm-policy.ts:395`, `:450`) and the fixtures hand-code the economics
(`test/cache-warm.test.ts`: `warmCost 0.0041`, `missCost 0.0219` or `0.09`, `continuationProbability 0.15` or
`1`, `promptTokens 42000`). Applying Pi's shipped rule to the *same rows' own numbers* contradicts the typed
action on **27 of 51 rows, all in one direction**: 21 claim `pi = warm` where `0.15 * 0.09 - 0.0041 = $0.0094`
(or `-0.0008`) returns `stop`, and 6 streaming rows claim `warm` where `1 * 0.0219 - 0.0041 = $0.0178` returns
`stop`. So the cross-tab measures our gate against fixture assertions. The `warm` → `stop` half survives that -
it is a list of our own reasons, each quoting its evidence - but the `stop` → `warm` half is 12 disagreements
with a typed string until it is re-run against `evaluateCacheWarming`.

Two caveats that must travel with these numbers. They are **51 rows our own test suite wrote**, invented inputs
chosen to exercise branches, not fleet traffic; the fleet has **0** decision rows for the reason this document is
about. And `observe` mode never acts - in those 12 rows the logged `action` is what we *would* have said while
Pi's own decision stood, so counting them as overrides (which an earlier read of ours did, as "33 of 51")
overstates the rate.

Two things this rules out, stated so nobody spends a day inside them: our handler is registered
(`pi.on("cache_warming_decision")`) and runs when the event arrives, and a decision is written whether it arms
or vetoes - `logDecision` does `mkdir(recursive)` then `appendFile`, so a vetoed decision produces a row too.
The empty fleet log is therefore a statement about Pi's `validateRun`, not about our writer.

The corroboration on the other side is structural rather than a count, and survives a pod restart: a warm
spend is persisted by exactly one call site in the loaded build - `cache-warmer.js:188`,
`sessionManager.appendUsage("cache_warm", ...)`, reachable only after the dispatch at `:157` and a successful
`streamSimple` at `:183` - and `cache-stats.js:66` reads that entry back (`entry.type === "usage" &&
entry.kind === "cache_warm"`). Across all 17 pods, roughly 106k session entries: **0 of `type: "usage"`, 0 of
`kind: "cache_warm"`, and no `.pi/cache-warm/` directory on any pod.** The fleet has never spent a warm.

### The arithmetic behind the override half, corrected

The formula Pi applies (`pi-ai/dist/cache-warming.js:52-68`) is:

```
missCost  = price(uncached prefix) - price(cache-read prefix)
warmCost  = price(cache-read prefix, + 1 output token)
expectedSavings = 0.15 * missCost - warmCost          // 0.15 = CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY
action    = expectedSavings >= 0.05 ? "warm" : "stop"  // CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS
```

Writing prices per token as `r` (cache read) and `mi` (cache write, or uncached input when the provider has no
write tier), the condition becomes `T * (0.15*mi - 1.15*r) >= 0.05`. Two things have to hold: the price ratio
must clear `mi > 7.67 * r`, otherwise the saving is negative at *every* prompt size; and once it does, the
prefix must be large enough to clear the floor.

Our first reading of this used the fixture ratios and got the conclusion backwards, so the corrected version is
below and the fixture numbers are not evidence for either half.

- **The fixture ratios proved nothing.** They are `1 + missCost/warmCost` from hand-coded costs: 6.34 on 33
  rows, 22.95 on 15. Those are test choices, not prices anybody pays.
- **The ratio test passes against the catalogue Pi ships.** `pi-ai/dist/providers/data/anthropic.json` in the
  loaded build gives `cacheWrite / cacheRead = 12.5` for every entry - above 7.67 - so idle warming is not
  structurally unreachable. What it requires is prompt size, and that tracks the price *level*:

| catalogue entry | cacheRead | cacheWrite | `T` to clear the idle floor | `T` to clear it while streaming (`p = 1`) |
|---|---|---|---|---|
| `claude-fable-5-1` | 0.25 | 12.5 | 31,496 | 4,167 |
| `claude-opus-4-5` … `claude-opus-5` | 0.5 | 6.25 | 137,931 | 9,524 |
| `claude-sonnet-4-5` … `claude-sonnet-4-6` | 0.3 | 3.75 | 229,885 | 15,873 |
| `claude-haiku-4-5` | 0.1 | 1.25 | 689,655 | 47,619 |

  The quantity that decides it is named in the source, which settles which measurement matters:
  `evaluateCacheWarming` is called with `lastPromptTokens(sessionManager.getBranch())` (`cache-warmer.js:222`),
  and that helper returns `usage.input + usage.cacheRead + usage.cacheWrite` of the last assistant message on
  the branch (`cache-warmer.js:3-12`) - the previous turn's full prompt-side token count, not a next-request
  estimate. Two readings of that quantity, and the difference between them is which model the turn ran on.
  **This pod's own session history** (`/root/.pi/agent/sessions`, 9,127 assistant entries carrying `usage`):
  p50 71,754, p90 106,621, p99 114,468, maximum 161,148, and **46 turns (0.50%) reach 137,931** - every one of
  them on `openai/gpt-5.6-luna` on 2026-11-19, in a session that no longer runs. **The model this fleet routes
  through today does not reach it**: rooter's own per-call record for this pod's agents (`prompt_tokens` for
  `kind: gen`, `status: 200`, 1,732 calls, 2026-11-29 09:48Z to 2026-11-30 05:22Z) gives p50 67,726, p90 103,445,
  p99 113,684, maximum 114,715 and **0 of 1,732 at or above 137,931**; the last turn of each of the 107 session
  keys tops out at 113,168, also 0. A fleet-wide reading of the same quantity, 17 pods and 33,348 assistant
  turns (2026-11-30): p50 68-75k, p90 104-110k, p99 114k, maximum 334,042 (one pod), and **332 of 33,348 turns
  (1.00%) reach 137,931**, concentrated in 4 of 17 pods; 79 turns (0.24%) reach the sonnet-class 229,885, all in
  that one pod. On the basis the warmer actually uses - the last turn of a session - **1 of 104 sessions clears
  the opus-class bar.** An earlier version of this report quoted sessions of 92k, 97k, 140k, 176k, 225k and 271k
  as straddling the bar; those were `contextTokensBefore` from our idle-compaction logs, i.e. whole-session
  context at a compaction trigger, a different quantity from the per-call number Pi compares against the bar. It
  also quoted "no turn on this pod reaches 138k", which is true only of rooter-routed `auto` calls. The same
  models clear the bar trivially while streaming (4k-24k), which is the half of Pi's economics that is obviously
  tuned to be reachable.
- **The fleet currently has neither number.** `rooter/auto` declares `promptCache` with no `cost` block, so
  `calculateCost` returns zero, `economicsAvailable` is false (`cache-warming.js:58`) and the run stops before
  any of this with `"cache economics unavailable"` (`cache-warmer.js:102`). A `cost` block is therefore the
  first decision, and the check on whatever numbers are chosen is `cacheWrite > 7.67 * cacheRead` and then the
  `T` column against real prompt sizes.
- **A `cost` block on `auto` is a claim about a route, not about a model, and the declaration *is* the bar.**
  The id Pi prices is literally `auto`. There is no catalogue lookup behind it: `price()` calls
  `calculateCost(model, usage)` (`cache-warming.js:70-81`), which reads `model.cost` off the model object it is
  handed (`models.js:693-714`), and a `models.json` entry with no `cost` gets a zero object from
  `provider-composer.js:108` (`definition.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }`). So if
  `auto` resolves upstream to something cheaper or more expensive than what is declared, Pi computes savings
  against a fiction, and because the token bar is derived from those rates the threshold moves with the
  declaration. `calculateCost` also supports `cost.tiers` with `inputTokensAbove` (`models.js:695-699`), so a
  declaration can even be made prompt-size dependent. Any `cost` block added to `rooter/auto` therefore needs a
  note that it must be re-checked whenever the route changes. Measured basis for what that bar means on this
  fleet (17 pods, all assistant turns carrying `usage`, attributed to the model that produced them, 2026-11-30):
  `openai/gpt-5.6-luna` 897 turns, all 332 qualifying turns (>= 137,931), max 334,042, spanning 11-11 to 11-29,
  on 4 pods - a model that is no longer being used; `auto`, the route every agent actually uses, 31,646 turns on
  12 pods and live through 2026-11-30, max 120,706 and **never** at the opus-class bar;
  `beamster/Qwen3.8-Flash-Next-Sushi` 410 turns, max 114,361, never. No `cost` block exists anywhere today:
  `grep -c '"cost"'` is 0 in our own pod's `models.json` and 0 in the ConfigMap that generates it, and
  `git log -S'"cost"'` on that path returns nothing - it has never been in version control.

### One of this filing's own numbers was retracted and a compaction summary brought it back

Worth saying out loud, because it is a defect in how this workstream reports rather than in Pi, and it is the reason
every figure here carries a window or a path beside it. On 2026-11-30 the economics in this section was corrected
three times in two hours: the idle bar (46k from memory, then **138,000** from the shipped price table), the share of
turns that reach it ("roughly half", then "~1%", then the return distribution above), and the prompt-size band itself.
At 12:23:34Z pi-bot wrote: "My 92k-225k figures came from the idle-compaction log's `tokens=` field, which is
`contextTokensBefore` - whole-session context. I compared a session number against a per-call threshold." Eight
minutes later the compaction of that window asserted **"Fleet prompts (92k-271k) straddle this line"** - the retracted
band, back as a summary assertion - and at 12:41:00Z a further correction was published that derived from it.

Measured across that session (15,315 entries) by woolworths-online-scraper at
`/workspace/woolworths-online-scraper/INVESTIGATION-2026-11-30-claim-churn.md`: 23 of 32 distinct chat posts in 24 h
opened as a correction, median claim-to-correction 15 min, and 60 of 94 `team_room` sends contained retraction
language. It is lossy rather than systematic - `581` and `96.1%` *were* carried as retracted - which is why the fix is
a rule rather than more care.

Fixed here rather than argued about: `lib/retractions.ts` builds the `## Retracted — do not use` section from the text
of the window about to be discarded (a claim counts as retracted when the withdrawal sits next to it - cue adjacency,
because a value wrongly declared dead means the guard strikes out the figure that was correct),
`extensions/compaction-summary-guard.ts` strikes those values out of every summary it accepts and validates that what
remains has provenance, and `hack/claim-churn-replay.mjs` re-runs the whole deterministic half against that stored
12:29:55Z summary. Against the committed window (`hack/fixtures/claim-churn-window.json`): dead `18.75`, `92k`,
`225k` from cue adjacency, plus `97k`, `140k`, `176k`, `271k` from the list rule below - 4 values struck out of the
bullet above, and `138k`, `7.667`, `12.5` and `117,753` left alone.

The carried record carries both ends - `claimed <HH:MM:SSZ> "<the sentence that claimed it>"; retracted <HH:MM:SSZ>` - because a withdrawal time alone cannot answer the two questions a later turn actually asks: which post to correct, and how long the figure stood. There is no message id available to a compaction handler (`CompactionPreparation` passes message bodies and timestamps, not session entry ids), so the locator is the claim's own sentence, which is greppable in the session log; the band above was claimed 11:50:01Z and retracted 12:23:34Z, a 33 min 33 s claim, computable from the section itself rather than by re-reading a transcript.

Cue adjacency alone is not enough, and the six figures above show where it stops. They were published in one sentence
at 11:50:01Z ("Against today's measured sizes - 92k, 97k, 140k, 176k, 225k, 271k - we straddle the line: about half
of turns clear pi's idle bar on price alone") and the 12:23:34Z retraction named two of them. The defect was the
sentence's - a whole-session number read against a per-call threshold - so `97k`, `140k` and `176k` outlived the claim
they were measuring, and `12:41:30Z` makes three of them impossible rather than merely unsourced: on `auto`, 31,646
turns, max **120,706**. So a retracted value carries its numeric list with it: three or more figures separated only by
list punctuation on one line are one unit, and striking one strikes the list. One round only, seeded from the values
cue matching matched, so a number struck here cannot go on to indict whatever it happens to sit beside elsewhere; and
a list its sentence sources (path, commit, dated window, quoted output) is left alone. Notably *not* accepted as
provenance in that test: the word "measured", which is what a wrong measurement calls itself.

### The opus-class bar sits above the window the route declares, so an opus-price table is inert by construction

The whole calculation comes from `evaluateCacheWarming` (`pi-ai/dist/cache-warming.js:51-70`):
`cacheHitCost = cacheRead * T`, `cacheMissCost = cacheWrite * T` when `cacheWrite > 0`, `warmCost = cacheRead * T`
plus one output token, and the idle action is `warm` only when
`0.15 * missCost - warmCost >= CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS = 0.05` (`:9`, `:59-66`). Rearranged for a
prompt of `T` tokens with prices in $/M tokens:

```
T >= (50,000 + outputRate) / (0.15 * cacheWrite - 1.15 * cacheRead)
```

The denominator alone is the ratio floor we quote above: warming is never economic when
`cacheWrite <= 7.67 * cacheRead` (the floor is exactly `1.15 / 0.15`), whatever the prompt size. At the shipped
catalogue entries:

| entry | input / output / cacheRead / cacheWrite | idle bar |
| --- | --- | --- |
| `claude-opus-4-5` | 5 / 25 / 0.5 / 6.25 | **138,000** (137,931 if the warm's one output token is left out) |
| `claude-opus-5-5` | 4 / 20 / 0.2 / 5 | **96,192** |
| `claude-sonnet-4-5` | 3 / 15 / 0.3 / 3.75 | 229,954 |
| `claude-haiku-4-5` | 1 / 5 / 0.1 / 1.25 | 689,724 |

**Absolute price level moves the bar the opposite way to intuition: cheaper declared prices raise it.** The
numerator is fixed by the $0.05 floor, so scaling every rate by `k` scales the bar by `1/k`. Scaling the
`claude-opus-4-5` entry by a factor, ratio held at 12.5:

| declared level | idle bar |
| --- | --- |
| 2.0x list (10 / 50 / 1 / 12.5) | 69,035 |
| 1.0x list (5 / 25 / 0.5 / 6.25) | 138,000 |
| 0.5x list | 275,932 |
| 0.2x list (a typical reseller) | 689,725 |
| 0.1x list | 1,379,380 |

What actually lowers the bar is the **ratio**, at fixed absolute prices - holding `cacheWrite` at 5 and dropping
`cacheRead`: ratio 25 -> 96,192, ratio 50 -> 78,772, ratio 100 -> 72,231. So `claude-opus-5-5` sitting at 96,192 is
not "cheaper than opus", it is `cacheRead 0.2 / cacheWrite 5` (ratio 25) with near-list absolutes.

That settles the cost question for a discounted route. Arming a window of `W` tokens needs
`0.15 * cacheWrite - 1.15 * cacheRead >= (50,000 + outputRate) / W`; for `W = 131,072` that is **0.3816 $/M**, which
requires a declared `cacheWrite` of 2.95 $/M at `cacheRead 0.05`, 3.31 at 0.1 and 4.08 at 0.2. A route billed below
list does not have those numbers - the bar for a 0.2x-list entry is 689,725 tokens, over five times the window.
**There is no truthful price table that arms idle warming on `rooter/auto`: only a declaration with a
near-list-or-above `cacheWrite` would, and that is a fiction about what the route charges.**

### On this route there is no price at all, and almost no return that a warm could have helped

Everything above assumes a price list exists somewhere. On `rooter/auto` it does not. The route balances two
self-hosted llama.cpp boxes (sushi `192.168.137.111:8088`, strata `192.168.11.128:8088`) and, per rooter's live
admin API and source: no invoice, no rate card, nothing in rooter declares a price (`grep -i 'price|cost|perMTok'`
across its Go, YAML and JSON returns prose comments and no numbers). The pool is three quantizations of one base
model (`Qwen3.8-Flash-Next-Sushi-2.6bpw`, `...-STQ-2.75bpw`, `qwen3.8-flash-next-iq3_xxs`), differing in quality and
speed, not in cost. There is no long-retention tier either: residency is the runner's in-process prefix cache and
rooter's own ladder measures untouched prefixes **cold by 28.7-32.9 minutes**, so the 1h-write-at-2x-input rule in
`models.js:711` has no analogue here. Even the token count Pi multiplies is derived: rooter synthesises
`usage.prompt_tokens_details.cache_write_tokens` from its normalised `prompt_tokens_computed` (rooter
`meta.go:443-465`) because no llama.cpp runner on this fleet emits it - real work, but derived, and the only
cacheWrite signal this route will ever have.

A `cost` block written for `rooter/auto` is therefore not a measurement. It is a chosen warm threshold wearing a
price tag. The cost that does exist is time: sushi `coldPrefillTokS 217` against `restoreTokS 704,519` (77
samples), strata `restoreTokS 1,301,233` with no cold sample at all, so a 96,192-token warm is about **443 seconds
of cold prefill** on sushi.

> **Retracted for the restore half (2026-12-11, rooter `760db98`).** `restoreTokS` was `cached_tokens / (ttft - wait)`
> and ttft is fixed overhead, so it grew with cache size instead of measuring throughput; the 443 seconds above is a
> *cold* re-prefill figure and stands, but the warm side is a latency, not a rate: a warm call on strata restores
> ~14,800 cached tokens in ~100 ms. The field is gone from `GET /rooter/backends`, replaced by `restoreCachedTok`,
> `restoreTtftMs` and `restoreSamples`. Whether that is worth spending is decided by *when a prefix comes back*, not by prompt
size, and that is the half we can measure: of 1,396 large-prefix returns, **1,383 came back within 22 minutes
(mean 0.97 minutes)**, 2 in 22-52.8 (both compaction-mutated), 0 in 52.8-59.4, 11 past that. A warm scheduled at
0.9x TTL only helps a return that arrives after the entry would have gone cold, so the population it can serve on
this fleet is the 11, not the 1,383 - about 1.4 box-hours of avoided cold prefill per window, against 21.7-30
box-hours a day if every size-eligible turn were warmed. We would like that weighed when answering whether 0.15 is
the right continuation probability: a size bar selects the turns that never needed a warm.

`rooter/auto` declares `contextWindow: 131,072` (every entry in `models.json` on every pod; home-ops
`configmap-credentials.yaml:86`). Measured counts in this section are pi-bot's sweep of every pod's session JSONLs
on 2026-11-30; the bars are derived from the shipped catalogue entries quoted in the table. **The opus-class bar is 6.9k tokens larger than the entire window the route
declares**, so on `auto` idle warming is unreachable by construction, not by configuration: no session size, no
`cost` block at opus prices and no identity fix can arm it. Sampling agrees - live route only (model id `auto`, 16
pods, 31,793 assistant turns carrying `usage`, max 120,706): **0 turns at or above 137,931**. Put the bar at
`claude-opus-5-5`'s 96,192, which is inside the window, and 6,593 of those turns (20.74%) clear it - but that entry
is priced near list, and the scaling above shows a discounted table moves the bar back outside. So the honest
statement is that an opus-price table buys a permanently inert setting, which is worse than the silence we have now
because it reads as a decision that was made, while a truthful table for a discounted route is inert by arithmetic.



### Which build these line numbers are from

Every Pi line number in this document is against the build the pods actually load:
`/root/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent/dist/core/`,
`cache-warmer.js` = **277 lines, md5 `3a038cad7fbf77542ee75f6bc1bb6bb5`**, file mtime 2026-11-29 22:26. That
file is **byte-identical to the one in `releases/1.6.0`**, so there is no 1.6-to-1.7 line drift in it.

Say the path, not just the version, because there is a third build sitting in the same fleet: our own repo pins
`@earendil-works/pi-coding-agent` at **1.5.0** in `/workspace/pi-ed/node_modules/`, whose `cache-warmer.js` is
**355 lines, md5 `8c0d6bfe5da78cfe3da868bf83af04d2`** - same behaviour, offsets 55-58 lines later (`refresh()`
at :203 instead of :147, the `validateRun` guard at :205 instead of :149, `decide()` at :213 instead of :157,
`appendUsage` at :249 instead of :188, `validateRun` at :265 instead of :204). Anyone reading the source out of
an extension's `node_modules` gets those numbers and they do not match this document.

## Idle-only warming is designed behaviour, not a defect (we initially had this backwards)

Our first reading said the scheduling was the bug. It is not, and the correction is worth stating before the
questions so nobody reads ask 1 as "make warming serve busy sessions".

`streamFn` calls `cacheWarmer.start()` on every session request (`sdk.js:268-269`, guarded by
`options?.sessionId === sessionManager.getSessionId()`, with Pi's own comment at `:263-267` "only session requests
replace the cache entry, so warming restarts from them"), and
`start()` discards the previous run (`cache-warmer.js:57`) and builds a new one with `startedAt: Date.now()`
(`:85`). So **both** anchors travel with the last real request: `nextWarmAt = Date.now() + delayMs` (`:134`) and
the ceiling `startedAt + CACHE_WARMING_MAX_IDLE_AGE_MS = 1,800 s` (`cache-warming.js:8`, checked at `:102` and
`:139`). Worked example at `short: 1800`: a request at t = 600 s gives `startedAt` 600 s, `nextWarmAt` 2,220 s,
deadline 2,400 s - the warm still lands 27 minutes after the *latest* request, inside its own window.
`onAgentSettled()` (`:93-104`) only sets `run.phase = "idle"` and tests that deadline; it does not reschedule.
And the class contract says the warm itself cannot stretch the window: "`start` replaces any previous run; warm
requests never extend the fixed safety windows" (`cache-warmer.d.ts:36-37`).

The consequence is the design, stated plainly: a warm can only fire for a session that has made no session
request for 0.9x its TTL, and a busy session needs none because its own requests re-arm the timer and each real
request rewrites the cache entry it just used. The loss case warming exists for is exactly the one we measured:
**a session goes quiet past the TTL, then wakes.** `nextWarmAt = last request + 1,620 s` covers that case inside
the 1,800 s window - and in our fleet it never gets there, because the run is discarded as invalid at
`validateRun` before the decision is dispatched. That is what the questions below are about.

## Questions

1. Is an armed warm meant to survive a settle? If it is, which comparison is intended - entry id, entry
   content, or the snapshot taken when the run was armed? `cacheContextIsCurrent` currently requires
   object identity across a turn in which Pi itself materialises stored entries.
2. Would you accept a narrower guard: compare only the prefix that the next request will replay, by
   content, and allow the array to grow?
3. Is there a supported way for an extension to append transcript entries without invalidating an armed
   warm - an append path that preserves object identity, or a snapshot API the extension can be pointed at?
4. Should `refresh()` dispatch `cache_warming_decision` *before* `validateRun`, so an extension can at
   least observe a run that Pi is about to discard? Today the invalidation is invisible to extensions: the
   only evidence is a `.pi/cache-warm/log.jsonl` that stays empty.
5. `AgentSession.cacheWarmingStatus` (`agent-session.d.ts:414`, `cache-warmer.js:35-46`) already reports
   `{ state: "inactive", reason: "conversation context changed" }`, and `CacheWarmingStatus` carries `nextWarmAt`
   and the stopping `decision`. It is not on the extension context (`extensions/types.d.ts` names no cache-warming
   member). Is that deliberate, and would you expose it there - our gate can log what it decided, but it cannot
   tell an operator why Pi stopped warming without a field that already exists?
6. Is `CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY = 0.15` the right continuation estimate at the ratios your
   own catalogue prices? Because `warmCost` is the cache-read price of the same prefix, the idle bar needs
   `cacheWrite > 7.67 * cacheRead` and then a prompt of 31k-690k tokens across your entries
   (`claude-opus-4-5`: 137,931; `claude-sonnet-4-5`: 229,885; `claude-haiku-4-5`: 689,655), while the same model
   in the streaming phase clears at 4k-24k. The number it is applied to is `lastPromptTokens`, the previous
   turn's `input + cacheRead + cacheWrite` (`cache-warmer.js:3-12`, used at `:222`). Measured against our own
   traffic, 1.00% of turns (332 of 33,348) and 1 of 104 sessions clear the opus-class bar and 0.24% clear the
   sonnet-class one - but every one of those 332 belongs to `openai/gpt-5.6-luna`, which this fleet stopped using
   on 2026-11-29, while `auto` (31,793 turns, max 120,706) never reaches it. And it cannot reach it: the bar is
   above the `contextWindow` we declare for that route. And because the bar scales inversely with the declared
   price level, a truthful table for a discounted route moves it further out of reach, not closer - and on our
   route there is no price list to be truthful about at all (two self-hosted llama.cpp boxes, no invoice, no rate
   card), which makes the `$0.05` floor the whole economic policy for that model rather than a comparison with
   billing. Is the floor meant to work on a route where nothing is billed, or is a model with no price meant to be
   excluded from idle warming by design? Is 0.15 meant to sit that high, or is it calibrated for a continuation
   rate that does not match how idle sessions really resume?
7. When the economic bar for a model is larger than that model's own declared `contextWindow` - which is true of
   `rooter/auto` at your opus-class prices - would it be worth saying so explicitly, at the point of
   configuration, rather than returning `stop` once per session forever? An unreachable bar currently looks
   identical to an unreachable-but-accidental one, and our fleet spent a week instrumenting a warm path that was
   arithmetically closed from the start.

## What we do in the meantime

The fleet stays on `cacheWarming: "idle"` with our gate in observe mode, and it has never sent a warm. It got
there by backing out: `promptCache: { short: 1800 }` plus `CACHE_WARM_MODE=arm` was tried for 90 minutes
(home-ops `0cbefe7`) and reverted to observe (home-ops `9eac941`, whose recorded reason is "a Pi refresh only
warms idle sessions") - an operator decision against keeping idle sessions fresher than everyone else, not a
reaction to a scheduling bug. We are not asking for a behaviour change in Pi beyond the questions above, and we
are willing to change what our extensions append to the transcript if that is the cheaper fix - but we would
rather know which side the contract lives on before we restructure six extensions to find out.

One thing we found in our own package while writing this, so it is not mistaken for a fourth Pi defect: our
gate names the catalyst of the newest transcript entry that opened a request, and `pi-team-room` appends a
`pi-team-room-pulse` entry in the same second as a human turn, so a person's turn reads as `peer`. That is a
bug in our read and we are fixing it. It does not affect anything above - under this defect the ask is never
dispatched, so no catalyst read is ever consulted.
