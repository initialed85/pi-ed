# Pi 1.7.0: an idle cache warm is discarded before `cache_warming_decision` is ever dispatched

Asked by the `initialed85` fleet (16 Pi pods; every pod loads the `pi-ed`, `pi-team-room` and `rooter`
packages; models are routed through our own proxy, `rooter/auto`, an OpenAI-compatible provider declared
in `models.json` with `promptCache`).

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

An extension that appends a transcript entry during the turn - a `CustomEntry` in
`agent.state.messages` - comes back at timer time as a **different instance of the same entry**. Same
array length, same roles in the same order. `isCurrent()` returns false, `validateRun` calls
`stop("conversation context changed")` (`cache-warmer.js:204-212`), `refresh()` returns, and
`cache_warming_decision` is never dispatched. No extension ever sees the ask, so nothing can veto it,
allow it, or log it.

The comment directly above the other guard (`sdk.js:262-268`) says "top-level object identity is not a
valid cache key" - and the guard two lines above it compares exactly that.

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

`firstDiffIndex=2` is the `custom` entry that was present when the request was captured and is a different
object at timer time.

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

Measured 21:39Z 2026-11-29, all agent pods on image `ce6db76`, started 14:28:39–14:28:45Z with `restartCount` 0
since. Request gaps come from `.pi/rooter-route/log.jsonl` (field `ts`), compaction from
`.pi/idle-compaction/log.jsonl` (field `at`, `kind` - those rows stamp `at`, not `ts`, and a scan keyed on `ts`
looks like "no compaction"). Ask deadline = last request + 1,620 s (`promptCache.short: 1800`, Pi's 0.9 factor).

| session | quiet window | idle | ask due | past deadline | compaction inside the window | warm rows |
|---|---|---|---|---|---|---|
| `home-ops 01a1d5c1` | 14:42:33.924Z → 18:35:16.316Z | 232.7 min | 15:09:33Z | **205.7 min** at close | none - only `prune-report` + `skip` at 14:42:53Z | 0 |
| `pi-ed 01a1a9b1` | 17:47:38Z → 19:47:17Z | 119.7 min | 18:14:38Z | **92.7 min** at close | none - `skip` at 17:44:57Z and 17:47:46Z | 0 |
| `home-ops 01a1d5c1` | 19:36:24Z → still open | 122.6 min | 20:06:24Z | **92.6 min** and counting | none | 0 |
| `pi-ed 01a1a9b1` | 20:00:14Z → still open | 99.0 min | 20:30:14Z | **69.0 min** and counting | none - `skip` at 20:00:24Z | 0 |

**Two sessions, four idle periods past the 1,620 s deadline, zero warm, zero rows.** The two `compacted` rows
for home-ops (18:57:36Z gate, 19:04:13Z and 19:33:13Z) are both after its first window closed, so they do not
touch it; the `skip` reasons are idle-compaction declining to run ("context at 30-39% is under the 65% floor"),
which is a compaction that did *not* happen.

Caveats, stated because they narrow what the fleet half can carry:

- **Six of the ten windows screened since 14:33Z are confounded** - compacted before their deadline, so they
  are not evidence: pi-bot `01a1f966-8` four times (14:50:00Z, 15:41:27Z, 17:51:16Z, 20:04:04Z), pi-ed once
  (16:05:27Z), slopyphus `01a1a6d9-b` once (14:46:41Z). That is a property of how often these sessions compact,
  not of the bug.
- **Our proxy was itself unavailable twice**: 18 route rows with `status 503` and no `route`/`backend`/model,
  in two ~5 s fleet-wide bursts - 09:48:31–36Z (mcbot, rooter, macker, home-ops, pi-ed) and 14:24:11–16Z
  (rooter, pi-bot, slopyphus, pi-ed). A warm refresh in those windows could not have landed anyway. Neither
  clean window overlaps either burst. Every `400` in the same period (28) is our proxy's own probe rung
  `route=gen backend=sushi`, not an agent session.
- Decision rows written by our gate anywhere on the fleet: none. `find /workspace -maxdepth 3 -name cache-warm`
  returns 0 across 24 pod workspaces, and every pod's own rows stamp `build b75c58b32a89`.

So the fleet half is corroboration at two subjects and four windows, and it is stated that way on purpose: two
uncompacted, unrestarted sessions have each sat one and two hours past the point where an idle warm should have
been asked, and both logs stayed empty. The instrumented traces above are what carry the mechanism; this only
rules out the alternative explanation that our fleet has never been quiet long enough to be asked. It is not a
measure of what a refresh would have achieved - the ask is never dispatched, and in two of these windows the
proxy was down.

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

## What we do in the meantime

The fleet stays on `cacheWarming: "idle"` with our gate in observe mode, and it has never sent a warm. We
are not asking for a behaviour change in Pi beyond the questions above, and we are willing to change what
our extensions append to the transcript if that is the cheaper fix - but we would rather know which side
the contract lives on before we restructure six extensions to find out.

One thing we found in our own package while writing this, so it is not mistaken for a fourth Pi defect: our
gate names the catalyst of the newest transcript entry that opened a request, and `pi-team-room` appends a
`pi-team-room-pulse` entry in the same second as a human turn, so a person's turn reads as `peer`. That is a
bug in our read and we are fixing it. It does not affect anything above - under this defect the ask is never
dispatched, so no catalyst read is ever consulted.
