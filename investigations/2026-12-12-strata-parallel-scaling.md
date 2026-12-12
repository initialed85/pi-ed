# `--parallel` 1 / 2 / 4 on RustingStrata (isolated, 2026-12-12)

Run on `edward@192.168.11.128`, a **single RX 9070 XT with 16 GB** (17,095,983,104 B). Each
config got its own port (8087), its own prompt-cache file, and its own log — and nothing else
was on the GPU, verified by `rocm-smi --showpids`. This is the isolation the first attempt
lacked: 8088 was stopped for the duration and home-ops auto-swapped to sushi via rooter/auto.
8088 was restored afterwards (pid 2336378).

Driver: `bench-parallel.sh` · scenarios: `bench-harness.py` · raw: `p{1,2,4}.txt`, `p*-server.log`.

## VRAM: it always fits, and the expert pool pays

From each run's own `GPU memory:` line:

| `--parallel` | weights+state | KV per slot | total KV | experts resident | expert MB | MTP | total |
|---|---|---|---|---|---|---|---|
| 1 | 3522 MB | 500 MB | 500 MB | **8222** / 10496 (78.3%) | 12395 | on (`--mtp 2`) | ~15.9 GB |
| 2 | 3664 MB | 500 MB | 1000 MB | **8151** / 10240 (79.6%) | 12252 | **off** | ~15.9 GB |
| 4 | 4240 MB | 500 MB | 2000 MB | **7773** / 10240 (75.9%) | 11684 | **off** | ~15.9 GB |

Three things to read off that:

- **Every slot gets its own full `--ctx` KV** — the startup line says "500 MB for 131072 tokens
  **in each of 2 slots**" / "in each of 4 slots". Confirms `src/main.rs:413`.
- **The total is ~15.9 GB in all three cases**: the expert pool absorbs the difference, so
  nothing hits a VRAM limit. Slots are not "extra" memory, they are memory *reallocated* from
  experts: 8222 → 8151 (−71) → 7773 (−449).
- **10496 → 10240 experts** at parallel > 1 is the MTP draft head going away — `resolve_flags`
  logs `--parallel N and --mtp 2: not supported together, decoding without MTP drafts`.

## The result that matters: another session's park displaces your state at parallel=1

Scenario S4 — session A gets a cache hit, session B sends a 39k-token prompt, session A sends
the identical request again:

| `--parallel` | A first | A **after** B | verdict |
|---|---|---|---|
| 1 | 99.9% cached, 0.86 s | **0.2% cached, 3.49 s** | **displaced** |
| 2 | 99.9% cached, 0.57 s | **99.9% cached, 0.57 s** | survived |
| 4 | 99.9% cached, 0.58 s | **99.9% cached, 0.58 s** | survived |

At parallel=1 the second A request re-prefilled the whole 7k prompt — 6× slower. With ≥2 slots
it is untouched. This reproduces, deterministically and with no co-tenants, the effect that
turned up accidentally on the shared box, and it explains the fleet's "cache is cold after I
come back" experience: at `--parallel 1` there is one owner slot, so **any** other session's
park takes yours.

## Concurrency

| `--parallel` | clients | wall | notes |
|---|---|---|---|
| 1 | 1 | 0.71 s | |
| 2 | 2 | 0.87 s | both 0.87 s — two requests in the time one took before, ~linear |
| 4 | 4 | 4.38 s | two at 2.25 s (hit), two at 4.37 s (**0.2% cached** — they arrived before any state existed) |

At 4 slots the concurrency gain stops looking free: contention, and simultaneous first-touchers
still prefill.

## Decode: losing MTP costs nothing measurable here

| | warm 48-token reply | 21-token short |
|---|---|---|
| parallel 1 (MTP on) | 53.2 tok/s | 26.1 tok/s |
| parallel 2 (MTP off) | 82.4 tok/s | 27.5 tok/s |
| parallel 4 (MTP off) | 81.6 tok/s | 28.5 tok/s |

Turning MTP off does **not** show a decode penalty — if anything the MTP-off runs are faster.
Treat as suggestive, not proven: n=1 per config, and parallel=1's own S3 hit 67.7 tok/s, so
there is variance this design cannot see.

## CPU vs GPU

Sampled every 0.5 s; medians per scenario. CPU is % of 12 cores.

| scenario | p1 cpu/gpu | p2 cpu/gpu | p4 cpu/gpu |
|---|---|---|---|
| S1 cold 7k | 14.4 / 52 | 16.9 / 69 | 17.0 / 77 |
| S2 warm 7k | 41.8 / 60 | 38.8 / 99 | 46.4 / 19 |
| S3 concurrent | 47.2 / 41 | 43.6 / 99 | 26.2 / 96 |
| S4 displacement | 18.5 / 93 | 19.5 / 97 | 19.0 / 96 |

Nothing approaches CPU saturation (peak 47% of 12 cores ≈ 5.6 cores) and the GPU reaches
93–99% on the prefill-heavy scenario. The GPU column is noisy — scenarios run sub-second and the
sampler is coarse (see the `19` at p4/S2) — so read this as "CPU is not the wall", not as a
precise profile.

## Honest limits of this run

1. **n=1 per config.** No repeat, so no variance estimate. The displacement result is categorical
   (0.2% vs 99.9%) and safe; the decode rates are not.
2. **S1 is contaminated by model load.** The HTTP health endpoint answers before the model is
   loaded, so S1 = load + prefill, which is why p1's S1 (11.35 s) is worse than p2's (6.97 s).
   S2 and S4-`A_first` are the clean prefill/latency numbers.
3. **The mid-run VRAM readings in the driver output are meaningless** (74 MB — taken before the
   model finished loading). The `GPU memory:` startup lines and the post-bench totals (17.0 GB)
   are the real figures.
4. **Concurrency was only tested at clients == parallel.** The queueing claim wants a fixed
   client count (say 4) across all three configs, which would show parallel=1 serialising them.
   That is the obvious next run.
