# Same branch, three compactors (2026-12-10)

The branch is mcbot cut at its 2026-12-03T12:23Z compaction (`tokensBefore: 114,943`), driven through pi in RPC mode
with the provider pointed straight at strata. Everything below was measured on that one context, so the only variable
is the compactor.

| compactor | prompt tokens | output tokens | wall | summary chars | notes |
| --- | --- | --- | --- | --- | --- |
| pi-ed ladder (our old guard) | 30,774 | 1,609 | 36 s | 6,148 | prefill 20.8 s at 1,481 tok/s + decode 105.9 tok/s; **0 of 30,769 cached** |
| gemma-4-E4B, hand-rolled extension | 33,417 | 2,048 (capped) | 42 s | 4,696 | truncated at the cap - a reimplemented prompt is not Pi's compaction |
| gemma-4-E4B, `pi-compaction-model` @ maxTokens 8192 | 33,676 | **4,639** | **86.7 s** | **15,504** | completes; `cacheRead: 33,671` - a repeat request reuses the whole prefix |
| pi-vcc | none | none | **0.01 s** | 22,144 | no model call at all |

Two things this settles and one it does not:

- **Decode is the bottleneck, not prefill.** Gemma prefills 33k in ~5 s (vs strata's 21 s) and then loses all of it
  by decoding at ~53 tok/s against strata's ~106, on 4,639 tokens where strata needed 1,609. Pi's structured format
  invites length, and a 4B model answers with 3x more of it.
- **The output budget is part of the contract.** Pi computes it as `min(0.8 * reserveTokens, model.maxTokens)`; with
  `maxTokens: 2048` declared, gemma hit the cap and the package fell back to the active model with "generation hit the
  token cap and the summary is incomplete". Declaring 8192 lets it finish - and lets it spend 86 seconds doing so.
- **Not settled:** whether 15,504 characters of gemma summary is *better* than 6,148 of strata's. That is the bench's
  job, and it needs the task, not this branch.

Arm A (`--compaction-model` unset) and arm B (`--compaction-model sentiment/unsloth/gemma-4-E4B-it-GGUF:IQ4_XS`) are
one flag apart; `pi-compaction-model` is installed in `agent-dir/`, so arm A is Pi's own compaction by the same code
path.

## Plan changes used to cost the whole prefix (fixed in 6e704ac)

The plan block (goal, direction, todos) rendered inside the system prompt at char 3,429 of a 3,829-char block, so any
change made the engine's prefix match fail there and the request billed **0 cached tokens** - the whole conversation
re-prefilled. Probe: `--probe-plan-tool`, which creates the plan through the `todos` tool (an externally written
`.pi/plan/*.json` is invisible to `before_agent_start`, so the first version of this probe measured nothing - `planAt`
stayed -1 for four requests).

| | requests with 0 cached |
| --- | --- |
| dynamic section (before) | 2 - the request after the goal appeared (3,639 tok) and after a second todo (3,854 tok) |
| static pointer + `plan` jabs (after) | 1 - the session's own cold start (3,533 tok); goal and todo changes then reused 98.5-99.8% |

`systemChars` is constant at 3,857 across all six requests of the after-run, which is the invariant that matters.
