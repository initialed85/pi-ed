# pi-ed state as of 2026-12-10 (what shipped, what is still open)

Short, and only things that were verified on the day. Written so a successor agent does not re-derive
or, worse, re-ship them.

## Shipped

- **Prefix-preserving ("reverse") compaction** in pi-ed: commit `6d2889f` (this repo).
  - Opt-in, inert by default; any unsupported case falls back to the old path.
  - It continues a conversation rather than splicing: capture stays the literal last request, and the
    rebuilt prefix is the capture plus everything appended since plus the instruction. Do not
    "optimise" that into a splice — it broke byte-identity when tried.
- Rolled out via home-ops: `PI_ED_REF=6d2889f9289fae9fe8885c5239d8ba332790dd6c` in commit `185243e`,
  17 pi-ed pods `Running` after the rollout.
- **Engine clip fail-closed** (`clip_safe` in RustingStrata `src/gpu_model/prefill.rs`): the clip was
  unsound on hybrid models, so it now fails closed. Lives **only on the fork**
  `initialed85/RustingStrata`, branch `clip-parked-prefix`, commits `615e254` + `5f90abb`. Opening it
  upstream is Ed's call; do not push it there unasked.

## Open, and blocked on a human

- **t20** — does the percent-completion bar have to gate? The `clearsMargin 54000` bypass is the
  question. Blocked on Ed; do not change gate semantics on inference.
- Whether to pin the box's RustingStrata binary to a specific build, instead of tracking `main`.
- Unproven / unexplored plan items from the same tranche: the threshold-trigger arm of
  `session_before_compact`, **t18**, **t27** (live 1800, `configmap-credentials.yaml:89`), **t29**,
  **t31**, **t34**, **t35**.

## Standing rules that were learned the hard way

- Never set `PI_ED_REF` to `master`, an abbreviation, or empty: a full 40-char sha or a roll tag.
- `--parallel` kills MTP on this stack; the box serves single-slot with `--kv turbo3 --mtp 2`.
- A code owner who has a fix pushes it and the pipeline publishes; no push gate. No force-push, no
  tagging, no deletions outside my lane.
- Measured claims only, with the denominator. A filtered grep that matched nothing is "the filter
  matched nothing", not "0 findings".

## The other investigation from this session

RustingStudio/RustingStrata#333 — see `2026-12-10-rustingstrata-333-spec-vs-greedy.md`. That is where
the recent work went; this file exists so the pi-ed side is not lost behind it.
