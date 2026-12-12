# Parking behaviour and fork-workflow reuse (2026-12-12)

Isolated runs on `edward@192.168.11.128`, one RX 9070 XT. My own port (8087), my own prompt-cache
file, nothing else on the GPU. home-ops cleared the window; 8088 restored afterwards.

## Does an image prompt still drop everyone's parked state? No — #332 holds

The `#332` fix (`62972b3`, *"an image prompt no longer drops every conversation's parked state"*)
removed a `self.parked` clear from `forget_saved` and replaced it with the `parts_fit` predicate, so a
state that does not fit is *skipped and left parked* rather than dropped.

Measured: park a text session, send an image request, re-send the text session.

| step | parallel=2 | parallel=1 (mtp 2) |
|---|---|---|
| text parked | 99.9% | 99.9% |
| image request | 18.3% (cold) | 0.0% |
| **text again, after the image** | **99.9%** | **99.9%** |
| image again | 94.4% | 0.0% |

So an image request no longer evicts another conversation's prefix. **The #332 class is fixed.**

## Parking across four sessions: fine, and not a displacement problem

Four distinct ~7k-token sessions, each parked, then each re-requested:

| config | P1 park | P2 re-hit | P3 four concurrent | P4 re-hit |
|---|---|---|---|---|
| parallel=2 | 0.0–0.2% | **4/4 at 99.9%** | **4/4 at 99.9%**, 2.26 s total | **4/4 at 99.9%** |
| parallel=1, mtp 2 | 0.0–0.2% | **0/4** (all 0.2%) | 0/4, serialised 13.18 s | **0/4** |

Four states coexist happily; parking is not a per-slot singleton. The `parallel=1` column is the
park-boundary effect below, not displacement.

## The parked state's boundary depends on MTP

Same prompt sent twice, with `parallel` held at 1 so MTP is the only variable:

| config | first | repeat |
|---|---|---|
| `--parallel 1 --mtp 0` | 0.0% | **99.9% (0.69 s)** |
| `--parallel 1 --mtp 2` | 0.0% | 99.9% *while nothing intervenes* |

Once an intervening request parks state, a repeat under MTP-on misses. The reason is visible in the
`cache_begin` decisions: under MTP-on the *parked* states are the prompt **plus the reply**, and the
gap is the completion length exactly —

```
MTP on : (7035, 6983) (6988, 6936) (7032, 6980) (7075, 7023)   <- all +52, the reply
MTP off: (6980, 6980) (6983, 6983) ...                          <- exact
```

A repeat of the prompt then matches `p.ids.len() - 52` tokens, which is a *partial* match, and
`clip_safe` refuses to clip a state carrying recurrent state on this hybrid model — so it re-prefills.
Counting decisions either way (28 per config): **parallel=2, 57% had a >100-token state reusable
without clipping; parallel=1 + mtp 2, only 4% did, and 71% were clip-only.**

Note the earlier `--parallel 1 vs 2` comparison was *confounded*: `resolve_flags` forces `mtp=0`
whenever `parallel>1`, so "parallel=2 fixes it" was really "MTP off fixes it".

## Fork workflow: the ancestor survives exactly one branch

Faithful test — ancestor turn parked, then two branches that each *append a new user message* to the
same ancestor (the previous attempt concatenated the tail onto one string, which BPE-merged the join
and left the ancestor 2 tokens short; that was a bug in the test).

Config `--parallel 1 --mtp 2` (production-like), 13.2k-token ancestor:

| step | cached | wall |
|---|---|---|
| ancestor (cold) | 0.0% | 6.32 s |
| **branch A** (first child) | **99.8%** | **0.89 s** |
| **branch B** (sibling) | 0.1% | **6.10 s** |
| branch A again (identical) | 0.1% | 6.08 s |
| A and B concurrent | 100.0% / 0.1% | 0.66 s / 6.76 s |

`--parallel 1 --mtp 0` behaves identically (0.98 s then 5.77 s), so this is not the MTP issue.

**One branch rides the prefix, then the ancestor is gone.** The server log says so directly:

```
[09:43:28] branch A: parked [(0, 13256, 13256, true), ...]   <- ancestor, FULL match, reused
[09:43:29] branch B: parked [(0, 13277, 13268, true), (0, 13308, 13260, true), ...]
                                                             <- no 13256: the ancestor is gone
```

The cause is `insert_parked`'s dedup (`src/gpu_model.rs:2880`):

```rust
self.parked.retain(|old| !(old.same_shape(&pk) && old.owner == pk.owner
    && (old.ids == pk.ids || (!old.sys && pk.ids.starts_with(&old.ids)))));
```

A new state whose ids *extend* an older one deletes that older one — correct for a strictly linear
conversation (the child supersedes its parent), wrong the moment the conversation forks, because the
parent is exactly what every sibling needs. The ancestor is also the cheapest state to keep: it is a
prefix, and it is the only one a sibling can match *fully*, so nothing needs clipping.

So the desired outcome ("both branches ride the pre-established prefix, prefilling only the delta")
**is not achieved today**: exactly one branch does, at 0.89 s instead of 6.1 s — a 7× win on that
branch and a total loss on the rest.

There is a second, smaller consequence: once several 13k states are parked, even a repeat of one
branch's own prompt matched only 13268 of 13277 — partial, clip-refused, miss. So the cache does not
degrade gracefully under branching, it falls off a cliff.

## Fix direction (not implemented)

Two separable changes, neither written:

1. **Keep the ancestor.** Make the retain rule not delete a prefix-extending state when it is the
   only fully-matchable state for the shape — or simply keep ancestors (bounded by `cache_ram`, and
   the smallest states in the list). This alone should make every sibling fork reuse the prefix.
2. **Fix the parked boundary under MTP** so a completed turn parks at the prompt boundary, or so an
   exact-prompt repeat can match a state that has the reply appended. This is the `+52` effect and it
   is independent of forking.

Both are correctness-adjacent and touch silent-failure territory, so they want review before code —
the same reason the `clip_safe`/t5 restore work was left unimplemented.

## Evidence

`logs-strata-parking/`: `p1mtp0*`, `p1mtp2*`, `prod_p1mtp2*`, `ctrl_p1mtp0*` (each `.txt` results +
`-server.log`), plus earlier `p1*`/`p2*` from the parallel run. Drivers: `bench-park.py`,
`bench-fork.py`, `bench-realfork.py` with their `.sh` wrappers.

Limits: n=1 per scenario, single models, 13k-token contexts (not the fleet's 80–100k), and the
concurrent cases were only two-way.
