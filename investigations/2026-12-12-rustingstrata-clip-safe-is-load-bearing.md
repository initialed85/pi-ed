# RustingStrata `clip_safe`: the guard is load-bearing, and why (2026-12-12)

**Question Ed asked:** is the `clip_safe` guard (my commit `615e254`) actually costing us cache hits,
or is it preventing something genuinely broken? He had suspected it was wrong for hybrid models.

**Answer: the guard is right, and it must stay — but on code reading, not on this A/B.** Forcing a
clip changed the output for an identical prompt, and `unpark_clipped` plainly fails to rewind the
recurrent state. What the A/B does *not* do is isolate that as the cause, because the engine turned
out not to be deterministic run-to-run at temperature 0 either. See "Is the instrument sound?".
This was previously unanswerable — see "What unblocked it" below.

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

The two control arms agree byte-for-byte **on the P-target step**. Arm B differs there, and its log
proves it took the clipped path rather than re-prefilling. Both arms reached an *identical* decision
point first — `keep 5454 of 5458 | saved 2814 | parked 3 [(0,2762),(0,13),(0,511)]` — and diverged
only at the reuse step.

**But this control is weaker than it looks, and the verdict below is provisional.** The same run
contains a counterexample to the determinism the control rests on. On the *first* step (`W-park`) —
identical prompt, identical noclipped config in A1 and A2, cold cache (`cached=0`) in both, so **no
clip was involved at all** — the three arms produced three different outputs:

| arm | `W-park` chars | `W-park` sha |
|---|---|---|
| A1 | 206 | `2e53419e7b253489` |
| A2 | 200 | `8e16fb0f6ac80989` |
| B | 201 | `107eaafa24cffc49` |

Two arms that differ by nothing but luck disagreed there. So the engine is **not** reliably
deterministic run-to-run at temperature 0, and a single A1/A2 agreement on one step does not
establish that output hashing is a sound instrument. `A1 != B` on P-target is therefore
*consistent with* clip corruption but does not isolate it — run-to-run variance could produce the
same signature. The noise floor was measured directly over 6 further noclipped replicates;
see "Is the instrument sound?" below for what that showed.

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
Nothing rewinds it. On a pure-attention model that would be harmless; on this hybrid it should
produce a wrong continuation.

**This is the load-bearing part of the conclusion, and it is a code-reading argument, not a
measurement.** The A/B was meant to confirm it empirically and turned out not to be able to (see
"Is the instrument sound?"). The reasoning stands on its own: `put(d, b, 0)` copies the whole state
buffer with no positional rewind, while the KV branch immediately below it does slice. Two branches
of the same loop treating "how far back does this go" differently is a bug whether or not a probe
demonstrates it.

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

## Is the instrument sound? No — and this is the part that matters

I set out to validate clip restore by output hashing, on the belief that pinning `temperature: 0`
bought determinism. **It does not.** Six replicates of the *identical* noclipped configuration, cold
prompt cache each time:

| replicate | `W-park` sha | `P-target` sha |
|---|---|---|
| 1 | `f153ed5808e1be7d` | `9d8363408b9c9174` |
| 2 | `01ab9ffd884b0337` | `0ff494130fae21d1` |
| 3 | `a793832319982178` | `07049be3a45efc2f` |
| 4 | `fc798c73769adbb0` | `6b9d835423aa6813` |
| 5 | `126dbed6180ee97e` | `c775e3bf7f189e6f` |
| 6 | `fc798c73769adbb0` | `22cd7374c651e5ff` |

**6 distinct `P-target` outputs out of 6.** The step the clip verdict rested on varies completely
under a config that differs by nothing. So `A1 != B` is exactly what you would expect from noise:
the earlier "control reproduces" was a single collision, and noise replicate 2 independently produced
the same `0ff49413` sha that A1 and A2 shared.

**Consequence: the A/B proves nothing about clipping, in either direction.** The guard is still
correct to keep — but on the code-reading argument above, not on this measurement.

