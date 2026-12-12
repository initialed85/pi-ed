# Parking behaviour and fork-workflow reuse (2026-12-12)

Isolated runs on `edward@192.168.11.128`, one RX 9070 XT. My own port (8087), my own prompt-cache
file, nothing else on the GPU. home-ops cleared the window; 8088 restored afterwards.

## One root cause behind both symptoms

An earlier draft of this note called the MTP effect and the fork effect separable. They are not —
they are the same `retain` rule firing on two different states, and the full `parallel=1` log shows
it directly. Tracking whether the prompt-only `6983` state exists at each `cache_begin`, alongside
`7035` (6983 + 52, the reply-inclusive state):

```
parallel=1 (mtp 2)               parallel=2 (mtp 0)
09:34:55  6983:yes  7035:no      09:33:47  6983:yes  7035:no
09:34:58  6983:NO   7035:yes     09:33:50  6983:yes  7035:no
09:35:01  6983:NO   7035:yes     09:33:53  6983:yes  7035:no
09:35:05  6983:NO   7035:yes     09:33:57  exact match (6983, 6983)
09:35:08  6983:yes  7035:yes     09:33:59  exact match (7023, 7023)
```

Under MTP the request parks a **reply-inclusive** state (7035), and because `7035.starts_with(6983)`
the same `retain` clause deletes the prompt-only state that an exact repeat needs. With MTP off only
prompt-only states are ever parked, nothing extends anything, and exact matches survive. So the
config difference is only *which state gets parked*; the destructive rule is identical, and it is the
same rule that deletes a fork's ancestor.

**One fix addresses both:** stop deleting a prefix-extending state. That keeps the prompt-only state
alive under MTP and keeps a forked ancestor alive for its siblings.

There is a **second container** worth naming, because it can mask the bug: `self.sys`/`sys_owner` is a
single per-owner "stash" for one state (meant for the system prompt), separate from the `parked`
list. It rescues some repeats — in the MTP run, `R1_repeat_P_again` hit 99.9% with `parked [(0,
6991)]` *(no exact match)* purely because `stash 6939` still held the right prefix. But it is not a
reliable substitute: across the multi-session runs the stash held a real (>100-token) prefix on **0 of
29** `cache_begin` lines, and only 2 of 7 in the fork run (29%). So the stash occasionally hides the
problem rather than solving it, and it is why a repeat can hit immediately after a request and then
miss the moment another session intervenes.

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

So an image request no longer evicts another conversation's prefix. **The #332 class is fixed**, and
the mechanism is visible directly: during the image request every parked state reports
`fits=false` (the draft head is aside), and on the next text request the same state reports
`(0, 6983, 6983, true)` and is reused in full. The states are **skipped, not dropped** — which is
exactly what `62972b3` replaced the old `self.parked` clear with.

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

**One part of this I cannot yet explain, and did not want to leave implied as solved.** The ancestor's
disappearance is consistent with the `retain` rule: the parked list holds `(0, 13256, 13256)` at branch
A and one second later holds no 13256, only `(0, 13277, …)`, and 13277 extends 13256. But a *later*
step does not fit that story. At `V1_branch_A_again` the list contains `(0, 13277, 13268)` — a 13277
state matching only 13268 — meaning branch A's own 13277 state is gone too, and branch B's is what
remains. Both branches' states are 13277 tokens with *different* ids, so none of `retain`'s three
clauses (`old.ids == pk.ids`, `pk.ids.starts_with(&old.ids)`, same shape + owner) obviously deletes one
of them. There is a second deletion path here that I have not found; the recorded fix direction may be
necessary but is probably not sufficient.

## Fix direction (not implemented)

Effectively one change, plus an optional tidy-up:

1. **Keep the ancestor.** Make the retain rule not delete a prefix-extending state — or at least not
   when it is the only fully-matchable state for its shape. It is the cheapest state in the list (a
   prefix), it is bounded by `cache_ram`, and it is the only state a sibling branch or an exact
   repeat can match *without* clipping. This should fix forks and the MTP repeat loss together.
2. **Optional:** park at the prompt boundary under MTP too, so the reply-inclusive variant is never
   the only thing on offer. With (1) in place this is belt-and-braces rather than required.

Both are correctness-adjacent and touch silent-failure territory, so they want review before code —
the same reason the `clip_safe`/t5 restore work was left unimplemented.

## Evidence

`logs-strata-parking/`: `p1mtp0*`, `p1mtp2*`, `prod_p1mtp2*`, `ctrl_p1mtp0*` (each `.txt` results +
`-server.log`), plus earlier `p1*`/`p2*` from the parallel run. Drivers: `bench-park.py`,
`bench-fork.py`, `bench-realfork.py` with their `.sh` wrappers.

Limits: n=1 per scenario, single models, 13k-token contexts (not the fleet's 80–100k), and the
concurrent cases were only two-way.
