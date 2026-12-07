import { describe, expect, it } from "vitest";
import { detectStreamLoop } from "../extensions/stream-loop-guard.ts";

/** The degenerate filler pattern observed on Qwen4-35B-A3B (strata), repeated enough to clear the grace floor. */
const FILLER_BLOCK = "OK.\nNow.\nHere.\nMaking the call.\nAlright.\n";
const FILLER_LOOP = FILLER_BLOCK.repeat(20);

/** Genuinely varied prose, well over the minimum length, with no repeated cycle. */
const VARIED_PROSE = [
  "I inspected the pod and found the image tag pinned to the sha from the last commit.",
  "The deployment controller reconciled the state and reported the workload healthy.",
  "Next I compared the running config against the pinned manifest in home-ops.",
  "The only difference was a stale resource limit that nobody had bumped this quarter.",
  "So I drafted a change that raises the limit and leaves the rest untouched.",
  "Then I ran the smoke test against a scratch namespace to confirm the fix holds.",
  "Everything passed, so the change is ready to ship through the normal pipeline.",
].join("\n");

describe("detectStreamLoop", () => {
  it("cuts a repeated short-line filler cycle", () => {
    const result = detectStreamLoop(FILLER_LOOP);
    expect(result.loop).toBe(true);
    expect(result.cycle).toBe(5);
  });

  it("leaves varied prose alone", () => {
    expect(detectStreamLoop(VARIED_PROSE).loop).toBe(false);
  });

  it("does not anchor on repeated lines inside code fences", () => {
    const fenced = "Here is the loop:\n\n```\nconsole.log('x');\nconsole.log('x');\nconsole.log('x');\n```\n\nDone.\n";
    expect(detectStreamLoop(fenced.padEnd(700, "x ")).loop).toBe(false);
  });

  it("does not fire on a short response below the grace floor", () => {
    expect(detectStreamLoop(FILLER_BLOCK.repeat(2)).loop).toBe(false);
  });

  it("does not fire when the cycle is shorter than the minimum repeats", () => {
    // Two repeats of a 3-line cycle: below MIN_CYCLES=3.
    const two = "a\nb\nc\na\nb\nc\n";
    expect(detectStreamLoop(two.padEnd(700, " ")).loop).toBe(false);
  });
});