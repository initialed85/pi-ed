Provenance for everything below, on the box (RX 9070 XT, gfx1201):

```
git rev-parse HEAD       6a05729085d753149ee5d29b3442a7285824479d   (/home/edward/src/rs333w)
/opt/rocm/.info/version  7.2.4
model                    /home/edward/Projects/Home/Strata-data/models/small/Qwen3.5-4B-Q4_K_M.gguf
                         2740937888 bytes, fetched with
                         curl -sL -o Qwen3.5-4B-Q4_K_M.gguf https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf
```

## 1. `gemvn_matches_gemv` — passes on HIP

`STRATA_MODEL=<above> STRATA_TEST_BACKENDS=hip cargo test --release --test kernels gemvn_matches_gemv -- --nocapture`

```
[00:54:04] hip: AMD Radeon RX 9070 XT (gfx1201, wave32, 65536 B shared memory a block)
backend hip
test gemvn_matches_gemv ... ok
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 49 filtered out; finished in 0.27s
```

The test prints the outcome of no individual comparison, and a silent no-op also prints `ok`, so I instrumented a copy (one `eprintln!` after the eligibility line, reverted afterwards) and re-ran the same single test:

```
exercising ty=Q4_K name=blk.0.attn_gate.weight  rows=4096 cols=2560
exercising ty=Q5_K name=blk.0.attn_qkv.weight   rows=8192 cols=2560
exercising ty=Q6_K name=blk.0.ffn_down.weight   rows=2560 cols=9216
exercising ty=Q8_0 name=blk.0.ssm_alpha.weight  rows=32   cols=2560
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 49 filtered out; finished in 0.31s
```

Those four are everything this test can reach in this file, because of the eligibility filter plus a per-type dedupe:

```rust
let Ok(ty) = GgmlType::from_u32(info.ty) else { continue };
if info.dims.len() != 2 || info.dims[0] % 256 != 0 || !seen.insert(ty.name()) { continue; }
```

Within those, the comparisons are exact, not tolerance-based — the function body (lines 153–228) holds 9 `assert_eq!`s on `f32` and 2 `assert!`s (`sed -n '153,228p' tests/kernels.rs | grep -c assert_eq!` → 9), e.g.

```rust
assert_eq!(down::<f32>(gpu, &dy), want[..nt * t.rows], "{} {name} quant_xq nt {nt}", ty.name());
```

covering batched `gemvn`, `gemvq`, `gemvq2` (both outputs, and the short-first-matrix pair), `gemv_rows`/`gemv_rows_n` (plain and pre-quantized), and a paired `moe_gemv` slot. All pass on HIP.

**Two caveats about this being a full test on a small file.** It isn't quite:

- Types other than Q4_K/Q5_K/Q6_K/Q8_0 aren't in this file, so they're unmeasured here — as are 2-D tensors whose `dims[0]` isn't a multiple of 256.
- `gemvn_matches_gemv` ends with `assert!(seen.len() >= 5 || !common::is_default_model(&p), "types covered: {seen:?}")` (line 226). Only 4 types are reachable in this file, so that guard is *waived* on a non-default model — the same run against the default model would fail it on coverage. That `SKIP: default-model checks on …` line in the log is this call, not a skip of the comparison: I patched `is_default_model` to print `Backtrace::force_capture()` and it points at `kernels::gemvn_matches_gemv` → `tests/kernels.rs:226`. So this run is a real but narrower test than the default-model run.

If you want the other types, say which and I'll fetch a file that carries them.

## 2. Whole kernels suite on HIP — one failure

`STRATA_MODEL=<above> STRATA_TEST_BACKENDS=hip cargo test --release --test kernels -- --nocapture`

```
test result: FAILED. 45 passed; 1 failed; 4 ignored; 0 measured; 0 filtered out; finished in 10.07s
```

Failed test: **`tensor_scale_applies_to_all_gpu_ops`**

```
thread 'tensor_scale_applies_to_all_gpu_ops' (1220684) panicked at tests/kernels.rs:2601:17:
hip F8_E4M3 gemm_dense act=0 scaled: rel err 2.6000028
```

`sed -n '2595,2605p' tests/kernels.rs`, inside `fn tensor_scale_applies_to_all_gpu_ops` (line 2513):

```rust
                let e = rel_l2(&got_m, &want_m);
                assert!(e <= 5e-4, "{bk} {} gemm_dense act={act} scaled: rel err {e}", ty.name());
            }
        }
    }
}
```

Scaled `gemm_dense`, F8_E4M3, `act=0`: rel err 2.6000028 against a 5e-4 bound, i.e. ~5200x the bound.

Controls, all three the same single test and the same file (VRAM read just before each run):

| backend | VRAM used | result |
|---|---|---|
| vulkan | 16234 / 16304 MB (serve up on :8088) | `ok. 1 passed; 0 failed; … 49 filtered out` |
| hip | 16234 / 16304 MB (serve up on :8088) | panics, `rel err 2.6000028` |
| hip | 71 / 16304 MB (serve stopped, during the suite run) | panics, `rel err 2.6000028` |

Same value at 71 MB used and at 16.2 GB used; Vulkan passes the same comparison on the same file.

## Limits

- The assert sits inside the per-type and per-`act` loops, so it fires on the first failing case and the run stops there. F8_E4M3 `act=0` is first; later type/`act` pairs are unmeasured by this run.
- Non-default model, so this isn't a like-for-like replacement for #296's six kernels failures on the default model — different denominator.

Want the full set of failing `(type, act)` pairs in one pass instead of the first abort? Small patch, one more short window.
