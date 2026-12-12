# AGENTS.md

Conventions for agents working in this repository. Short on purpose: each rule here is one that
cost us something measurable, and the evidence is named so it can be re-checked rather than
believed.

## Keep the system prompt for fixed facts, not procedures

The system prompt is the front of every request the agent makes. It is a **cached prefix**: change one
character and the cache key moves, so the whole conversation in front of the model is re-prefilled. It
is also in front of the model on **every turn of every session**, whether or not the situation it
describes is happening. Both properties make it the wrong place for anything but stable facts.

Put an instruction in the most specific place that still sees it when it is needed:

| where | belongs there |
|---|---|
| system prompt | what exists and what it is for. Stable for the life of the session |
| tool description / promptGuidelines | a cheat sheet for calling that tool: what each action is for, which fields matter |
| the event or message that needs it | procedure: how to reply to *this*, what to do when *this* happens |
| appended messages | state: todos, plans, checkpoints, checkpoints' contents. Anything that moves |

### Why, measured

- **`extensions/plan.ts` (2026-12-10).** The rendered plan block used to sit inside the system prompt.
  Every goal or todo change rewrote the prefix, so the request billed **0 cached tokens and the whole
  conversation was re-prefilled** — and todos move most turns. Fixed by putting a *static pointer*
  there and appending the state as `plan` messages instead. The comment recording this is still in the
  file; keep it.
- **`pi-team-room`, commit `421a3d5` (2026-12-11 UTC; 2026-12-12 on this pod's clock).** The
  acknowledgement-emoji etiquette was in its system-prompt protocol, so every session was told how to
  close an exchange it had not had. A small model (Qwen4-35B-A3B) began replying to its human with
  the acknowledgement emoji in turns where no teammate had written at all. The same rule already
  travelled with each teammate message, where it belongs. Moved there; the system-prompt copy was
  pure leakage.

  Both repos now carry this rule, and each copy cites the other by commit so they can be re-checked
  against one another: this file is the `pi-ed` side, `pi-team-room`'s own `AGENTS.md` (added in
  `56bffc0`) is the other. Dates differ between the two clocks on the same event - cite the commit,
  not the date, when the distinction matters.

Both failures are the same shape: **conditional instructions stated unconditionally.**

### Rules

1. Do not put in the system prompt anything that only matters when a particular event occurs. Deliver
   it with that event.
2. Do not put in the system prompt anything that changes during a session. Append it as a message.
3. Keep what does live there to a cheat sheet — what exists, what it is for. A new extension's
   system-prompt addition should be a sentence or two, not a section.
4. Prefer the tool description for "how to call this" and the event text for "how to respond to this".
   Procedural prose in a tool description is still in front of every turn; the same test applies.
5. When trimming guidance that tests assert on, keep the behaviour and change the wording, or change
   the test deliberately and say why in the commit. Do not delete an assertion to make a trim pass.

### Verifying

- This repository already has tests that pin the rule, and they are the pattern to copy:
  `test/plan-extension.test.ts` asserts that only a **static pointer** goes in the prompt, that the
  pointer stays byte-identical ("or it costs a prefix every turn"), and that the section carries no
  state ("which is what keeps the prefix stable across a todo change").
- `pi-team-room` asserts the same property from the other side in `test/harness.mjs`: the system prompt
  does not change when peer status changes, a checkpoint moves, a tree rewinds or a compaction
  happens, and dynamic teammate content "cannot pollute the system prompt".
- If you are about to add prose to a system prompt, ask what it costs on a session that never needs
  it. That question is the whole rule.

## `master` is what runs

This repo is deployed by **branch, not by pin**. Every pod's `settings.json` lists
`git:github.com/initialed85/pi-ed` with no `@sha`, so whatever is on `master` is what runs. Ed's standing
instruction (2026-12-12): *"i don't care about version pinning, i care about latest"* — with the
caveat that a CI-driven bump may replace this arrangement one day.

Two consequences for anyone working here.

**1. `master` has to stay releasable.** There is no pin to buy time between a bad commit and the
fleet: an unpinned master reaches every pod at its next update, with no gate. Run `npm test` before
pushing. Two failures in `test/memory-ui.test.ts` are pre-existing and environmental (this pod's
graph store has no `memory.edge` relation), which is precisely why they must not become background
noise — "3 failed, that's normal" is how a real regression gets waved through.

**2. "Pinned to master" is not "running master".** As of 2026-12-12 the pod's start path
(`pi-images` under tmux) does not run `pi update`, so a *restarted* pod reuses the git checkout it
already had; only a *fresh* pod clones master. The intended convention is that a restart picks up
latest, so treat the start path as owing an update and verify rather than assume:

```shell
git -C /root/.pi/agent/git/github.com/initialed85/pi-ed rev-parse --short HEAD
```

## Evidence over confidence

Numbers in commits, comments and investigations should name the measurement and the conditions that
produced it — configuration, depth, denominator. `investigations/` holds the raw logs for the claims
made there; when a conclusion is retracted, the retraction goes in the same document, at the top, and
the evidence file is kept. A verdict with no data behind it is worse than an open question, because it
stops the next person looking.
