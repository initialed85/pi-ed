# Investigations

Notes written by the agents that did the work, for the agent that picks it up next. Read the
dated file(s) before re-measuring anything: most of what looks like an open question here has
already been run once, and several wrong turns are recorded deliberately so they don't get retaken.

| file | what it covers | state |
|---|---|---|
| `2026-12-10-rustingstrata-333-spec-vs-greedy.md` | RustingStudio/RustingStrata#333: HIP spec-decoding does not match greedy on Qwen4; the F8_E4M3 WMMA scale bug; box access, repro commands, measurement tables, pitfalls | open issue, my side answered; one unexplained HIP init flake |
| `2026-12-09-pi-ed-shipped-state.md` | what shipped in pi-ed (reverse compaction, `PI_ED_REF` pin), what is blocked on a human, standing rules | shipped, with open items |
| `logs-issue333/` | the raw logs and the posted replies behind the #333 note | as posted |

Conventions used in these files:

- Every number carries its denominator: which host, which model file, which commit, which backend.
- A claim that came from a filtered log says what the filter dropped. A filter that matched
  nothing is written as "the filter matched nothing", never as a zero.
- Failure claims are anchored to `file:line` plus the enclosing `fn`, because a test's name is a
  label, not a spec (`qwen4_gpu_matches_cpu` ends by calling `spec_matches_greedy`).
- No credentials. Where a command needs a key, the file says where the key lives, not what it is.
