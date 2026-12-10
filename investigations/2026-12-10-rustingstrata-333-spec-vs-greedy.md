# RustingStrata #333 — HIP spec decoding disagrees with greedy (Qwen4-35B-A3B)

Written 2026-12-10 by `pi-ed`/`issue-333`, after the second round of measurements. Everything below
was measured on edward-desktop; nothing here is inferred from a test's name.

Issue: <https://github.com/RustingStudio/RustingStrata/issues/333> — OPEN, retitled
"hip: qwen4_image_prompt_after_cached_system_prompts misses its 1e-2 bound by ~60x (vulkan is exact)".

Comment order (ids matter, the thread is long):

| id | who | what |
|---|---|---|
| 7550830446 | Vasyl | first report |
| 7552721151, 7552876922 | me | evidence + provenance |
| 7553235529 | me | **correction** — an earlier diagnosis of mine was wrong |
| 7558464245 | Vasyl | residency explains the greedy drift; the real bug is spec != greedy; asked for `gemvn_matches_gemv` on HIP, then the whole `kernels` suite |
| 7559283865 | me | those results: `gemvn_matches_gemv` passes; suite has exactly one failure, F8_E4M3 |
| 7560309519 | Vasyl | that failure was a missing tensor scale in the WMMA f16 GEMM epilogue, fixed in `71c8bf1d`; asked which of the two `spec_matches_greedy` sub-runs fails, and whether `STRATA_FIXED_EXPERTS=1` moves the split index |
| 7562246210 | me | **latest** — both sub-runs fail (table below); F8 fix confirmed; one unexplained init flake |

## Where the bug actually is

`qwen4_gpu_matches_cpu` has two parts, and only the second one fails:

1. CPU vs GPU logits, 15 rows (`hip row 0..14`): **passes**. `argmax` identical on every row,
   `max |dlogit|` 0.1989–2.3592 against a tolerance of `0.1 x range` ≈ 2.2–3.0. So the GPU is not
   simply computing wrong logits on the prefill.
2. `spec_matches_greedy(&m, &tok)` — the last thing the test does, at `tests/gpu_model.rs:493`:

```rust
// fn spec_matches_greedy (tests/gpu_model.rs:449)
for (split, (bk, gpu)) in [false, true].into_iter().flat_map(|sp| common::backends()...) {   // :451
    ...
    for short in [short, 1] {
        let plain = run(0, short).0;                       // greedy, 1 row per step
        for k in [1, 2, 3] {
            let (spec, (made, ok)) = run(k, short);        // verify k rows at a time
            eprintln!("short {short} k {k}: drafts accepted {ok}/{made}");
            assert_eq!(spec, plain, "short {short} k {k}");  // :493  <-- the failing comparison
            if k == 1 && short > 1 { assert!(3 * ok >= made, "acceptance {ok}/{made}"); } // :496
        }
    }
}
```

So the failed comparison is "speculative decode output" vs "plain greedy output", not a numeric
tolerance. The `assert_eq!` sits inside the `for split` loop, which is why an unmodified run only
ever shows you `split false`: it aborts before `split true` is even loaded.

## The measurement that answers Vasyl's question

Plain greedy differs from itself between configurations — that is the residency effect he described
(experts are summed on the CPU in a different order, near-ties flip). So the index where spec and
greedy first disagree moves. It moves, but **both** sub-runs fail, and `k` never changes the index:

| config | split | short | first mismatch index | spec vs greedy at that index | drafts accepted |
|---|---|---|---|---|---|
| baseline | false | 32 | 1 | 623 vs 760 | 24/34 |
| baseline | false | 1 | 15 | 279 vs 48681 | 21/34 |
| baseline | true | 32 | 2 | 279 vs 264 | 27/35 |
| baseline | true | 1 | 13 | 18144 vs 3078 | 11/25 |
| `STRATA_FIXED_EXPERTS=1` | false | 32 | 15 | 279 vs 48681 | 13/25 |
| `STRATA_FIXED_EXPERTS=1` | false | 1 | 1 | 623 vs 760 | 23/34 |
| `STRATA_FIXED_EXPERTS=1` | true | 32 | 23 | 21588 vs 25878 | 17/30 |
| `STRATA_FIXED_EXPERTS=1` | true | 1 | 1 | 623 vs 760 | 28/36 |

