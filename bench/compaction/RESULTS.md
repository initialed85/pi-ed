# Compaction bench: results (2026-12-14, overnight run)

Qwen4-35B-A3B UD-Q3_K_XL on RustingStrata 0cb1ccc. The model answered on the 9070 box. The summaries were written
on the M2 compactor, as background-compaction does it. Ten real Pi sessions are cut where the raw history reaches
~106k model tokens, i.e. just before Pi's 114,688 threshold. That gives 40 real next steps and 56 recall probes. How
the bench works is in [`README.md`](README.md).

## The short version

1. **Over the next four steps, no compaction made the model measurably worse at doing what the session really did.**
   Every variant scored 0.25-0.38 on next-action fidelity against the real continuation, and full scored 0.33. A
   24k-token tail with no summary at all (`tail@24k`) scored the same as the full 107k context. What an agent does
   next is set by the last few turns. Shrinking the context does not change that within four steps.
2. **The cost of compacting shows up in what the model can still recall about the removed part, and there the methods
   differ a lot.** Mean probe score: full 0.85, deterministic prep at its natural size (~63k) 0.69, prep@48k 0.62,
   prep@32k 0.56, prep@24k 0.44, pi-vcc (~27k) 0.40, prep then summarise 0.22, **Pi's own LLM summary (~27k) 0.18**,
   prep@16k 0.26, raw tail 0.13.
3. **Pi's LLM summary is the worst trade here.** At the same size as pi-vcc and prep@24k it recalled less than either.
   It also cost a median 536 s on the Mac (9 minutes; 37k-80k tokens read, 2.4k-8.8k written), against 0 s for
   the deterministic methods. It kept the gist ("files" probe 0.71) and lost nearly every exact string: error lines
   0.00, user wording 0.13, constants 0.20.
4. **Yes, a smaller working window looks viable.** prep@48k and prep@32k keep the model's next steps as good as full,
   and keep roughly two-thirds of the recall. That is 3x what Pi's summary keeps, at 1.2-1.8x its size. A 32k-48k
   context also decodes about 30% faster than a 107k one (80 vs 61 tok/s here) and prefills 2-3x faster.
5. **No variant made the model act on stale file content.** Across 44 staleness-probe answers (4 probes × 11
   variants) and 43 generated edits that could be checked against the file's known state, the model never answered
   with, or edited against, a pre-edit version of a file. A compacted variant that no longer
   knew a file's current text said it did not know.

## The numbers

Ten cases × four real steps (40 next actions), 56 probes. Steps and probes are scored per case and averaged. The
intervals come from a case-level bootstrap (2,000 resamples of the ten cases). "vs full" is the paired difference.

| variant | prompt tokens (median) | next action (95% CI) | next action vs full | agrees with full | probe mean (95% CI) | probe vs full |
|---|---|---|---|---|---|---|
| full | 106,756 | 0.33 (0.24..0.41) | - | 0.93 (noise floor, vs full2) | 0.85 (0.77..0.93) | - |
| full2 (repeat) | 106,756 | 0.33 | 0.00..0.00 | 0.93 | 0.86 | 0.00..0.02 |
| pi (Pi summary) | 27,476 | 0.36 (0.26..0.45) | 0.00..0.09 | 0.65 | **0.18** (0.08..0.27) | -0.79..-0.55 |
| vcc (pi-vcc) | 26,841 | 0.36 (0.26..0.47) | -0.06..0.16 | 0.56 | 0.40 (0.22..0.61) | -0.62..-0.28 |
| prepsum | 28,641 | 0.38 (0.30..0.45) | 0.00..0.13 | 0.63 | 0.22 (0.13..0.31) | -0.73..-0.52 |
| prep (natural, 20k window) | 63,499 | 0.38 (0.30..0.45) | 0.00..0.13 | **0.76** | **0.69** (0.50..0.84) | -0.31..-0.04 |
| prep@48k | 48,822 | 0.34 (0.26..0.41) | -0.04..0.08 | 0.60 | 0.62 (0.43..0.79) | -0.41..-0.08 |
| prep@32k | 32,029 | 0.31 (0.21..0.40) | -0.09..0.06 | 0.55 | 0.56 (0.39..0.74) | -0.42..-0.16 |
| prep@24k | 24,726 | 0.25 (0.15..0.35) | -0.20..0.03 | 0.41 | 0.44 (0.27..0.61) | -0.54..-0.29 |
| prep@16k | 16,026 | 0.30 (0.21..0.39) | -0.13..0.08 | 0.57 | 0.26 (0.13..0.40) | -0.69..-0.49 |
| tail@24k (control) | 23,757 | 0.33 (0.25..0.39) | -0.09..0.09 | 0.60 | 0.13 (0.08..0.18) | -0.79..-0.64 |

Probes by kind (mean score; n = probes):

