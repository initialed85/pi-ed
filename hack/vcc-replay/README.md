# vcc-replay: score a compaction against the future the session actually had

A session file is an append-only record: every `compaction` entry is a real moment where the context was
rewritten, and the entries after it are what the session went on to need. That is an oracle we do not have to
invent. An identifier (a path, a command, a filename) that appears in the turns *after* a compaction is a fact the
post-compaction context had to carry, and only three things can carry it: the kept tail, the summary, or nothing.

`replay.mjs` builds the same pre-compaction branch, runs it through pi-vcc's own `session_before_compact` handler
(pure functions over entries - no model call, ~10 ms), and scores that summary and the one that was actually stored
against the same oracle. Two arms, one context, no GPU.

```shell
node replay.mjs cases/mcbot.jsonl --all        # every compaction in the session
node replay.mjs cases/mcbot.jsonl --index 3    # the 3rd compaction
```

Cases are session files copied out of live pods (`kubectl cp <pod>:/root/.pi/agent/sessions/<dir>/<file>.jsonl`),
kept out of git because they are 7 MB of someone's transcript.

## Setup trap

pi-vcc ships no `node_modules` (pi resolves its peer imports from the install tree). Standalone, resolution starts
at `/root/.pi/agent/npm/node_modules`, so the harness needs two symlinks there:

```shell
ln -s /root/.pi/agent/install/releases/1.8.0/node_modules/typebox /root/.pi/agent/npm/node_modules/typebox
mkdir -p /root/.pi/agent/npm/node_modules/@earendil-works
ln -s .../node_modules/@earendil-works/pi-coding-agent /root/.pi/agent/npm/node_modules/@earendil-works/pi-coding-agent
```

`preparation.fileOps` is `{read, written, edited}` as **Sets** - pi-vcc spreads them, so the shape is the contract.

## What the first measurement said (2026-12-10)

31 real compactions from two live sessions (mcbot 17, macker 16), scored on identifier retention:

| session | facts | stored summary | pi-vcc summary | kept tail (stored / vcc) | lost (stored / vcc) | median chars (stored / vcc) |
| --- | --- | --- | --- | --- | --- | --- |
| mcbot | 622 | 74 | 78 | 509 / 504 | 39 / 40 | 11,126 / 10,405 |
| macker | 495 | 204 | 210 | 241 / 234 | 50 / 51 | 10,444 / 9,091 |

The stored rows were Pi's default summariser (`fromHook: false`) on the local model: 19,003 chars written from a
request that consumed 36,794 input tokens. pi-vcc matched it on identifier retention within noise at 8-10 ms and
zero tokens. Identifier presence is not semantic retention, and pi-vcc additionally keeps every dropped entry
reachable by `vcc_recall` - but on this axis the model call bought nothing measurable.