`k=1,2,3` give the same index and the same token pair in every row (so it is not draft-length
dependent), and acceptance is high (11/25 … 28/36), so the draft head is producing plausible tokens
and the batched verify disagrees at a near-tie. The flipping pairs are the same two in both
configs — `623` vs `760` and `279` vs `48681` — reached in a different order, which is why the
"index moves" result is weaker evidence than it looks.

How the table was obtained, since the unmodified test cannot produce it: a copy of
`tests/gpu_model.rs` with `:493` and `:496` turned into prints (`RESULT …`/`ACCEPT …` lines), run
three times (unmodified + `FIXED_EXPERTS=1`, instrumented + `FIXED_EXPERTS=1`, instrumented
baseline), then `cp /tmp/gpu_model.rs.orig tests/gpu_model.rs` and `git status --porcelain` empty.
The unmodified run cross-checks the first `FIXED_EXPERTS=1` row: it panics at `:493` with
`short 32 k 1` on `backend hip, split false`, and its `left`/`right` first differ at index 15,
`279` vs `48681`.

Runs are not independent: the expert placement profile
`~/.cache/rusting_strata/profile-qwen4exp-40x256-912.f32` persists and adapts, which is why
`FIXED_EXPERTS=1` changed acceptance from 24/34 to 13/25 at `split false short 32`. Note also that
with `STRATA_FIXED_EXPERTS=1` the single-device run still reports 8345/10496 experts resident, the
same count as baseline.

Earlier residency figures, kept because they explain why greedy moves at all (3 runs each,
deterministic):

| setting | resident experts | greedy prefix | acceptance |
|---|---|---|---|
| free device (no `STRATA_EXPERT_MB`) | 8604/10240 then 8345/10496 | `271, 760, 3255, 10695, …` | 9/23 – 11/24 |
| `STRATA_EXPERT_MB=8192` | 5444/10240 then 5430/10496 | `271, 623, 264, 24832, …` | 24/34 |

Both settings still failed spec == greedy: two separate defects, which is why the residency answer
did not close the issue.

## F8_E4M3: fixed upstream and verified

At `6a05729` the whole `kernels` suite on HIP was `45 passed; 1 failed; 4 ignored`, the failure being

```
thread 'tensor_scale_applies_to_all_gpu_ops' panicked at tests/kernels.rs:2601:17:
hip F8_E4M3 gemm_dense act=0 scaled: rel err 2.6000028
```

inside `fn tensor_scale_applies_to_all_gpu_ops` (line 2513), against

```rust
assert!(e <= 5e-4, "{bk} {} gemm_dense act={act} scaled: rel err {e}", ty.name());
```

Vulkan passed the same test on the same file; HIP gave the identical `2.6000028` whether the serve
held 16.2 GB or nothing. Vasyl's diagnosis: rel err 2.6 is exactly what a missing `-0.625` tensor
scale looks like. Fix in `71c8bf1d`:

```
git show 71c8bf1d -- src/cuda/kernels.cu
-                    float v = accw[mt * NTW + nt][i];
+                    float v = accw[mt * NTW + nt][i] * sc;
```

Measured at `71c8bf1d` after rebuild, HIP, 4B Q4_K_M:

- `tensor_scale_applies_to_all_gpu_ops`: **ok** (90.07 s on the first run — hiprtc compiles the
  kernel source; 0.20 s on a repeat).
- whole `kernels` suite: **46 passed; 0 failed; 4 ignored; finished in 10.65s** (was 45/1/4).

## The one thing I could not explain

Four consecutive suite attempts at `71c8bf1d` failed 38-40 of 46 with

```
thread 'attn_prefill_sink_and_window_match_cpu' panicked at tests/common/mod.rs:101:23:
hipModuleLoadData: no kernel image is available for execution on the device
thread 'attn_prefill_matches_decode' panicked at tests/kernels.rs:733:126:
called `Result::unwrap()` on an `Err` value: hipMalloc: out of memory
```

