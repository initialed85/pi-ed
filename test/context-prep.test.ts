import { describe, expect, it } from "vitest";

import { estimateMessageTokens, normaliseCommand, prepContext, type Message } from "../lib/context-prep.ts";

let n = 0;
function call(name: string, args: Record<string, unknown>, output: string, opts: { isError?: boolean; thinking?: string } = {}): Message[] {
  const id = `c${++n}`;
  const content: any[] = [];
  if (opts.thinking) content.push({ type: "thinking", thinking: opts.thinking });
  content.push({ type: "toolCall", id, name, arguments: args });
  return [
    { role: "assistant", content },
    { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: output }], isError: opts.isError ?? false },
  ];
}
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
const big = (label: string, lines = 200) => Array.from({ length: lines }, (_, i) => `${label} line ${i} with some padding text`).join("\n");
const text = (m: Message) => (typeof m.content === "string" ? m.content : m.content.map((b: any) => b.text ?? "").join(""));

describe("prepContext", () => {
  it("is deterministic and leaves a small conversation alone", () => {
    const messages = [user("hi"), ...call("bash", { command: "ls" }, "a\nb")];
    const a = prepContext(messages, { keepRecentTokens: 20_000 });
    const b = prepContext(messages, { keepRecentTokens: 20_000 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.messages).toEqual(messages);
  });

  it("stubs a read superseded by a later read of the same file, even inside the window", () => {
    const messages = [user("go"), ...call("read", { path: "src/a.ts" }, big("old")), ...call("read", { path: "src/a.ts" }, big("new"))];
    const { messages: out, stats } = prepContext(messages, { keepRecentTokens: 1_000_000 });
    expect(text(out[2])).toMatch(/^\[superseded by a later read or write of the same file: read src\/a\.ts; 200 lines/);
    expect(text(out[4])).toContain("new line 199");
    expect(stats.superseded).toBe(1);
  });

  it("does not let a ranged read supersede a whole-file read", () => {
    const messages = [user("go"), ...call("read", { path: "a" }, big("whole")), ...call("read", { path: "a", offset: 10, limit: 5 }, big("part", 50))];
    const { messages: out } = prepContext(messages, { keepRecentTokens: 1_000_000 });
    expect(text(out[2])).toContain("whole line 0");
  });

  it("supersedes on edit only when asked", () => {
    const messages = [user("go"), ...call("read", { path: "a" }, big("old")), ...call("edit", { path: "a", edits: [{ oldText: "x", newText: "y" }] }, "Successfully replaced 1 block(s) in a.")];
    expect(text(prepContext(messages, { keepRecentTokens: 1_000_000 }).messages[2])).toContain("old line 0");
    expect(text(prepContext(messages, { keepRecentTokens: 1_000_000, supersedeReadsOnEdit: true }).messages[2])).toMatch(/^\[superseded: the file was edited later/);
  });

  it("collapses an earlier run of the same command and keeps the latest", () => {
    const messages = [user("go"), ...call("bash", { command: "npm  test" }, big("run1") + "\n1 failed"), ...call("bash", { command: "npm test" }, big("run2") + "\nall passed")];
    const { messages: out, stats } = prepContext(messages, { keepRecentTokens: 1_000_000 });
    expect(text(out[2])).toMatch(/^\[superseded by a later run of the same command: bash `npm test`/);
    expect(text(out[4])).toContain("all passed");
    expect(stats.repeated).toBe(1);
  });

  it("elides old outputs beyond the window with a tail, keeps calls and user turns", () => {
    const messages = [user("first ask"), ...call("bash", { command: "make" }, big("build") + "\nerror: missing foo.h"), user("second ask"), ...call("bash", { command: "ls" }, big("recent", 20))];
    const { messages: out, stats } = prepContext(messages, { keepRecentTokens: 500 });
    expect(text(out[2])).toBe("[older tool output elided: bash `make`; 201 lines, 7510 chars]\n…\nbuild line 199 with some padding text\nerror: missing foo.h");
    expect(out[1]).toEqual(messages[1]);
    expect(text(out[0])).toBe("first ask");
    expect(text(out[3])).toBe("second ask");
    expect(text(out[5])).toContain("recent line 19");
    expect(stats.elided).toBe(1);
  });

  it("never stubs tiny outputs", () => {
    const messages = [user("go"), ...call("write", { path: "a", content: "x" }, "Successfully wrote to a"), ...call("bash", { command: "ls" }, big("x"))];
    const { messages: out } = prepContext(messages, { keepRecentTokens: 0 });
    expect(text(out[2])).toBe("Successfully wrote to a");
  });

  it("drops reasoning only before the last user turn", () => {
    const messages = [user("a"), ...call("bash", { command: "ls" }, "x", { thinking: "old thoughts" }), user("b"), ...call("bash", { command: "pwd" }, "y", { thinking: "current thoughts" })];
    const { messages: out, stats } = prepContext(messages, { keepRecentTokens: 1_000_000 });
    expect(JSON.stringify(out[1])).not.toContain("old thoughts");
    expect(JSON.stringify(out[4])).toContain("current thoughts");
    expect(stats.thinkingDropped).toBe(1);
  });

  it("meets a budget by shrinking the window, then arguments, then dropping the oldest turns", () => {
    const messages: Message[] = [user("task")];
    for (let i = 0; i < 20; i++) messages.push(...call("bash", { command: `step ${i}` }, big(`s${i}`)));
    const before = messages.reduce((s, m) => s + estimateMessageTokens(m), 0);
    const window = prepContext(messages, { keepRecentTokens: 1_000_000, budgetTokens: Math.floor(before / 3) });
    expect(window.stats.tokensAfter).toBeLessThanOrEqual(Math.floor(before / 3));
    expect(window.stats.keepRecentTokens).toBeLessThan(1_000_000);
    expect(window.stats.messagesDropped).toBe(0);

    const writes: Message[] = [user("task")];
    for (let i = 0; i < 10; i++) writes.push(...call("write", { path: `f${i}`, content: big(`w${i}`) }, "Successfully wrote"));
    const tight = prepContext(writes, { keepRecentTokens: 0, budgetTokens: 3_000 });
    expect(tight.stats.argsShrunk).toBeGreaterThan(0);
    expect(tight.stats.tokensAfter).toBeLessThanOrEqual(3_000);

    const dropped = prepContext(writes, { keepRecentTokens: 0, budgetTokens: 300 });
    expect(dropped.stats.messagesDropped).toBeGreaterThan(0);
    expect(text(dropped.messages[0])).toBe("task");
    expect(text(dropped.messages[1])).toMatch(/earlier messages were removed/);
    // Every remaining tool result still has its call.
    const ids = new Set(dropped.messages.flatMap((m) => (m.role === "assistant" ? m.content.filter((b: any) => b.type === "toolCall").map((b: any) => b.id) : [])));
    for (const m of dropped.messages) if (m.role === "toolResult") expect(ids.has(m.toolCallId)).toBe(true);
  });

  it("normalises commands by whitespace only", () => {
    expect(normaliseCommand("  npm   test\n")).toBe("npm test");
    expect(normaliseCommand("npm test -- a")).not.toBe(normaliseCommand("npm test"));
  });
});

describe("prepContextEdits", () => {
  it("emits one edit per changed entry, none for unchanged ones, and null for dropped ones", async () => {
    const { prepContextEdits } = await import("../lib/context-prep.ts");
    const messages: Message[] = [user("task")];
    for (let i = 0; i < 10; i++) messages.push(...call("write", { path: `f${i}`, content: big(`w${i}`) }, `wrote f${i} ` + big(`o${i}`, 5)));
    const entries = messages.map((message, i) => ({ id: `e${i}`, message }));
    const loose = prepContextEdits(entries, { keepRecentTokens: 1_000_000 });
    expect(loose.edits).toEqual([]);
    const tight = prepContextEdits(entries, { keepRecentTokens: 0, budgetTokens: 300 });
    const byId = new Map(tight.edits.map((e) => [e.targetId, e]));
    expect(byId.has("e0")).toBe(false);
    expect(JSON.stringify(byId.get("e1")?.replacement)).toMatch(/earlier messages were removed/);
    expect(byId.get("e2")?.replacement).toBeNull();
    // Applying the edits reproduces prepContext's output (marker aside, which takes the first dropped entry's place).
    const { prepContext } = await import("../lib/context-prep.ts");
    const direct = prepContext(messages, { keepRecentTokens: 0, budgetTokens: 300 });
    const applied = entries.flatMap((e) => {
      const edit = byId.get(e.id);
      if (!edit) return [e.message];
      if (edit.replacement === null) return [];
      return [{ ...e.message, content: edit.replacement.content }];
    });
    expect(applied.map((m) => JSON.stringify(m.content))).toEqual(direct.messages.map((m) => JSON.stringify(m.content)));
  });
});
