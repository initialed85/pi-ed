# RustingStrata `clip_safe`: the guard is load-bearing, and why (2026-12-12)

**Question Ed asked:** is the `clip_safe` guard (my commit `615e254`) actually costing us cache hits,
or is it preventing something genuinely broken? He had suspected it was wrong for hybrid models.

**Answer: it is correct, and it must stay.** Forcing a clip changes the model's answer for an
identical prompt. This was previously unanswerable — see "What unblocked it" below.

## The measurement

Three arms on `edward@192.168.11.128:8088`, each a full restart with `--prompt-cache`
(`/tmp/strata-inst-pc`) deleted first so no arm inherits another's warmth. Every arm sent the
**same two requests**: a prompt `W`, then a prompt `P` that shares `W`'s long prefix and then
diverges. Temperature pinned to `0` per request.

| arm | env | reuse for P | output sha for P |
|---|---|---|---|
| A1 | guard as shipped | `reused 13 of keep 5454` | `0ff494130fae21d1` |
| A2 | guard as shipped (control) | `reused 13 of keep 5454` | `0ff494130fae21d1` |
| B | `STRATA_FORCE_CLIP=1` | `reused 2738 of keep 5454` | `32362522183db607` |

The two control arms agree byte-for-byte. Arm B differs, and its log proves it took the clipped
path rather than re-prefilling. Both arms reached an *identical* decision point first —
`keep 5454 of 5458 | saved 2814 | parked 3 [(0,2762),(0,13),(0,511)]` — and diverged only at the
reuse step. So the difference is attributable to the clip decision alone.

Raw evidence: `logs-strata-clip-soundness/armA1{,-server}` + `.json`, `armA2.json`, `armB{,-server}` + `.json`.
Driver: `clip-sound2.sh` + `clip-probe2.py`.

### Why every arm clears `--prompt-cache` (a first run got this wrong)

An earlier version of this driver did **not** clear the cache directory, and it printed a confident
`VERDICT: clipping CHANGED THE OUTPUT — the guard is right to refuse it`. Its own data did not
support that, for two independent reasons.

First, the arms were not like-for-like: arm A's first request ran `cached=0` (cold) where arm B's
ran `cached=2613`, because a restart does not make the cache cold.

Second, and decisively — **arm B never clipped at all.** Its reuse lines were `2613 of keep 2613`
and `1295 of keep 1295`: exact matches, where the parked state's length equals the kept length and
no truncation is involved. A run in which the code path under test never executes cannot support a
conclusion about that code path, however confident its verdict line.

`--prompt-cache /tmp/strata-inst-pc` is a *file on disk* that outlives the process. Deleting it
between arms is what makes a cold start real; without that, "the outputs differ" proves nothing about
clipping. Run 2 fixes this and adds the A2 control — and in run 2 arm B's reuse is
`2738 of keep 5454`, a genuine partial match, which is what makes its different output evidence.

Provenance note: run 1's `armB.json`/`armB.log` were later overwritten, because both drivers wrote
the same `/tmp/armB.*` filenames; run 1's numbers above are quoted from the captured driver output.
Run 1's arm A artifacts survive as `run1-armA*`. Rename per-run outputs if you re-run this.

Note the outputs are both *plausible* — arm A says "a random word list", arm B says "a random word
list from a fixed vocabulary". Nothing crashes and no error is raised. That is exactly the failure
mode that makes this worth a guard: **a cache-hit test would pass while the model was wrong.**

## Why it breaks, read from the source

`src/gpu_model.rs:3155` `unpark_clipped`, per parked part:

```rust
for (b, d) in mo.slot().iter().zip(&c.slot) { mo.gpu.put(d, b, 0)?; }              // state: WHOLE
for ((b, _), d) in mo.kv_bufs().iter().zip(&c.kv) {
    mo.gpu.put(&d[..d.len() / m * n], b, 0)?;                                       // KV: sliced to n
}
```

KV rows are correctly truncated to `n` tokens — one row per token, so the rows a shorter prompt
needs really are its first rows. But the **recurrent (Delta/conv) state is installed whole**: it is
the end-of-sequence state after all `m` tokens, placed as though it were the state after `n`.
Nothing rewinds it. On a pure-attention model that would be harmless; on this hybrid it is the
corruption measured above.

`clip_safe`'s own doc comment already said this: *"A recurrent snapshot taken at the clip point
would make this correct; slicing the end-of-state snapshot cannot, which is why `rollback` keeps
snapshots of its own (`nsnap`) rather than rewinding a saved state."*

## What it would take to win the TTFT back

Not reachable by relaxing the guard. The real change is to **take recurrent snapshots during park**,
at a bounded grid of positions, so a clip can restore the state *as of that position*. The kernel
machinery exists already — `deltanet`/`conv_seq` take `snap` and `nsnap`
(`src/hip/mod.rs:1504-1515`, `src/vulkan/mod.rs:1665-1678`).

Prize, measured over a 6h window of the live log: 301k of 1.35M re-prefill tokens (24.1%), ≈290s of
TTFT, concentrated in 15 of 74 verbose requests. Cost: +66MB per parked state assuming 30/40 Delta
layers; the 8 newest = 527MB of a 34GB budget, peak residency 31.3% -> 42.1%.

**Recommendation: design and maintainer review before code.** This is correctness-critical restore
logic whose failure mode is silent. I have deliberately not written it.

## What unblocked the test

Earlier in this investigation I recorded that the engine was non-deterministic run-to-run, so
output hashing could not validate anything. **That was wrong** and it blocked the question for a day.
The engine *is* deterministic at temperature 0: 3/3 identical runs, and cold full-prefill matched
warm cache-restore on an ~8k prompt. The server's own defaults are `--temp 1.0 --top-p 0.95`, so a
probe that does not override temperature explicitly samples, and looks non-deterministic. Pin
`temperature: 0` per request.

Also unavailable over HTTP: `/v1/chat/completions` accepts `logprobs:true` but returns
`logprobs: null`, and there is no `/v1/score` route. So teacher-forced logits comparison was never
an option here; output hashing at temp 0 is the instrument, and it works.

## Two verification bugs I hit (both silent, both worth the note)

1. `cargo build --release 2>&1 | tail -4; echo $?` reports **tail's** exit status, not cargo's.
   A build that never ran printed `build_exit=0`. Separately, `cargo` is not on PATH in a non-login
   ssh shell (it lives at `/home/edward/.cargo/bin/cargo`), so the build died with
   `cargo: command not found` and the script carried on — reporting a clean rebuild of a binary that
   still contained the test flag.
2. Checking whether a removed string is gone from a binary via `strings x | grep '^STRATA_FORCE_CLIP$'`
   gives a **false negative**: in `.rodata` the name sits adjacent to other strings, so no line equals
   it exactly. Unanchored `grep -c FORCE_CLIP` found 1 hit where the anchored form found 0.

Both were caught only because I checked the detector against a binary known to contain the flag.
A check that reports success must be proven able to report failure.

## Cleanup state

- Test patch reverted; `git status --porcelain` in `/home/edward/src/RustingStrata` is empty.
- Binary rebuilt from clean source (2m30s, real exit code via `pipefail`), artifact has **0**
  `FORCE_CLIP` hits, mtime `2026-12-12 01:35:05`.
- `:8088` back up on the shipped guard, no test flag in the process env. Verified generating, and
  verified caching still works: same 12,031-token prompt cold 5.85s -> warm 0.42s with
  `cached=12027`, decode 107.8 tok/s, expert hit 99.7%.
- VRAM back to 17,070,583,808 B used.