Which means my *original* t1 finding ("the engine is non-deterministic run-to-run, so output hashing
cannot settle it") was **right**, and tonight's supposed correction of it was wrong. I had one 3/3
agreement on an ~8k prompt, generalised it to a property of the engine, and built a verdict on it.
Two lessons, both about the shape of the error rather than the arithmetic:

- One reproducing pair is not a determinism proof. The control has to be *repeated*, and the number
  of distinct outputs under a null config is the thing to measure before trusting any difference.
- I found the counterexample in data I had already committed — it was sitting in the `W-park` row of
  my own evidence files, one column over from the row I was quoting. Reading only the row that
  supported the conclusion is how a wrong verdict survives review.

Unresolved: *why* temp 0 does not reproduce here. Two candidates were eliminated by direct test:

- **Not** per-request temperature being ignored — a server started `--temp 0 --top-k 1 --min-p 0
  --presence-penalty 0` still varied across runs (`g1..g3.json`).
- **Not** a cold-start artefact either. In that same run, probe 2 hit the *same server process* as
  probe 1 (no restart between them) and `W-park` reproduced (`301c74ae` twice) while `P-target`
  still differed — `e38db224` vs `143dd0d3`, both at `cached=13`. So the variance is per-request,
  not merely per-process: **holding one warm session open does not buy determinism**, which rules
  out the obvious "keep a connection and compare" instrument design.
- **Not** MTP speculative decoding — `--mtp 0` with greedy still gave 4 distinct outputs
  (`nomtp-*.json`).

That leaves something in the expert-cache / MoE residency path (this box runs `STRATA_KV_GROW_MOE=1`
with CPU-offloaded experts), which is consistent with the CPU thrash and varying expert-hit rates
seen throughout this investigation. Not proven; it is the remaining suspect.

Also unavailable over HTTP regardless: `/v1/score` does not exist and `logprobs:true` returns null,
so teacher-forced logits was never an option.

Until that is settled there is **no** working instrument for clip-restore soundness on this
deployment, and t5 stays unimplemented.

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

**And I shipped bug #1 again afterwards.** A later driver (`rebuild-clean.sh`) contained the same
`cargo build ... | tail -4; echo $?`, and when its delayed output arrived it printed
`cargo: command not found` followed by `build_exit=0` and *"absent from binary: good, artifact
matches source"*. No build had run. The conclusion happened to be true — verified separately —
but the check that asserted it was vacuous. Worse, re-verifying it the obvious way reproduced bug
#2: `verify-artifact.sh` used the anchored `grep -cx 'STRATA_FORCE_CLIP'`, a detector my own write-up
calls a false negative, and printed `0 = clean`.

What finally settled it was not either detector but a **positive control**: enumerating every
`STRATA_*` name in the binary returned ~200 real env vars (`STRATA_KV_GROW_MOE`, `STRATA_SPEC_SNAP`,
…) with `FORCE_CLIP` absent. That proves the extraction can see such names at all, so the absence
means something. Also confirmed independently: 0 `FORCE_CLIP` matches in `src/`, binary mtime newer
than every `.rs`, and `readlink /proc/<pid>/exe` equal to the built artifact — so the process
serving traffic *is* the clean binary.

**A cleaner positive control turned up afterwards**, in the log of `rebuild-clean2.sh` (the valid
build; preserved here). It used the *unanchored* detector on both sides of a real rebuild — which
took 2m30s and printed genuine cargo output, so `build_exit=0` was earned, not inherited from
`tail`:

```
binary FORCE_CLIP hits (expect 1 before rebuild): 1     <- detector reports a POSITIVE
...
    Finished `release` profile [optimized + debuginfo] target(s) in 2m 30s
build_exit=0
binary FORCE_CLIP hits: 0                              <- and a real NEGATIVE after
clean: artifact matches source
artifact mtime: 2026-12-12 01:35:05
```

Same detector, 1 then 0 — so the `0` is evidence rather than a missed detection. And that mtime is
the same file `verify-artifact.sh` found the live process executing, which ties the clean build to
what is actually serving traffic now.

The generalisable rule: a negative result from a detector is only evidence once you have seen that
detector report a positive. Both bugs here were the same mistake — trusting a check whose failure
mode had not been characterised.

## Cleanup state

- Test patch reverted; `git status --porcelain` in `/home/edward/src/RustingStrata` is empty.
- Binary rebuilt from clean source (2m30s, real exit code via `pipefail`), artifact has **0**
  `FORCE_CLIP` hits, mtime `2026-12-12 01:35:05`.
- `:8088` back up on the shipped guard, no test flag in the process env. Verified generating, and
  verified caching still works: same 12,031-token prompt cold 5.85s -> warm 0.42s with
  `cached=12027`, decode 107.8 tok/s, expert hit 99.7%.
- VRAM back to 17,070,583,808 B used.