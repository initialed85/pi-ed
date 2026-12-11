# Raw evidence: clip_safe soundness A/B (2026-12-12)

Companion to `../../2026-12-12-rustingstrata-clip-safe-is-load-bearing.md`.

**Read this first: the A/B here does NOT prove what it was run to prove.** The clip arm's differing
output is indistinguishable from ordinary run-to-run variance — `noise-*.json` shows six replicates
of the *identical* config producing six distinct outputs. The files are kept because a retraction
with no data behind it is just a second assertion.

| file | what it is |
|---|---|
| `noise-floor.sh` + `noise-1..6.json` | **the decisive run.** Six replicates, identical noclipped config, cold `--prompt-cache` each time: 6 distinct `P-target` outputs. This is what killed the A/B verdict. |
| `why-nondeterministic.sh` + `g1..g3.json` | server restarted greedy (`--temp 0 --top-k 1 --min-p 0 --presence-penalty 0`); still varies, so the cause is not per-request temperature being ignored. |
| `mtp-variance.sh` + `nomtp-1..4.json` | `--mtp 0` (speculative decoding off) with greedy: still 4/4 distinct. MTP is not the cause either. |
| `clip-sound2.sh` + `armA1/armA2/armB.json` | the original 3-arm A/B. Arm B differs, but see above — that difference is within noise. Kept for the cache-path evidence (`reused 13` vs `reused 2738` of `keep 5454`), which *is* valid. |
| `clip-probe2.py` | sends the identical W-then-P sequence, records output sha + usage per request. |
| `armA1-server.txt` / `armB-server.txt` | server logs proving arm B took the clipped path rather than re-prefilling. |
| `run1-*` | an earlier **confounded** attempt, kept as a worked example. Its arm B never clipped (`2613 of keep 2613`, an exact match) yet printed a confident verdict. Do not rerun: it does not clear `--prompt-cache`, and it overwrites `armB.*`. |

Logs are `.txt` not `.log` because `.gitignore:4` excludes `*.log`; the prior
`logs-issue333/` directory uses the same convention.

All scripts read the API key from `$STRATA_API_KEY` rather than hardcoding it. Resolve it on the
target box (`sed -n "s/.*--api-key \([^ ]*\).*/\1/p" /tmp/restart8088b.sh`) so it never transits
the operator's shell.

## The methodological rule this bought

Before believing any A/B difference on this box, measure the number of distinct outputs under a
**null** config — two arms that differ by nothing but luck. One reproducing pair is not
determinism. The counterexample to the original verdict was sitting one column over from the row
being quoted (`W-park` vs `P-target` in the same evidence files); reading only the row that
supported the conclusion is how a wrong verdict survives review.