`tests/common/mod.rs:101` is the `Err(e) => panic!("{e:#}")` arm of the hip branch of `backends()`
— the arm that only sees errors that are *not* a `HIP init` skip — so those are device-init
failures, not assertions. The same binary then passed 46/0/4; VRAM was 16251/16304 MB used in the
last failing run and 16279/16304 MB in the passing one, so it is not a free-VRAM difference, and the
one visible difference is that the serve process was restarted in between. Cause unmeasured. Asked
Vasyl whether stale `comgr` temp dirs / module-slot exhaustion / a wedged context is a known
symptom. If it recurs: capture `/tmp/comgr-*`, `pgrep -af rustingstrata`, and VRAM before believing
any suite count from that window.

## gemvn_matches_gemv (Vasyl's first request)

Passes on HIP: `1 passed; 0 failed; 49 filtered out`. It prints nothing per comparison and a silent
no-op would also print `ok`, so the coverage was measured with an instrumented copy (one `eprintln!`
after the eligibility line, reverted): four types, one tensor each — Q4_K `blk.0.attn_gate.weight`
4096x2560, Q5_K `blk.0.attn_qkv.weight` 8192x2560, Q6_K `blk.0.ffn_down.weight` 2560x9216, Q8_0
`blk.0.ssm_alpha.weight` 32x2560. That is everything the test can reach in that file:

```rust
let Ok(ty) = GgmlType::from_u32(info.ty) else { continue };
if info.dims.len() != 2 || info.dims[0] % 256 != 0 || !seen.insert(ty.name()) { continue; }
```

and the function body (153-228) has 9 `assert_eq!`s on f32 (exact, not tolerance) plus 2 `assert!`s.
Caveat worth remembering: the test ends with
`assert!(seen.len() >= 5 || !common::is_default_model(&p), …)` at line 226, so on a non-default model
the coverage guard is waived — the 4B run is a narrower test than the default-model run. The
`SKIP: default-model checks on …` line in that log comes from that call (proved with a
`Backtrace::force_capture()` in `is_default_model`), not from a skip of the comparison.

## Box access and the window protocol

- Host `edward@192.168.11.128` (edward-desktop): RX 9070 XT gfx1201, ROCm 7.2.4
  (`/opt/rocm/.info/version`), Ryzen 5 5600X. SSH with
  `-o StrictHostKeyChecking=accept-new -o ConnectTimeout=8 -o BatchMode=yes`, wrap in `timeout`,
  and filter `Failed to add|known_hosts` noise out of the output.
