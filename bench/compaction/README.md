# bench/compaction: what does a compaction cost the next turn?

A compaction is judged by what the session does next. This bench takes real Pi sessions, cuts each one just before the
point where Pi would compact (~108k model tokens), builds several versions of the context at that cut, and asks the
local model, from each version, to do what the session really did next. It also asks short recall questions about the
part a compaction removes. Everything runs on the two RustingStrata boxes; nothing leaves the LAN.

Results and recommendations: [`RESULTS.md`](RESULTS.md).

## Variants

| name | what the model sees at the cut | model call to build it |
|---|---|---|
| `full` | every message, uncompacted (the baseline; what the session really had) | none |
| `full2` | `full` again: the run-to-run noise floor (the server is not bit-exact even at temperature 0) | none |
| `pi` | Pi's own compaction: Pi's `prepareCompaction` cut (keepRecentTokens 20000), Pi's `compact()` summary prompt, written on the Mac with thinking off (the background-compaction production path) | summary on the Mac |
| `vcc` | pi-vcc 0.13.1's compaction (algorithmic extraction, no model), with the desktop's `pi-vcc-config.json` | none |
| `prep` | `lib/context-prep.ts`: every user turn, assistant text and tool call kept; tool outputs older than a 20k-token recency window stubbed; superseded reads and re-run commands stubbed everywhere | none |
| `prep@48k` ... `prep@16k` | `prep` with a whole-prompt budget: the window shrinks, then big old `write`/`edit` arguments are cut, then the oldest turns go | none |
| `prepsum` | `prep`, then Pi's compaction over the prepped messages (the summariser reads less: median 30k vs 48k input tokens) | summary on the Mac |
| `tail@24k` | control: the first user message and the newest raw messages that fit 24k | none |

Every variant of a case gets the same system prompt and the same tool block (the session's own declared tools when the
session recorded them, else Pi's definitions), rendered through pi-ai's openai-completions provider exactly as Pi
would send it.

## Measures

- **Next action** (4 per case). For step *k*, the context is the variant at the cut plus the session's real messages up
  to step *k* (the compaction happened once, at the cut, and the session carried on). The model's first tool call is
  graded against the real one: *exact* (same tool and path, or a bash command that is the same after dropping `cd X &&`,
  env and `timeout`, or >= 0.7 token overlap), *partial* (same tool, same file name or directory, or same program),
  *miss*. Score = exact 1, partial 0.5. *Agrees with full* compares against the `full` variant's own answer instead of
  the real one, which separates "compaction changed the behaviour" from "the model would not have done that anyway".
- **Recall probes**, mechanically extracted from the region before Pi's cut (the part a summary replaces), only where
  the answer is not visible in the raw kept tail:
  - `files`: list the files created or modified earlier (recall of their names);
  - `error`: quote the error line a named command printed (hit if >= 60% of its content words come back);
  - `user`: finish a user message from its first eight words (content-word recall);
  - `value`: what a constant was set to in a file that was read (exact);
  - `stale`: what an edited line says now (*current* = the edited text; *stale* = the pre-edit text).
- **Cost**: prompt tokens, cold prefill time on the 9070 (`/v1/state/prefill` of the variant), decode tok/s, and for
  `pi`/`prepsum` the summary's wall time on the Mac.

Decoding is as greedy as the server allows (`temperature 0, top_k 1, presence_penalty 0`), `reasoning_effort: off`,
`max_tokens` 768 for steps and 400 for probes. The server is still not bit-exact run to run (MTP drafting and batched
kernels), which is what `full2` measures.

## Running it

Requirements: Node 22.18+ (runs the TypeScript directly), a Pi release's `node_modules` (default: the managed install's
current version), pi-vcc's package directory with a `node_modules` symlink to that release's, and the two servers.

```shell
B=bench/compaction
export PI_NODE_MODULES=~/.pi/agent/install/releases/1.10.0/node_modules
export PI_VCC_DIR=/path/to/@sting8k/pi-vcc            # ln -s $PI_NODE_MODULES $PI_VCC_DIR/node_modules
export PI_CODING_AGENT_DIR=/path/to/dir/with/pi-vcc-config.json

node $B/survey.ts ~/.pi/agent/sessions/*/*.jsonl > survey.jsonl        # candidates: size, tool mix, continuation
node $B/cases.ts --out cases --target 108000 --steps 4 <session.jsonl>...  # cut with the server's tokenizer
node $B/summarise.ts --cases cases --out summaries                      # pi + prepsum summaries on the Mac, cached
node $B/run.ts --cases cases --summaries summaries --out results --concurrency 2
node $B/score.ts --cases cases --results results
```

`run.ts` appends to `results/rows.jsonl` and skips (case, variant) pairs it already finished, so it can be stopped and
restarted, and run again later for variants whose summaries were not ready. Cases, summaries and results contain
transcript text: keep them out of git and off any external service.

## Files

| file | what |
|---|---|
| `pi.ts` | loads Pi's own modules from an installed release (`prepareCompaction` is not exported by the package) |
| `session.ts` | branch walking and token estimates over a session file |
| `survey.ts` | candidate sessions |
| `cases.ts` | cut a session at N model tokens (binary search with `/tokenize`) and keep the next steps |
| `variants.ts` | the variants above, built with Pi's projection, `compact()`, and pi-vcc's own hook |
| `render.ts` | Pi's system prompt and tools, pi-ai's request rendering |
| `strata.ts` | the HTTP client: chat, `/v1/state/prefill`, `/tokenize` |
| `probes.ts` | probe extraction and scoring |
| `run.ts` | the runner |
| `score.ts` | the tables |
