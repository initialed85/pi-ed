# Raw evidence: clip_safe soundness A/B (2026-12-12)

Companion to `../../2026-12-12-rustingstrata-clip-safe-is-load-bearing.md`.

| file | what it is |
|---|---|
| `clip-sound2.sh` | driver: 3 arms, each a restart with `--prompt-cache` cleared first |
| `clip-probe2.py` | sends the identical W-then-P sequence, records output sha + usage per request |
| `run1-*` | the **confounded** first attempt, kept as a worked example of what it looks like when an A/B proves nothing. Its arm B never clipped (`2613 of keep 2613`, an exact match) yet printed a confident verdict. Do not rerun it: it does not clear `--prompt-cache`, and it overwrites `armB.*`. |
| `armA1.json` / `armA2.json` | control arms, guard as shipped: outputs IDENTICAL (sha `0ff494130fae21d1`) |
| `armB.json` | `STRATA_FORCE_CLIP=1`: output DIFFERS (sha `32362522183db607`) |
| `armA1-server.txt` / `armB-server.txt` | server logs; both arms show `reused 13` vs `reused 2738` of `keep 5454` |

Logs are `.txt` not `.log` because `.gitignore:4` excludes `*.log`; the prior
`logs-issue333/` directory uses the same convention.

The two control arms agreeing is what makes the arm-B difference mean something: without a
reproducing control, "the outputs differ" could be ordinary run-to-run variance.

All scripts read the API key from `$STRATA_API_KEY` rather than hardcoding it.