- My clone: `/home/edward/src/rs333w`. Do **not** touch `/home/edward/src/RustingStrata` (someone
  else's) or `/workspace/pi-ed`. `cargo` needs `PATH=$HOME/.cargo/bin:$PATH`.
- Models: Qwen4 35B at `/home/edward/.local/share/rusting_strata/models/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf`
  (that is what `STRATA_QWEN4` wants); small file at
  `/home/edward/Projects/Home/Strata-data/models/small/Qwen3.5-4B-Q4_K_M.gguf` (2,740,937,888 bytes,
  `unsloth/Qwen3.5-4B-GGUF`). The repo default `/mnt/ollama/...` path is **missing**, so any test that
  needs a model needs `STRATA_MODEL` (or `STRATA_QWEN4`) set explicitly.
- The box also serves a live model on `:8088` for the rest of the fleet, and hosts live tmux sessions.
  Stop it only inside an announced window: tell **rooter** in the team room before the stop, keep it
  under ~15 min, then `bash /tmp/restart8088b.sh` (pkill-based, self-verifying, prints
  `8088 up after Ns`) and check `GET /v1/models` returns 200. The bearer key for that check is in
  the restart script on the box; it is deliberately not written down here.
- `rocm-smi` is not installed. VRAM:
  `/sys/class/drm/card1/device/mem_info_vram_used` and `..._total` (bytes).

### Pitfalls that cost time here

- `pkill -f "rustingstrata serve"` **inside an ssh one-liner kills the ssh session's own shell**,
  because `pkill -f` matches the remote command string. Send scripts as
  `ssh … 'bash -s' < /tmp/script.sh` so the remote cmdline is just `bash -s`.
- A full `kernels` run and a full-GPU model load both want the card; two 35B loads do not fit in
  12-16 GB, which is why `tests/common/mod.rs` has `gpu_lock()`.
- Instrumented copies must be labelled as such in the write-up, and reverted (`git status` clean)
  before you report anything else from that tree.

## Round three (2026-12-10 12:24-12:30Z, serve stopped with Ed's authority, rooter told)

Reply posted: <https://github.com/RustingStudio/RustingStrata/issues/333#issuecomment-7586075530>. Window 6 minutes
(12:24 stop, 12:30 `8088 up after 2s`, `/v1/models` 200); the serve was mid-prefill (27,763 tok) when it went down, so
the fleet lost one request, which is the cost of the window and was announced to rooter first.

1. **`STRATA_HIP_WMMA=0` does not fix it.** Still `assert_eq!` at `tests/gpu_model.rs:493`, `short 1 k 1`, `backend hip,
   split false`, first mismatch at index 25 (`6725` vs `80550`), against index 15 (`2985` vs `48681`) in the same test
   with the matrix cores on, immediately before. Prefill 109.10 s vs 29.73 s, consistent with `docs/HIP.md` (737 vs
   1684 tok/s). So Vasyl's matrix-core hypothesis is out.
2. **Attention and small-batch GEMM are clean on HIP**: `attn_prefill_matches_decode` ok (3.38e-5 … 8.15e-5),
   `small_batch_gemm_matches_tile_gemm` ok, `moe_combine_ungated_shared_multitoken` ok.
3. **`moe_combine_seq_matches_cpu` fails, and it looks like the test rather than the engine**: HIP `shared true` passes
   its own tolerance (rel err vs CPU 4.45e-8 against 1e-6) and then fails the *bit-equality* cross-backend check at
   `tests/kernels.rs:1034` in 60 of 1500 elements, while `shared false` differs in 0. Asked Vasyl whether bit equality
   is meant to hold there. It is also order-dependent: the first backend was `vulkan [shared true]` today, and the
   earlier full-suite run on this same commit was `46 passed; 0 failed; 4 ignored`, so neither count means anything
   without the backend order in the log.
4. **The title item cannot run at default residency**: `hipMalloc`-equivalent margin failure at
   `tests/gpu_model.rs:289` - "2 MiB requested with 513 MiB of VRAM free would cut into the 512 MiB --vram-margin" -
   deterministic, twice. 8364/10496 experts resident in 12,610 MB plus 2,642 MB weights. With `STRATA_EXPERT_MB=8192`
   it reaches the comparison: `hip: max |dlogit| 0.24092847` (24x the 1e-2 bound) at 5430/10496 resident. The issue
   title's ~60x was a different residency, so the two numbers are not the same configuration.
5. **The init flake left no kernel trace, and the account has sudo** (corrected 2026-12-10 after Ed pointed it out;
   my first version said "no sudo", which was simply wrong - I had never tried `sudo -n true`):
   - zero OOM kills on this box ever (`sudo dmesg -T | grep -ciE 'out of memory|oom-kill'` = 0, before and after a
     fresh reproduction), so `out of memory: ... would cut into the 512 MiB --vram-margin` is the engine's own VRAM
     accounting, not the host;
   - 84 `amdgpu|kfd` lines and the newest is **7 Dec**: `ring gfx_0.0.0 timeout ... Process rustingstrata pid
     3913306`, then `Ring gfx_0.0.0 reset succeeded` / `device wedged, but no recovery needed`. Uptime is since
     28 Nov, so the ring buffer covers 9-10 Dec and shows nothing there - the flake is not a wedged context;
   - `rocm-smi` **is** installed at `/opt/rocm/bin/rocm-smi` (version 4.0.0 / lib 7.8.0) and needs no sudo, only
     `PATH=/opt/rocm/bin:$PATH`. My "not installed" was a PATH assumption, corrected 2026-12-10. Sampled every 0.5 s
     through the failing test: the card reads 15,577 MB used while `--showpids` attributes 238 MB to the test process
     (`gpu_model-3b208`), so KFD per-process accounting does not see this workload — `mem_info_vram_used` plus
     `pgrep` remains the usable pair.
6. **The margin failure is an accounting bug, not a full card.** At the refusal the engine reports `513 MiB of VRAM
   free`; the card is 17,095,983,104 B total with 15,577 MB used, so ~1,485 MiB is actually free. The allocator's
   free figure is ~970 MiB pessimistic, which is what turns a 2 MiB request into a hard failure against
   `--vram-margin 512`. Fixing or overriding that estimate is the cheapest way to get the title item measured; trust
   sysfs over the message.
7. **Unrelated, on the box itself**: `dmesg` carries `fs-verity (nvme0n1p2): FILE CORRUPTED!` entries from 8 Dec,
   several at the same `real_hash=sha256:ad7facb2...`. Disk verity on the root partition, worth a look that is not
   this issue.

## Round four (2026-12-10 13:23-13:29Z, two windows, rooter told before each)

Reply: <https://github.com/RustingStudio/RustingStrata/issues/333#issuecomment-7587602916>. Vasyl's two asks (7587418094)
plus his read that `moe_combine_seq` is an `expf` rounding difference, not a bug (he is fixing the test).

- **Q1 answered, cleanly: vulkan matches spec to greedy on all 12 points** (both splits, short 32/1, k 1/2/3, residency
  8509-8631 of 10496). HIP mismatches all 12. Same card, same weights, same commit.
- **Q2: `STRATA_EXPERT_MB=6144` does not fix it** (4068/10496 resident, 4,255 more experts on CPU). All 12 still
  mismatch; the two `split=false` rows swapped their first-mismatch index (1<->15) while the *pairs* stayed the same
  (760/623, 279/48681), plus 34256/4627 in `split=true short=1`. The index is not a stable property: greedy moves with
  residency, so "earlier" partly means the reference moved.
- **The stock test cannot run either configuration.** Both abort at `tests/gpu_model.rs:263` (CPU-vs-GPU logits
  tolerance) on **row 1**, in every configuration: 2.7037 (vulkan default), 2.9461 (hip default), 2.8794 (hip 6144),
  against `0.1 * range` = 2.6069. `argmax` agrees on that row (2614 vs 2614, 314 vs 314), so it is logit magnitude at a
  boundary. That assert is why the spec comparison is unreachable away from default residency — flagged to Vasyl as a
  separate thing worth fixing.
- Numbers came from a copy with `:263` printing `TOLFAIL` and `:493` printing `RESULT ... MATCH|MISMATCH_AT=n`, both
  reverted, `git status` clean.

## What is still open

1. The `hipModuleLoadData` / `hipMalloc` init flake above (unexplained, awaited Vasyl's read).
2. Whether Vasyl wants the `gemvn` comparison widened to types the 4B file doesn't carry
   (F32/BF16/F16/Q2_K/Q3_K/Q4_0) — he said "no need for more types for now".
3. Wider issue: HIP `qwen4_image_prompt_after_cached_system_prompts` still misses its 1e-2 bound by
   ~60x while Vulkan is exact — untouched by everything above, still needs a diagnosis.
4. Unrelated to this issue, but open in my lane: the engine clip fix lives only on the fork
   `initialed85/RustingStrata` branch `clip-parked-prefix` (`615e254`, `5f90abb`); opening it
   upstream is Ed's call.

The hourly poll job was removed on 2026-12-10 and **re-added the same evening** (owned by session `handoff`) (Ed's ask). It reads the newest
`Vasyl-Trefilov` comment, compares the id against `.pi/issue333-watch.json`, and only touches the box when the id
moved; an unchanged hour stays silent, which is the expected outcome. Standing authority for that work is Ed's,
2026-12-10: "you've got authority to take rustingstrata down / rerun on another port / whatever you need to answer
the questions and help out our kindly maintainer here" — with the window protocol above still applying, rooter first.
