# Logs behind RustingStrata #333

Verbatim output from edward-desktop, kept because the box's `/tmp` does not survive. The dated note
one directory up (`../2026-12-10-rustingstrata-333-spec-vs-greedy.md`) is the summary; these are the
receipts.

| file | what it is | what it establishes |
|---|---|---|
| `01-kernels-and-gemvn-logs.txt` | `win-kernels.out`, `k-gemvn.log`, `k-gemvn-instr.log`, `k-vk.log`, `k-hip3.log` from the first window at `6a05729`, plus the `k-all.log` failure lines | HIP kernels suite `45 passed; 1 failed; 4 ignored`; the one failure is `hip F8_E4M3 gemm_dense act=0 scaled: rel err 2.6000028`; `gemvn_matches_gemv` passes on HIP and on Vulkan |
| `02-provenance-and-vram.txt` | `git rev-parse HEAD`, `/opt/rocm/.info/version`, model path, VRAM before each control run, and the source excerpts for the asserts | the commit, ROCm version, model file and VRAM figures quoted in the note; the 16234 MB HIP/Vulkan control rows |
| `03-skip-line-backtrace.txt` | `Backtrace::force_capture()` printed from `is_default_model` | the `SKIP: default-model checks` line comes from `kernels::gemvn_matches_gemv` -> `tests/kernels.rs:226`, i.e. the coverage guard, not a skipped comparison |
| `04-luna-review-of-gemvn-reply.txt` | the independent review of the raw log + draft for comment `7559283865` | which claims in that draft the log did not support — one was a VRAM figure attached to the wrong run, one a wrong statement about who calls `is_default_model`; both fixed before posting |
| `05-posted-comment-7559283865.md` | the posted text of that comment | as shipped |
| `06-posted-comment-7562246210.md` | the posted text of the later comment (both `spec_matches_greedy` sub-runs fail, table of mismatch indices, F8 fix verified, init flake) | as shipped |
| `07-spec-window-raw.txt` | the whole `win-spec.sh` window: unmodified run with `STRATA_FIXED_EXPERTS=1` (panics at `tests/gpu_model.rs:493`), then the instrumented runs with the `RESULT`/`ACCEPT` lines, then the restore | the eight-row table in the note, and the unmodified cross-check of its first row |
| `08-kernels-suite-passing-run.txt` | the suite run at `71c8bf1d` after the F8 fix | `46 passed; 0 failed; 4 ignored; finished in 10.65s`, plus the two single-test repeats |
| `09-code-anchors.txt` | `sed -n '493p'`, `sed -n '496p'`, the enclosing `fn`, and `git status --porcelain` | the anchors quoted in the note, and that the instrumented patch had been reverted |

Two things these files deliberately do not contain: the bearer key for the `:8088` health check (it
lives in `/tmp/restart8088b.sh` on the box), and any output from the four suite attempts that failed
with `hipModuleLoadData: no kernel image is available for execution on the device` — those logs are
on the box only (`/tmp/k-main-hip.log`, `/tmp/k-main-hip-serial.log`,
`/tmp/k-main-hip-clean.log`), because they are not a test result and the failure was not diagnosed.
If they are gone, the note above carries the exact error strings and the `file:line` they came from.