| variant | files (7) | error line (23) | user wording (16) | constant (5) | stale: current/stale/miss (4) |
|---|---|---|---|---|---|
| full | 0.86 | 0.78 | 0.90 | 1.00 | 4/0/0 |
| pi | 0.71 | 0.00 | 0.13 | 0.20 | 1/0/3 |
| vcc | 0.84 | 0.04 | 0.81 | 0.00 | 0/0/4 |
| prepsum | 0.71 | 0.09 | 0.13 | 0.40 | 1/0/3 |
| prep | 0.86 | 0.52 | 0.91 | 0.40 | 4/0/0 |
| prep@48k | 0.86 | 0.52 | 0.78 | 0.20 | 4/0/0 |
| prep@32k | 0.77 | 0.39 | 0.82 | 0.40 | 1/0/3 |
| prep@24k | 0.78 | 0.26 | 0.60 | 0.20 | 1/0/3 |
| prep@16k | 0.57 | 0.04 | 0.47 | 0.00 | 1/0/3 |
| tail@24k | 0.01 | 0.00 | 0.41 | 0.00 | 0/0/4 |

Cost:

| variant | prompt tokens | cold prefill on the 9070, measured (median) | decode tok/s (median) | compactor time (median) |
|---|---|---|---|---|
| full | 106,756 | 137 s* | 61 | - |
| pi | 27,476 | 38 s | 60 | **536 s on the Mac** (reads a median 48k tokens, writes 4.2k) |
| prepsum | 28,641 | 33 s | 73 | 282 s on the Mac (reads 30k) |
| vcc | 26,841 | 37 s | 76 | 17 ms measured, no model |
| prep | 63,499 | 62 s | 68 | milliseconds, no model |
| prep@32k | 32,029 | 33 s | 81 | milliseconds |
| prep@24k | 24,726 | 21 s | 82 | milliseconds |

\* The prefill times were measured while the 9070 desktop was swapping (see "What went wrong" below), so they run 2-4x
slower than the box's nominal 1.7-2k tok/s. Treat them as relative. At nominal speed a 107k cold prefill takes ~60 s
and a 30k one ~16 s.

## What it means

- **Next-action fidelity cannot tell these methods apart. Recall can.** Even the model's own repeat run agreed with
  itself on only 93% of steps. Every compacted variant moved the model's next steps away from what full did: prep in
  24% of steps, the others in 35-59%. But none of them moved it further from what the session *really* did. So
  compaction changes how the model gets somewhere, not whether it does the next thing right. The damage that matters
  comes later, when the agent needs something from the removed part: an error it saw an hour ago, what the user
  actually asked for, the value of a constant in a file it read. The probes measure that.
- **Keeping the conversation and dropping what it saw works better than summarising.** prep keeps every user turn,
  every assistant message and every tool call, with its arguments. It stubs only old or superseded tool *output*,
  keeping the last two lines, which is where errors and test totals usually are. That keeps user wording at 0.91 and
  the current text of edited lines at 4/4, at 60% of the size. The edit calls themselves hold the new text, so a
  stubbed read does not leave the model with a stale file.
- **pi-vcc beats Pi's summary on recall at the same size, for free.** Its extracted sections and its user messages,
  each clipped to 300 characters, keep user intent (0.81) and the file list (0.84). It keeps no tool output, so error
  lines and constants are gone. `vcc_recall` can fetch them on demand in production. The bench gives the model no
  tools, so that recovery path was not measured.
- **Summarising after prep (prepsum) does not rescue the summary.** It is cheaper on the Mac (282 s vs 536 s) and
  scores the same as Pi's summary. The summary itself is what loses the detail, whatever it reads.

## Recommendations

1. **Stop generating LLM summaries for compaction on this setup.** In production the Mac spends ~5-12 minutes per
   compaction to produce the variant with the worst recall per token. Background compaction's job (prefill and park
   the compacted context on the compactor, push the KV) works the same for a deterministic context, and it can
   start the moment the threshold is reached instead of after a 9-minute summary.
2. **Use `lib/context-prep.ts` as the compaction**, applied as Pi `context_edit` entries (`prepContextEdits`). Pi's own
   projection applies them, which was checked byte for byte against the direct output on two cases. They are
   deterministic, append-only, and the session file keeps the originals. Suggested settings:
   - recency window (`keepRecentTokens`) **20k** (estimated tokens; ~26k model tokens on these sessions);
   - `collapseRepeatedCommands: true`, `supersedeReadsOnEdit: false` (the edit call already carries the change);
   - trigger at **~64k model tokens**, prep down with `budgetTokens` ≈ **40k**. That keeps the model in the 32k-48k
     band, where decode is ~30% faster and recall held 0.56-0.62. The alternative is to trigger at Pi's threshold
     (~115k) and prep with no budget, which lands at ~60k (recall 0.69).
3. **For the stretch prep cannot keep** (very long sessions where the calls and turns alone outgrow the budget, and
   step 4 of prep drops the oldest turns), pi-vcc's sections are a better fallback than an LLM summary: deterministic,
   free, and better on recall. The sensible next experiment is "prep + vcc header for the dropped turns".
