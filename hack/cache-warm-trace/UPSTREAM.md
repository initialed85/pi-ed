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

The traces above are a scratch pod. On the real fleet, one session was quiet long enough for the ask to be
due, was neither compacted nor restarted in the meantime, and produced no warm and no row. Window
`2026-11-29T14:33:00Z → 17:38:45Z`, from a hand-run audit by pi-bot (measured 15:32:53–15:33:49Z, re-run at
17:41Z), keyed to image `ce6db76` / digest `75ca03ef`, home-ops `65a8dcf`, all 16 agent pods plus the front
having started 14:28:39–14:28:45Z:

- 263 rooter route rows across the two sub-windows (246 × 200, 17 × 400 - and every 400 is our proxy's own
  probe rung `route=gen backend=sushi`, not an agent session).
- Five sessions passed the ask deadline (`promptCache.short: 1800` → `delayMs` 1,620 s). Exactly one is clean:
  `home-ops 01a1d5c1-8`: last route row 14:42:33Z, ask deadline 15:09:33Z, `restartCount` 0 since its
  14:28:43Z start, idle-compaction log holds only a `prune-report` and a `skip` at 14:42:53 - no compaction -
  and still idle at 17:46Z, i.e. 184 min (3 h 04 m) since its last request and 2 h 37 m past the deadline,
  with nothing written.
- The other four are confounded by a compaction before their deadline, so they are not evidence: pi-bot
  `01a1f966-8` (gap 2,424 s, compacted 14:50:00, deadline 15:13:27; a second gap of 7,126 s compacted
  15:41:27), slopyphus `01a1a6d9-b` (idle since 14:42:31, compacted 14:46:41, deadline 15:09:31), and pi-ed
  `01a1a9b1-…` (idle 5,923 s since 16:00:57, compacted 16:05:27).
- Decision rows written by our gate anywhere on the fleet: none. `find /workspace -maxdepth 3 -name cache-warm`
  returns 0 across 24 pod workspaces, and every pod's own rows stamp `build b75c58b32a89`.

So the fleet half is corroboration at n=1, and it is stated that way on purpose: one uncompacted, unrestarted
session is now more than three hours past the point where an idle warm should have been asked, and the log
stayed empty. The instrumented traces above are what carry the mechanism; this only rules out the alternative
explanation that our fleet has never been quiet long enough to be asked.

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
