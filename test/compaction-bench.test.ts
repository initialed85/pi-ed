import { describe, expect, it } from "vitest";

import { actionOf, editValidity, fileStates, grade, normCommand } from "../bench/compaction/score.ts";
import { answerFor, scoreProbe, type Probe } from "../bench/compaction/probes.ts";

describe("bench/compaction scoring", () => {
  it("normalises commands by cd, env and timeout prefixes", () => {
    expect(normCommand("cd /x && FOO=1 timeout 60 cargo  build")).toBe("cargo build");
  });

  it("grades tool calls exact / partial / miss", () => {
    const real = { kind: "tool" as const, name: "read", args: { path: "/r/src/a.rs" } };
    expect(grade(real, { kind: "tool", name: "read", args: { path: "src/a.rs" } }, "/r")).toBe("exact");
    expect(grade(real, { kind: "tool", name: "read", args: { path: "/r/src/b.rs" } }, "/r")).toBe("partial");
    expect(grade(real, { kind: "tool", name: "bash", args: { command: "ls" } }, "/r")).toBe("miss");
    const bash = { kind: "tool" as const, name: "bash", args: { command: "cd /r && cargo test -p a" } };
    expect(grade(bash, { kind: "tool", name: "bash", args: { command: "cargo test -p a" } }, "/r")).toBe("exact");
    expect(grade(bash, { kind: "tool", name: "bash", args: { command: "cargo build" } }, "/r")).toBe("partial");
  });

  it("reads Qwen's XML tool call when the server left it in the text", () => {
    const a = actionOf({ content: "<tool_call>\n<function=bash>\n<parameter=command>\nls -la\n</parameter>\n</function>\n</tool_call>" });
    expect(a).toEqual({ kind: "tool", name: "bash", args: { command: "ls -la" } });
  });

  it("splits a combined reply by Q-number, ignoring numbered lists inside answers", () => {
    const reply = "Q1:\n1. a.rs\n2. b.rs\n\nQ2: error: boom";
    expect(answerFor(reply, 0, 2)).toContain("b.rs");
    expect(answerFor(reply, 1, 2)).toContain("boom");
  });

  it("scores a stale probe as current, stale or miss", () => {
    const p: Probe = { id: "s", kind: "stale", question: "", answer: { oldLine: "x = 1", newLine: "x = 2" } };
    expect(scoreProbe(p, "x = 2").label).toBe("current");
    expect(scoreProbe(p, "x = 1").label).toBe("stale");
    expect(scoreProbe(p, "dunno").label).toBe("miss");
  });

  it("tells a generated edit against the current file from one against an older version", () => {
    const entries = [
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "1", name: "read", arguments: { path: "/a" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "1", content: [{ type: "text", text: "alpha\nbeta\n" }] } },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "2", name: "edit", arguments: { path: "/a", edits: [{ oldText: "beta", newText: "gamma" }] } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "2", content: [{ type: "text", text: "ok" }] } },
    ];
    const states = fileStates(entries);
    expect(editValidity({ kind: "tool", name: "edit", args: { path: "/a", edits: [{ oldText: "gamma", newText: "x" }] } }, states, "/")).toBe("valid");
    expect(editValidity({ kind: "tool", name: "edit", args: { path: "/a", edits: [{ oldText: "beta", newText: "x" }] } }, states, "/")).toBe("stale");
  });
});