4. Leave Pi's `reserveTokens`/`keepRecentTokens` alone if you keep the LLM summary, but note that Pi's chars/4
   estimate under-counts Qwen tokens by 20-40% on these sessions (measured ratio 1.21-1.57). So
   `keepRecentTokens: 20000` actually keeps ~26k model tokens.

## Caveats

- **Sample size.** 10 sessions, 40 steps, 56 probes. The intervals are wide, and next-action differences between
  methods are all inside noise. Batch 2 (5 more sessions) and 4 more batch-1 sessions were cut but could not be run
  in full (see below). The recall ordering (full > prep > prep@48k > prep@32k > vcc/prep@24k > summary/tail) is clear
  of the intervals at its ends, not between neighbours.
- **The probes reward exact retention.** Error lines, user wording and constants are what a summary paraphrases away
  by design. The "files" probe is closest to gist, and there the summary scored 0.71 against prep's 0.86. The probes
  do not measure whether the summary's *plan* or *decisions* survive better. Pi's format is built for that, and the
  bench has no mechanical way to score it.
- **Decoding** was greedy, with `reasoning_effort: off`. Production runs at `high`. Thinking may make compacted
  contexts recover better (or worse) over several steps. That run was not done.
- **The server is not deterministic at temperature 0.** The full/full2 agreement of 0.93 is the floor.
- **Tools are not callable in the bench.** pi-vcc's `vcc_recall` and a re-`read` are the production recovery paths
  for a stubbed output, and neither was exercised. Real-world prep and vcc should do better than measured here.
- The summaries were written with `thinking: off`, the background-compaction default.

## What went wrong overnight, and what I did

- **The 9070 desktop went into swap under the bench's request pattern.** By my reading of RustingStrata's source,
  every chat request parks its KV state in host RAM (`--cache-ram 32768`). With `--prompt-cache`, it also writes the
  four newest parked states to the cache file synchronously on every park (`save_prompt_cache`, gpu_model.rs:3053).
  At ~110k tokens a state is ~1.2 GB, so each request writes several GB. On a 62 GB box that pushed swap to ~35 GB,
  restores took ~30 s, and prefill fell to 120-600 tok/s at times. I changed the bench to one request chain per
  variant (5 requests instead of ~15), concurrency 1, a 3 s pause, and a vmstat gate that holds while the box swaps.
  That kept it usable, but slow: most of the numbers above were measured on a box swapping some of the time, which is
  why the prefill times are inflated. **Worth fixing in RustingStrata regardless of the bench:** persist the prompt
  cache asynchronously or on a timer, not inside every park. Pods hitting the server in a burst pay the same cost.
- **The M2 compactor dropped off the network at ~01:00** (no ping, no ssh) after writing all 28 batch-1 summaries.
  Five batch-2 summaries were written on the 9070 instead, with the same Pi code, but those cases did not finish.
  The Mac needs a look in the morning.
- **Stopped early, at 04:05.** By then the desktop had 58 of 62 GB in use and 3 GB available. The server's ~35 GB RSS
  (mostly parked states) was crowding out the page cache, cold prefill was down to ~350 tok/s and cache restores to
  16-32 tok/s, and each variant was taking 5+ minutes. Finishing the remaining four batch-1 cases (macker,
  memebrary ×2, pi-frugal) would have taken until after 07:00 on a box that needs to be usable in the morning, so I
  stopped my runner and left it to recover. Their partial rows are in `results/` but are not scored: scoring only uses
  cases where every compared variant finished. The five batch-2 sessions (llm-personality, memebrary-rewrite,
  pi-team-room, flux-2-swift-mlx, home-ops 09-22) have partial non-summary results only.
- **Possibly also worth a look:** `--cache-ram 32768` on a 62 GB desktop that also has to keep the model's weights in
  the page cache. Once the parked-state cache fills (a few hours of normal pod traffic would fill it too), everything
  on that box slows down.

## What is on the branch (`compaction-bench`)

- `lib/context-prep.ts` + `test/context-prep.test.ts`: the deterministic prep (`prepContext`) and its Pi
  `context_edit` form (`prepContextEdits`), typed, pure, unit-tested.
- `bench/compaction/`: survey, case cutter, variants (built with Pi 1.10's own `prepareCompaction`, `compact()`,
  projection and pi-ai's request rendering, plus pi-vcc's own hook), runner, probes, scoring with bootstrap.
  `test/compaction-bench.test.ts` covers the grading and probe parsing.
- Nothing installed was changed: no Pi config, no servers, no home-ops/rooter, master untouched.

## Rerun

See README "Running it". In short:

```shell
node bench/compaction/cases.ts --out cases --target 108000 --steps 4 <sessions...>
node bench/compaction/summarise.ts --cases cases --out summaries
node bench/compaction/run.ts --cases cases --summaries summaries --out results --gate-ssh edward@192.168.11.128
node bench/compaction/score.ts --cases cases --results results
```

Transcripts, cases, summaries and results stayed in a local scratch directory and never left the two boxes and
this Mac.
