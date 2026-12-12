# `--parallel` scaling and depth cost (2026-12-12)

Ed's question: contexts up to 131k, MTP dropped — how far can `--parallel` go, how many
concurrent sessions, and what prefill / generation do we actually see at 1, 2 and 4 active?

Isolated runs on `edward@192.168.11.128`, own port 8087, own prompt-cache file. `--mtp 0`
throughout (the decision was to drop MTP, and `parallel>1` forces it off anyway).

## VRAM: no ceiling through 8 slots, but experts pay linearly

Measured from each run's own `GPU memory:` line, `--ctx 131072`, `kv turbo3`:

| `--parallel` | weights+state | KV total (500 MB/slot) | experts resident | expert pool |
|---|---|---|---|---|
| 2 | 3664 MB | 1000 MB | **8151** / 10240 (79.6%) | 12252 MB |
| 4 | 4240 MB | 2000 MB | **7773** / 10240 (75.9%) | 11684 MB |
| 6 | 4816 MB | 3000 MB | **7391** / 10240 (72.2%) | 11110 MB |
| 8 | 5392 MB | 4000 MB | **7004** / 10240 (68.4%) | 10528 MB |

Every configuration **loaded and served**. The cost is perfectly linear: **+288 MB state and
−191 experts per added slot**. Observed expert hit rate falls only slightly with depth of the
pool — 96.9% at 6 slots, 95.9% at 8.

So VRAM is not the binding constraint at 131k. Eight resident 131k contexts cost 4 GB, well
inside the 16 GB card; what it displaces is ~1,150 of the 10,240 experts.

## Depth is expensive to prefill, cheap to extend

A ~108.5k-token prompt, four sessions, cold:

| `--parallel` | cold prefill | rate |
|---|---|---|
| 2 | 109.9–110.7 s | 980–987 tok/s |
| 4 | 111.8–113.3 s | 958–970 tok/s |

**A full re-prefill of a 108k context costs ~111 s.** This is the number that makes cache hits
non-negotiable at depth: one avoidable miss is nearly two minutes.

## Generation at 108k depth (128-token replies, 100% cache hit)

| `--parallel` | 1 active | 2 concurrent | 4 concurrent |
|---|---|---|---|
| 2 | 29.5–34.7 tok/s | 28.9–34.8 each, 3.68 s | 43.0 / 54.4 / **24.6 / 16.9**, 5.20 s |
| 4 | 39.6–52.7 tok/s | 52.7 / 66.5 each, 1.92 s | **42.3 / 36.9 / 42.0 / 36.6**, 3.05 s |

Aggregate: `parallel=2` reaches 61 tok/s at 2 concurrent and 84 at 4; `parallel=4` reaches 98
and **139**. At 4 sessions on 4 slots every session keeps ~37–42 tok/s — flat across sessions.
At 4 sessions on 2 slots, half of them pay for the queue (16.9 and 24.6 tok/s).

Note generation at 108k (~31 tok/s at `parallel=2`) is roughly **half** what the same model
does at 7k depth (56–64 tok/s): long contexts cost attention time per token, independent of
caching.

## Conclusions

1. **`--parallel 4` is the sweet spot for four long-lived sessions at 131k**: every session at
   ~40 tok/s, 139 tok/s aggregate, 75.9% of experts resident, 2 GB of KV.
2. **`--parallel 6` is affordable** (72.2% experts, 3 GB KV) if five or six sessions are wanted.
3. **`--parallel 8` works** but costs 11 points of expert residency versus 2 slots and the
   measured hit rate slips to 95.9%; it is a concurrency buy, not a free one.
4. `--parallel 2` is under-provisioned for four sessions: two of them queue and generation
   halves for those sessions.
5. Nothing here is a ceiling at 131k. The limits are expert residency and per-session decode
   share, not VRAM.

## Limits of this run

- Four sessions measured at depth; 6- and 8-slot runs are **startup + probe only** — their
  expert residency is measured, their throughput at depth is not.
- 128-token replies. Longer generations amortise the fixed per-request cost better, so the
  4-concurrent figures are the pessimistic end.
- Single model, single run per configuration, no repeats.
