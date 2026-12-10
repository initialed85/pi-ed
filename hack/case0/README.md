# Case 0: one real compaction, driven without a keyboard

A real session branch (mcbot, cut immediately before its 2026-12-03T12:23Z compaction at `tokensBefore: 114,943`) is
resumed in a throwaway project and compacted once, through pi in RPC mode, with the provider pointed **straight at
strata** so rooter routing cannot be the explanation. `case0.py` sends `get_state`, optionally disables
auto-compaction, optionally touches `.pi/reverse-compaction/trigger-now`, sends one turn, and logs every protocol
record with a timestamp.

```shell
PI_VCC_CONFIG_PATH=$PWD/vcc-off.json python3 case0.py --session sessions/<file>.jsonl --no-compact --trigger \
  --prompt "reply with the single word ok"
```

`vcc-off.json` is not optional: pi-vcc is installed in this pod, and with `overrideDefaultCompaction: true` it wins
the `session_before_compact` hook (the runner keeps the *last* non-null result). Measured twice: our handler ran for
36 s and produced 6,110 chars, pi-vcc answered in 25 ms and its 22,144-char summary is what got persisted.

## What it measured (2026-12-10)

| | |
| --- | --- |
| Pi's summarisation prompt | **30,774 tokens**, not 114,943 - Pi caps what it sends to the summariser |
| Box time for that | prefill 20.8 s at 1,481 tok/s + 1,609 output at 105.9 tok/s = 36 s wall |
| Our ladder's summary | 4,193-6,148 chars, 13.6-47.1 s (`kind:"ladder"` rows) |
| Cache reuse on our compaction | **0 of 27,314**; box said `cache_begin: matched 9` |
| Cache reuse on the *next* turn after compaction | `input 19,603, cacheRead 8,165` - the system block is shared, everything the compaction rewrote is cold |

The zero is structural, not routing: the reverse request is `streamSimple(model, { messages })` - no system block and
no tool declarations (`tools=0` in the box log) - while the live prompt *begins* with an ~8k-token system block and
its tools. The match dies at token 9, before the first message. `renderMatch: true` never noticed, because it compares
the reasoning flag and a tool count. `2496bba` captures the rendered payload from `before_provider_request` and
sends that instead (`PI_ED_REVERSE_PREFIX=payload|payload+tools|transcript`) - unit-tested, **not yet proven in
vivo**: in the harness runs the hook fell back to the ladder instead of producing a reverse row.
