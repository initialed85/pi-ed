# Raw evidence: clip_safe soundness A/B (2026-12-12)

Companion to `../../2026-12-12-rustingstrata-clip-safe-is-load-bearing.md`.

| file | what it is |
|---|---|
| `clip-sound2.sh` | driver: 3 arms, each a restart with `--prompt-cache` cleared first |
| `clip-probe2.py` | sends the identical W-then-P sequence, records output sha + usage per request |
| `armA1.json` / `armA2.json` | control arms, guard as shipped: outputs IDENTICAL (sha `0ff494130fae21d1`) |
| `armB.json` | `STRATA_FORCE_CLIP=1`: output DIFFERS (sha `32362522183db607`) |
| `armA1-server.txt` / `armB-server.txt` | server logs; both arms show `reused 13` vs `reused 2738` of `keep 5454` |

Logs are `.txt` not `.log` because `.gitignore:4` excludes `*.log`; the prior
`logs-issue333/` directory uses the same convention.

The two control arms agreeing is what makes the arm-B difference mean something: without a
reproducing control, "the outputs differ" could be ordinary run-to-run variance.
