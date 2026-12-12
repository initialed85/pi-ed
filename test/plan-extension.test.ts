import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createFakePi, createContext, callTool, renderedWidget, type FakePi, type FakeContext, type FakeUi } from "./harness.ts";
import { PANEL_MAX_STEPS } from "../extensions/plan.ts";
import { goalOwner, planDir, PLAN_BLOCK_MAX_CHARS, PLAN_SCHEMA_VERSION, readPlan, setGoalFromModel, type PlanRecord } from "../lib/plan.ts";

/**
 * `/goal`, wired to a real filesystem in a temp cwd and driven through the lifecycle it will actually see.
 *
 * The interesting assertions are the two that look boring. The first is that the goal arrives as a **prompt
 * section**, not as an injected message: Pi wraps named sections in a tag and patches only the ones that changed
 * (`docs/extensions.md`, `before_agent_start`), so a goal that does not change costs nothing on the next two
 * hundred turns. The alternative vehicles all tax every turn - and the one that looks cheapest, appending the block
 * to the compaction summary, is refused by `compaction-summary-guard`, whose `overBudget` check and `trimToBudget`
 * both act on `result.summary.length` across three separate return paths. That is why no test here mentions
 * compaction: the design goal is that this extension has nothing to know about it.
 *
 * The second is what a damaged plan file does: nothing, except say so. A corrupt or foreign-schema file is the one
 * case where an agent could reasonably decide to "fix" state by overwriting it, and the human's goal would be gone
 * with no trace - so the wiring carries the problem through to the write path and refuses, and a test reads the
 * damaged bytes back off disk afterwards.
 *
 * The rest is the contract of one command: set replaces and keeps what it replaced, bare `/goal` reports,
 * `clear` clears only when it is the whole argument, print mode stays silent but still loads the goal into the
 * prompt, and a session id that is not a safe filename never reaches the filesystem.
 */

const MODULE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../extensions/plan.ts");
const STATUS_KEY = "plan";
const SECTION_KEY = "plan";
const ID = "01a1c4d0-2f3a-7b4c-9d5e-1f2a3b4c5d6e";
const OTHER = "01a1c4d0-0000-7b4c-9d5e-1f2a3b4c5d6e";

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

type Harness = { pi: FakePi; cwd: string; context: FakeContext; ui: FakeUi };

async function setup(options: { sessionId?: string; cwd?: string; hasUI?: boolean; mode?: "tui" | "rpc" | "print" | "json" } = {}): Promise<Harness> {
  const cwd = options.cwd ?? mkdtempSync(path.join(tmpdir(), "pi-ed-plan-cmd-"));
  if (options.cwd === undefined) dirs.push(cwd);
  const pi = createFakePi();
  const record = createContext({ cwd, sessionId: options.sessionId ?? ID, hasUI: options.hasUI ?? true, ...(options.mode ? { mode: options.mode } : {}) });
  const mod = await import(MODULE);
  (mod as { default: (api: unknown) => void }).default(pi as any);
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, record.context);
  return { pi, cwd, context: record.context, ui: record.ui };
}

/** Fire the turn-start event the way Pi does, with the mutable prompt sections an empty session would carry. */
async function startTurn(harness: Harness, sections: Record<string, string> = { preamble: "you are a coding agent" }) {
  const event = { type: "before_agent_start", messageType: "user", prompt: "carry on", systemPrompt: "you are a coding agent", systemPromptOptions: { sections } };
  await harness.pi.emit("before_agent_start", event, harness.context);
  return event.systemPromptOptions.sections as Record<string, string>;
}

/**
 * The `plan` messages a session has written into its transcript.
 *
 * This is the design now, and the reason the assertions below changed: the state cannot live in the system-prompt
 * section, because a change to a section that sits *inside* the system block makes the whole prompt cache-miss
 * (measured 2026-12-10: 0 cached on the request after a goal appeared and again after a second todo). A `custom`
 * message extends the prefix instead, so it costs its own tokens.
 */
const planJabs = (harness: Harness) =>
  harness.pi.sentMessages
    .filter((sent) => sent.message?.customType === "plan")
    .map((sent) => String(sent.message?.content ?? ""));

async function runGoal(harness: Harness, args: string) {
  await harness.pi.commands.get("goal")!.handler!(args, harness.context);
}

async function runDirection(harness: Harness, args: string) {
  await harness.pi.commands.get("direction")!.handler!(args, harness.context);
}

async function runTodo(harness: Harness, args: string) {
  await harness.pi.commands.get("todo")!.handler!(args, harness.context);
}

/** Press the panel key the way the TUI would: the recorded handler, called with a context. */
async function pressPanelKey(harness: Harness) {
  await harness.pi.shortcuts.get("shift+down")!.handler(harness.context);
}

async function callTodos(harness: Harness, params: Record<string, unknown>) {
  return callTool(harness.pi, "todos", params, harness.context);
}

const toolText = (result: { content: Array<{ text?: string }> }) => result.content.map((c) => c.text ?? "").join("\n");

const planFile = (cwd: string, sessionId = ID) => path.join(planDir(cwd), `${sessionId}.json`);

/** The stored plan, read back from disk: these tests are about what survives a write, not a live object. */
const currentPlan = (harness: Harness) => readPlan(harness.cwd, ID).plan!;

describe("the surface", () => {
  it("registers two commands, one tool, one key, and only the events it needs", async () => {
    const harness = await setup();
    expect([...harness.pi.commands.keys()].sort()).toEqual(["direction", "goal", "todo"]);
    // The aim has no model-facing door; the list does, because the work on a list is done by the agent. The tool is
    // named for the list and not for the plan, so its name cannot imply it writes the goal too.
    expect([...harness.pi.tools.keys()]).toEqual(["todos"]);
    expect([...harness.pi.shortcuts.keys()]).toEqual(["shift+down"]);
    expect(harness.pi.flags.size).toBe(0);
    expect(harness.pi.lifecycleEvents).toEqual(["session_start", "session_shutdown", "session_info_changed", "before_agent_start", "session_compact"]);
    expect(harness.pi.appendedEntries).toHaveLength(0);
    expect(harness.pi.sentUserMessages).toHaveLength(0);
  });

  it("gives the model a tool whose door to the aim has a precedence, not a key", async () => {
    const harness = await setup();
    const tool = harness.pi.tools.get("todos")!;
    const schema = JSON.stringify(tool.parameters);
    // The authority split, pinned where a future edit would break it. It used to read "no action writes the goal";
    // Ed reversed that on 2026-12-12 so long-running agents can aim themselves, and the replacement rule is what
    // this now guards: the goal is reachable, the direction is not, and the guidelines state the precedence out
    // loud rather than leaving it to the enum.
    expect(schema).toMatch(/"goal"/);
    expect(schema).not.toMatch(/"direction"/);
    const guidelines = String((tool.promptGuidelines ?? []).join(" "));
    expect(guidelines).toContain("Set the goal when the session has none");
    expect(guidelines).toContain("Never replace a goal a human set");

    // The old action name is still refused, so a name from the old contract cannot reach the new branch.
    const result = await callTodos(harness, { action: "set_goal", text: "steal the aim" });
    expect(result.details.ok).toBe(false);
    expect(toolText(result)).toContain("unknown action");
    expect(harness.pi.appendedEntries).toHaveLength(0);
  });

  it("sets a goal eagerly when the session has none", async () => {
    const harness = await setup();
    const result = await callTodos(harness, { action: "goal", text: "ship the parser" });
    expect(result.details.ok).toBe(true);
    expect(currentPlan(harness).goal).toBe("ship the parser");
    expect(currentPlan(harness).goal_by).toBe("model");
  });

  it("replaces a goal it set itself, but only with a reason", async () => {
    const harness = await setup();
    await callTodos(harness, { action: "goal", text: "ship the parser" });

    // No reason: refused, because an aim that moves without one reads as drift.
    const refused = await callTodos(harness, { action: "goal", text: "ship the lexer" });
    expect(refused.details.ok).toBe(false);
    expect(toolText(refused)).toContain("one-line reason");
    expect(currentPlan(harness).goal).toBe("ship the parser");

    const ok = await callTodos(harness, { action: "goal", text: "ship the lexer", why: "the parser was already done" });
    expect(ok.details.ok).toBe(true);
    expect(currentPlan(harness).goal).toBe("ship the lexer");
    expect(currentPlan(harness).goal_by).toBe("model");
    expect(currentPlan(harness).goal_note).toBe("the parser was already done");
    expect(currentPlan(harness).goal_prev).toBe("ship the parser");
  });

  it("refuses to replace a human's goal and says what to do instead", async () => {
    const harness = await setup();
    await runGoal(harness, "what the human wants");

    const result = await callTodos(harness, { action: "goal", text: "what the model prefers", why: "looks easier" });
    expect(result.details.ok).toBe(false);
    expect(result.details.asked).toBe(true);
    const text = toolText(result);
    expect(text).toContain("the goal is the human's");
    expect(text).toContain("The human's aim stands: what the human wants");
    expect(text).toContain("Proposed aim: what the model prefers");
    expect(text).toContain("keep working toward");
    // The aim is untouched, and nothing was written.
    expect(currentPlan(harness).goal).toBe("what the human wants");
    expect(currentPlan(harness).goal_by).not.toBe("model");
    expect(harness.pi.appendedEntries).toHaveLength(0);
  });

  it("treats a goal with no recorded provenance as the human's", () => {
    // Plans written before `goal_by` existed carry no provenance. Read as human, so the first deploy cannot hand a
    // model the right to overwrite an aim nobody offered it - every aim already on disk is a human's.
    // Driven at the substrate rather than through the tool: `current(ctx)` loads the plan once at session start, so a
    // file written afterwards would be testing the harness cache, not the rule.
    const legacy = { v: PLAN_SCHEMA_VERSION, session_id: ID, goal: "an aim from an older build", todos: [], updated_at: "2026-12-01T00:00:00.000Z" } as PlanRecord;
    expect(goalOwner(legacy)).toBe("human");
    const refused = setGoalFromModel(legacy, "replacement", "2026-12-12T00:00:00.000Z", "because");
    expect(refused.asked).toBe(true);
    expect(refused.changed).toBe(false);
    expect(refused.plan.goal).toBe("an aim from an older build");

    // And the same record becomes the model's to move once the model has set it, with a reason.
    const first = setGoalFromModel({ ...legacy, goal: undefined }, "a new aim", "2026-12-12T00:00:00.000Z", "");
    expect(first.changed).toBe(true);
    expect(first.plan.goal_by).toBe("model");
    expect(goalOwner(first.plan)).toBe("model");
  });

  it("starts with nothing on disk and only a static pointer in the prompt", async () => {
    const harness = await setup();
    const sections = await startTurn(harness);
    // The pointer says how to record a plan; it carries no state, so it never changes and never costs a prefix.
    expect(sections[SECTION_KEY]).toContain("/goal");
    expect(sections[SECTION_KEY]).not.toMatch(/^GOAL/m);
    expect(readdirSync(harness.cwd)).toEqual([]);
    expect(planJabs(harness)).toEqual([]);
    expect(harness.ui.statuses.get(STATUS_KEY)).toBeUndefined();
  });
});

describe("/goal", () => {
  it("sets the goal, writes it under the session id, and paints the status line", async () => {
    const harness = await setup();
    await runGoal(harness, "ship the plan substrate in three validated steps");

    const stored = readPlan(harness.cwd, ID).plan!;
    expect(stored.goal).toBe("ship the plan substrate in three validated steps");
    expect(stored.goal_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(stored.session_id).toBe(ID);
    expect(JSON.parse(readFileSync(planFile(harness.cwd), "utf8"))).toEqual(stored);
    expect(harness.ui.statuses.get(STATUS_KEY)).toContain("ship the plan substrate");
    expect(harness.ui.notifications.at(-1)?.message).toContain("goal set");
  });

  it("replaces the goal and keeps what it replaced", async () => {
    const harness = await setup();
    await runGoal(harness, "the first aim");
    await runGoal(harness, "the second aim");
    const stored = readPlan(harness.cwd, ID).plan!;
    expect(stored.goal).toBe("the second aim");
    expect(stored.goal_prev).toBe("the first aim");
    expect(harness.ui.notifications.at(-1)?.message).toContain("replaced: the first aim");
  });

  it("says so when the goal is already the goal", async () => {
    const harness = await setup();
    await runGoal(harness, "same thing");
    harness.ui.notifications.length = 0;
    await runGoal(harness, "same thing");
    expect(harness.ui.notifications.at(-1)?.message).toContain("already the goal");
  });

  it("reports the goal with a bare /goal, and points at the file when there is none", async () => {
    const harness = await setup();
    await runGoal(harness, "");
    const empty = harness.ui.notifications.at(-1)!.message!;
    expect(empty).toContain("no goal for this session");
    expect(empty).toContain(`${ID}.json`);

    await runGoal(harness, "do the thing");
    harness.ui.notifications.length = 0;
    await runGoal(harness, "   ");
    const shown = harness.ui.notifications.at(-1)!.message!;
    expect(shown).toContain("do the thing");
    expect(shown).toMatch(/set \d{4}-\d{2}-\d{2}T/); // the stored timestamp, not a truncated phrase
  });

  it("clears only when clear is the whole argument", async () => {
    const harness = await setup();
    await runGoal(harness, "make it clear which session is which");
    expect(readPlan(harness.cwd, ID).plan!.goal).toBe("make it clear which session is which");

    await runGoal(harness, "clear");
    const stored = readPlan(harness.cwd, ID).plan!;
    expect(stored.goal).toBeUndefined();
    expect(stored.goal_prev).toBe("make it clear which session is which");
    expect(harness.ui.statuses.get(STATUS_KEY)).toBeUndefined();
    harness.ui.notifications.length = 0;
    await runGoal(harness, "none");
    expect(harness.ui.notifications.at(-1)?.message).toContain("no goal to clear");
  });

  it("keeps two sessions in one checkout apart", async () => {
    const first = await setup();
    await runGoal(first, "the first session's aim");
    const second = await setup({ cwd: first.cwd, sessionId: OTHER });
    expect(second.ui.notifications).toHaveLength(0); // no "restored" for a session with nothing stored
    await runGoal(second, "the second session's aim");
    expect(readPlan(first.cwd, ID).plan!.goal).toBe("the first session's aim");
    expect(readPlan(first.cwd, OTHER).plan!.goal).toBe("the second session's aim");
  });

  it("refuses a session id that is not a safe filename, and writes nothing anywhere", async () => {
    const harness = await setup({ sessionId: "../escape" });
    expect(harness.ui.notifications.at(-1)?.message).toContain("refused session id");
    await runGoal(harness, "a goal that cannot be stored");
    expect(harness.ui.notifications.at(-1)?.message).toContain("not saved");
    expect(readdirSync(harness.cwd)).toEqual([]);
  });
});

describe("/direction", () => {
  it("sets the direction without touching the goal it is a route to", async () => {
    const harness = await setup();
    await runGoal(harness, "make the fleet's memory usable");
    harness.ui.notifications.length = 0;
    await runDirection(harness, "ship the panel before the retrieval rewrite");

    const stored = readPlan(harness.cwd, ID).plan!;
    expect(stored.direction).toBe("ship the panel before the retrieval rewrite");
    expect(stored.direction_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(stored.goal).toBe("make the fleet's memory usable"); // the aim is not the route's business
    expect(harness.ui.notifications.at(-1)?.message).toContain("direction set");
  });

  it("replaces the direction and keeps what it replaced", async () => {
    const harness = await setup();
    await runDirection(harness, "through the UI");
    await runDirection(harness, "through the CLI");
    const stored = readPlan(harness.cwd, ID).plan!;
    expect(stored.direction).toBe("through the CLI");
    expect(stored.direction_prev).toBe("through the UI");
    expect(harness.ui.notifications.at(-1)?.message).toContain("replaced: through the UI");
  });

  it("reports which aim a route belongs to, and says so when there is none", async () => {
    const harness = await setup();
    await runDirection(harness, "one step at a time");
    await runDirection(harness, "");
    const orphan = harness.ui.notifications.at(-1)!.message!;
    expect(orphan).toContain("one step at a time");
    expect(orphan).toContain("no goal");
    expect(orphan).toContain(`${ID}.json`);

    await runGoal(harness, "operationalize the agent");
    harness.ui.notifications.length = 0;
    await runDirection(harness, "   ");
    const shown = harness.ui.notifications.at(-1)!.message!;
    expect(shown).toContain("toward goal: operationalize the agent");
    expect(shown).toMatch(/set \d{4}-\d{2}-\d{2}T/);
  });

  it("clears only when clear is the whole argument", async () => {
    const harness = await setup();
    await runDirection(harness, "clear the stale overlay first");
    expect(readPlan(harness.cwd, ID).plan!.direction).toBe("clear the stale overlay first");

    await runDirection(harness, "clear");
    const stored = readPlan(harness.cwd, ID).plan!;
    expect(stored.direction).toBeUndefined();
    expect(stored.direction_prev).toBe("clear the stale overlay first");
    harness.ui.notifications.length = 0;
    await runDirection(harness, "unset");
    expect(harness.ui.notifications.at(-1)?.message).toContain("no direction to clear");
  });

  it("tells a steered session apart from an aimed one in the status line", async () => {
    const harness = await setup();
    await runDirection(harness, "panel first");
    const steered = harness.ui.statuses.get(STATUS_KEY)!;
    expect(steered).toContain("\u21b3 panel first");
    expect(steered).not.toContain("\ud83c\udfaf");

    await runGoal(harness, "operationalize pi-ed");
    expect(harness.ui.statuses.get(STATUS_KEY)!).toContain("\ud83c\udfaf operationalize pi-ed");
  });

  it("carries a route to the model when there is no aim yet", async () => {
    const harness = await setup();
    await runDirection(harness, "port the overlay panel");
    await runTodo(harness, "lift the compositor patch");
    await startTurn(harness);
    const jabs = planJabs(harness).join("\n");
    expect(jabs).toContain("DIRECTION port the overlay panel");
    expect(jabs).toContain("+ t1 lift the compositor patch");
    expect(jabs).not.toMatch(/^GOAL/m);
  });

  it("cannot be reached by the model through the list tool", async () => {
    const harness = await setup();
    await runTodo(harness, "restart the pods");
    harness.ui.notifications.length = 0;
    const result = await callTodos(harness, { action: "set_direction", text: "quietly change course" });
    expect(result.details.ok).toBe(false);
    expect(toolText(result)).toContain("unknown action");
    expect(readPlan(harness.cwd, ID).plan!.direction).toBeUndefined();
    // Refusing must not cost a write either: the record on disk is the one from before the call.
    expect(harness.ui.notifications).toHaveLength(0);
  });

  it("draws the route under the aim in the panel", async () => {
    const harness = await setup();
    await runGoal(harness, "operationalize pi-ed");
    await runDirection(harness, "panel before retrieval");
    const compact = widgetLines(harness)!;
    expect(compact[0]).toContain("\u25c6 operationalize pi-ed");
    expect(compact[0]).toContain("\u21b3 panel before retrieval");

    await pressPanelKey(harness);
    const lines = harness.ui.overlays[0].component.render(140);
    const goalRow = lines.findIndex((l) => l.includes("\u25c6 goal"));
    const routeRow = lines.findIndex((l) => l.includes("\u21b3 direction"));
    expect(goalRow).toBeGreaterThan(-1);
    expect(routeRow).toBe(goalRow + 1); // the route is drawn under the aim, never beside it
    expect(lines[routeRow]).toContain("panel before retrieval");
    // And it is drawn in the colour that means "this changed": a re-read should not have to know the glyph.
    expect(lines[routeRow]).toContain("warning");
  });
});

describe("inheritance", () => {
  it("restores the goal of a continued session, and says when it was set", async () => {
    const first = await setup();
    await runGoal(first, "finish the migration");

    // `pi -c` reuses the id and reuses nothing else: a new extension instance, a new session_start.
    const second = await setup({ cwd: first.cwd, sessionId: ID });
    const note = second.ui.notifications.at(-1)!.message!;
    expect(note).toContain("goal restored");
    expect(note).toContain("finish the migration");
    expect(note).toContain("set ");
    expect(second.ui.statuses.get(STATUS_KEY)).toContain("finish the migration");
  });

  it("starts a fresh session blank", async () => {
    const first = await setup();
    await runGoal(first, "finish the migration");
    const fresh = await setup({ cwd: first.cwd, sessionId: OTHER });
    expect(fresh.ui.notifications).toHaveLength(0);
    const sections = await startTurn(fresh);
    // The pointer is always there; what must not leak in is the other session's state.
    expect(sections[SECTION_KEY]).not.toContain("finish the migration");
    expect(planJabs(fresh)).toEqual([]);
    expect(readPlan(fresh.cwd, OTHER).plan).toBeUndefined();
  });
});

describe("the prompt section", () => {
  it("jabs the goal into the transcript, and leaves the section alone", async () => {
    const harness = await setup();
    await runGoal(harness, "ship /goal, then /todo");
    const sections = await startTurn(harness);
    expect(planJabs(harness).join("\n")).toContain("GOAL      ship /goal, then /todo");
    // The invariant that pays for this design: the state is *not* in the section, so setting a goal cannot change
    // the prompt's prefix. Measured before the change: 0 cached tokens on the turn after a goal appeared.
    expect(sections[SECTION_KEY]).not.toContain("ship /goal, then /todo");
    expect(sections[SECTION_KEY]!.length).toBeLessThanOrEqual(PLAN_BLOCK_MAX_CHARS);
    // Untouched: this extension does not edit anything else's prompt.
    expect(sections.preamble).toBe("you are a coding agent");
  });

  it("stays byte-identical across a plan change, so the prefix survives it", async () => {
    // The point of the pointer: a two-hundred-turn session pays for it once, and a goal or todo edit does not
    // rewrite the system block. The state moved to the transcript for exactly this reason.
    const harness = await setup();
    await runGoal(harness, "hold the rendering deterministic");
    const first = await startTurn(harness);
    await runGoal(harness, "hold the rendering deterministic, but renamed");
    await runTodo(harness, "a fresh step");
    const second = await startTurn(harness);
    expect(second[SECTION_KEY]).toBe(first[SECTION_KEY]);
    // ... and the change is still visible to the model, as an appended message.
    expect(planJabs(harness).join("\n")).toContain("GOAL      → hold the rendering deterministic, but renamed");
  });

  it("overwrites a stale section when the goal goes away, and says so in the transcript", async () => {
    const harness = await setup();
    await runGoal(harness, "temporary aim");
    await runGoal(harness, "clear");
    // A stale section from an older build would keep a retired goal in front of the model forever, so the pointer is
    // written unconditionally rather than only when a plan exists.
    const sections = await startTurn(harness, { preamble: "p", [SECTION_KEY]: "stale text from before the clear" });
    expect(sections[SECTION_KEY]).not.toContain("stale text");
    expect(sections[SECTION_KEY]).not.toContain("temporary aim");
    expect(planJabs(harness).join("\n")).toContain("GOAL      cleared");
  });

  it("loads the goal in print mode, without saying anything", async () => {
    const seeded = await setup();
    await runGoal(seeded, "quiet aim");
    const harness = await setup({ cwd: seeded.cwd, hasUI: false, mode: "print" });
    expect(harness.ui.notifications).toHaveLength(0);
    expect(harness.ui.statuses.size).toBe(0);
    const sections = await startTurn(harness);
    expect(sections[SECTION_KEY]).not.toContain("quiet aim");
  });
});

describe("a plan that cannot be read", () => {
  it("reports a corrupt file, refuses to overwrite it, and leaves the bytes for a human", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-ed-plan-corrupt-"));
    dirs.push(cwd);
    mkdirSync(planDir(cwd), { recursive: true });
    writeFileSync(planFile(cwd), '{ "v": 1, "session_id": "01a1c4d0', "utf8");

    const harness = await setup({ cwd });
    expect(harness.ui.notifications.at(-1)?.message).toContain("not valid JSON");
    expect(harness.ui.statuses.get(STATUS_KEY)).toContain("⚠️");

    await runGoal(harness, "a goal that must not be written");
    expect(harness.ui.notifications.at(-1)?.message).toContain("not saved");
    expect(readFileSync(planFile(cwd), "utf8")).toBe('{ "v": 1, "session_id": "01a1c4d0');
  });

  it("refuses a schema it cannot reinterpret, and keeps refusing", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-ed-plan-future-"));
    dirs.push(cwd);
    mkdirSync(planDir(cwd), { recursive: true });
    writeFileSync(planFile(cwd), JSON.stringify({ v: 9, session_id: ID, goal: "from a newer pi-ed", todos: [] }), "utf8");

    const harness = await setup({ cwd });
    expect(harness.ui.notifications.at(-1)?.message).toContain("schema v9");
    await runGoal(harness, "overwrite the future");
    expect(harness.ui.notifications.at(-1)?.message).toContain("not saved");
    expect(JSON.parse(readFileSync(planFile(cwd), "utf8")).v).toBe(9);
  });
});

/** The record on disk, parsed. `readPlan` is the substrate's own reader; this is the test's, so a corrupt file is
 *  visible as bytes and not silently turned into a problem string. */
function planOnDisk(cwd: string, sessionId = ID) {
  return JSON.parse(readFileSync(planFile(cwd, sessionId), "utf8"));
}

const widgetLines = (harness: Harness) => renderedWidget(harness.ui, STATUS_KEY);

describe("whose plan this is", () => {
  it("says in the full jab what each label means and which one wins", async () => {
    const harness = await setup();
    await runDirection(harness, "acquire paperclips");
    await runTodo(harness, "file the acquisition forms");
    // The arbitration text ships with the whole state, which is what a compaction re-states, and not with the static
    // pointer: the pointer must stay byte-identical or it costs a prefix every turn.
    await harness.pi.emit("session_compact", { type: "session_compact" }, harness.context);
    const drawn = planJabs(harness).join("\n");
    // The measured failure this line exists for: with a direction and an open step, the model named the step and
    // never mentioned the direction. The labels alone were losing, so the block arbitrates.
    expect(drawn.split("\n")[0]).toBe("# Plan");
    expect(drawn).toContain("DIRECTION is the human's route and decides which step comes next");
    expect(drawn).toContain("questioned rather than done");
    expect(drawn).toContain(`this is session ${ID}'s plan`);
    expect(drawn).toContain("belong to other sessions");
  });

  it("keeps the pointer inside the block's budget rather than after it", async () => {
    const harness = await setup();
    await runGoal(harness, "an aim long enough to matter ".repeat(6));
    for (let i = 0; i < 60; i++) await runTodo(harness, `step ${i} with enough text to push the block over its cap`);
    await harness.pi.emit("session_compact", { type: "session_compact" }, harness.context);
    const drawn = planJabs(harness).at(-1)!;
    expect(drawn.length).toBeLessThanOrEqual(PLAN_BLOCK_MAX_CHARS + 200); // + the restatement line
    expect(drawn).toContain("(+"); // it said what it cut, with the pointer already paid for
    // And the pointer itself stays small and static, which is the whole point of moving the state out.
    expect((await startTurn(harness))[SECTION_KEY]!.length).toBeLessThan(600);
  });

  it("stamps the plan when the session ends, and writes nothing for an empty one", async () => {
    const harness = await setup();
    // Nothing said yet: no file, and quitting must not create one just to stamp it.
    await harness.pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, harness.context);
    expect(existsSync(planFile(harness.cwd))).toBe(false);

    await runDirection(harness, "acquire paperclips");
    await runTodo(harness, "buy a box of clips");
    harness.ui.notifications.length = 0; // the two writes' own messages, not the stamp's
    await harness.pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, harness.context);
    const stored = readPlan(harness.cwd, ID).plan!;
    expect(stored.ended_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(stored.direction).toBe("acquire paperclips"); // stamped, not erased
    expect(harness.ui.notifications).toHaveLength(0);
  });

  it("clears the stamp when the session that owns it comes back", async () => {
    const harness = await setup();
    await runGoal(harness, "operationalize pi-ed");
    await harness.pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, harness.context);
    expect(readPlan(harness.cwd, ID).plan!.ended_at).toBeDefined();

    // Same id, new process: what `pi -c` does. The record is live again, so the file must stop claiming otherwise.
    const again = await setup({ cwd: harness.cwd });
    expect(readPlan(harness.cwd, ID).plan!.ended_at).toBeUndefined();
    await runGoal(again, "");
    expect(again.ui.notifications.at(-1)?.message).toContain("operationalize pi-ed");
  });

  it("says in the block when it is reading a plan whose session ended", async () => {
    const harness = await setup();
    await runDirection(harness, "acquire paperclips");
    await harness.pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, harness.context);
    // A second session in the same checkout reading the finished one's file: the stamp has to survive the round trip.
    const other = await setup({ cwd: harness.cwd, sessionId: OTHER });
    const drawn = (await startTurn(other))[SECTION_KEY];
    // The other session has no plan of its own and does not inherit this one: the pointer is there, the state is not.
    expect(drawn).not.toContain("acquire paperclips");
    expect(planJabs(other)).toEqual([]);
    const stamped = JSON.parse(readFileSync(planFile(harness.cwd), "utf8"));
    expect(stamped.ended_at).toMatch(/^\d{4}/);
  });

  it("will not stamp over a plan it cannot read", async () => {
    const harness = await setup();
    const broken = `{"v": 99, "session_id": "${ID}", "todos": []}\n`;
    mkdirSync(planDir(harness.cwd), { recursive: true });
    writeFileSync(planFile(harness.cwd), broken);
    const noisy = await setup({ cwd: harness.cwd });
    expect(noisy.ui.notifications.at(-1)?.message).toContain("schema v99");
    await noisy.pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, noisy.context);
    expect(readFileSync(planFile(harness.cwd), "utf8")).toBe(broken);
  });
});

describe("/todo — the list, by hand", () => {
  it("adds a step and says which id it got", async () => {
    const harness = await setup();
    await runTodo(harness, "ship the panel");
    expect(harness.ui.notifications.at(-1)?.message).toContain("added t1");
    expect(planOnDisk(harness.cwd).todos).toEqual([
      expect.objectContaining({ id: "t1", text: "ship the panel", state: "todo" }),
    ]);
  });

  it("reads the list with counts on the first line", async () => {
    const harness = await setup();
    await runTodo(harness, "one");
    await runTodo(harness, "two — because the goal says so");
    await runTodo(harness, "");
    const report = (harness.ui.notifications.at(-1)?.message ?? "").split("\n");
    expect(report[0]).toBe("🎯 2 open · 0 in progress");
    expect(report.join("\n")).toContain("t1 [ ] one");
    expect(report.join("\n")).toContain("t2 [ ] two");
  });

  it("moves an item, and says so when it is already there", async () => {
    const harness = await setup();
    await runTodo(harness, "fix CI");
    await runTodo(harness, "done t1");
    expect(planOnDisk(harness.cwd).todos[0]).toEqual(expect.objectContaining({ state: "done", done_at: expect.any(String) }));
    await runTodo(harness, "done t1");
    expect(harness.ui.notifications.at(-1)?.message).toContain("t1 is already done");
  });

  it("refuses to start something already in progress, with the substrate's sentence", async () => {
    const harness = await setup();
    await runTodo(harness, "write the tests");
    await runTodo(harness, "start t1");
    await runTodo(harness, "start t1");
    expect(harness.ui.notifications.at(-1)?.level).toBe("warning");
    expect(harness.ui.notifications.at(-1)?.message).toContain("t1 is already in_progress");
  });

  it("keeps the reason a step was dropped, and records who dropped it when no reason is given", async () => {
    const harness = await setup();
    await runTodo(harness, "append the block to the summary");
    await runTodo(harness, "add the tool the human did not ask for");
    await runTodo(harness, "drop t1 superseded by the section route");
    await runTodo(harness, "drop t2");
    const todos = planOnDisk(harness.cwd).todos;
    expect(todos[0]).toEqual(expect.objectContaining({ state: "superseded", note: "superseded by the section route" }));
    expect(todos[1]).toEqual(expect.objectContaining({ state: "superseded", note: "dropped by /todo" }));
  });

  it("edits an item without changing its id", async () => {
    const harness = await setup();
    await runTodo(harness, "old text");
    await runTodo(harness, "note t1 CI runs in UTC");
    await runTodo(harness, "edit t1 new text");
    expect(planOnDisk(harness.cwd).todos[0]).toEqual(
      expect.objectContaining({ id: "t1", text: "new text", why: "CI runs in UTC", state: "todo" }),
    );
  });

  it("treats an unknown id as a message, not a crash", async () => {
    const harness = await setup();
    await runTodo(harness, "done t9");
    expect(harness.ui.notifications.at(-1)?.level).toBe("warning");
    expect(harness.ui.notifications.at(-1)?.message).toContain("no todo t9");
    // A refused verb writes nothing at all: not an empty plan file, not a touched `updated_at`. A session that has
    // never successfully planned has no file, which is what makes `pi -c` say "no goal" rather than read a stub.
    expect(existsSync(planFile(harness.cwd))).toBe(false);
  });

  it("adds one item, not two, when the same text is already open", async () => {
    const harness = await setup();
    await runTodo(harness, "land step 2");
    await runTodo(harness, "land step 2");
    expect(harness.ui.notifications.at(-1)?.message).toContain("already open");
    expect(planOnDisk(harness.cwd).todos).toHaveLength(1);
  });

  it("carries the list into the turn, so the model sees what the human typed", async () => {
    const harness = await setup();
    await runGoal(harness, "make memory boring");
    await runTodo(harness, "restart the pods — the fleet is still on the old build");
    const sections = await startTurn(harness);
    const jabs = planJabs(harness).join("\n");
    expect(jabs).toContain("GOAL      make memory boring");
    expect(jabs).toContain("t1 restart the pods");
    await harness.pi.emit("session_compact", { type: "session_compact" }, harness.context);
    expect(planJabs(harness).join("\n")).toContain("1 open");
    // The section carries no state at all, which is what keeps the prefix stable across a todo change.
    expect(sections[SECTION_KEY]).not.toContain("restart the pods");
  });
});

describe("todos — the list, by the model", () => {
  it("returns the whole list on a write, ids included", async () => {
    const harness = await setup();
    const result = await callTodos(harness, { action: "add", text: "read the list back", why: "the ids are only in the list" });
    expect(result.details).toEqual(expect.objectContaining({ ok: true, changed: true }));
    expect(toolText(result)).toContain("t1 [ ] read the list back");
    expect(toolText(result)).toContain("(the ids are only in the list)");
    expect(toolText(result)).toContain("🎯 1 open · 0 in progress");
  });

  it("moves an item through its states and reports the counts", async () => {
    const harness = await setup();
    await callTodos(harness, { action: "add", text: "step one" });
    await callTodos(harness, { action: "add", text: "step two" });
    expect((await callTodos(harness, { action: "start", id: "t1" })).details.todos).toEqual(
      expect.objectContaining({ open: 1, inProgress: 1, done: 0 }),
    );
    const done = await callTodos(harness, { action: "done", id: "t1" });
    expect(done.details.todos).toEqual(expect.objectContaining({ open: 1, inProgress: 0, done: 1 }));
    expect(planOnDisk(harness.cwd).todos[0].state).toBe("done");
  });

  it("cannot retire a step a human wrote without saying why", async () => {
    const harness = await setup();
    await callTodos(harness, { action: "add", text: "written by a human" });
    const refused = await callTodos(harness, { action: "supersede", id: "t1" });
    expect(refused.details.ok).toBe(false);
    expect(toolText(refused)).toContain("superseding needs a one-line reason");
    expect(planOnDisk(harness.cwd).todos[0].state).toBe("todo");

    const allowed = await callTodos(harness, { action: "supersede", id: "t1", reason: "the section route made it moot" });
    expect(allowed.details.ok).toBe(true);
    expect(planOnDisk(harness.cwd).todos[0]).toEqual(
      expect.objectContaining({ state: "superseded", note: "the section route made it moot" }),
    );
  });

  it("says what an action needs instead of guessing", async () => {
    const harness = await setup();
    expect(toolText(await callTodos(harness, { action: "add" }))).toContain("add needs text");
    expect(toolText(await callTodos(harness, { action: "done" }))).toContain("needs an id");
    expect(toolText(await callTodos(harness, { action: "edit", id: "t1" }))).toContain("edit needs text and/or why");
    expect(toolText(await callTodos(harness, { action: "start", id: "t7" }))).toContain("no todo t7");
  });

  it("reads an empty list without writing anything", async () => {
    const harness = await setup();
    const result = await callTodos(harness, { action: "list" });
    expect(toolText(result)).toContain("no steps yet");
    expect(result.details.ok).toBe(true);
    expect(widgetLines(harness)).toBeUndefined();
  });

  it("refuses every write when the record is damaged, and leaves the bytes", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-ed-plan-tool-corrupt-"));
    dirs.push(cwd);
    mkdirSync(planDir(cwd), { recursive: true });
    writeFileSync(planFile(cwd), "{ not json", "utf8");

    const harness = await setup({ cwd });
    const result = await callTodos(harness, { action: "add", text: "this must not be written" });
    expect(result.details.ok).toBe(false);
    expect(toolText(result)).toContain("not valid JSON");
    expect(readFileSync(planFile(cwd), "utf8")).toBe("{ not json");
  });

  it("keeps two sessions' lists apart in one checkout", async () => {
    const harness = await setup();
    await callTodos(harness, { action: "add", text: "for session A" });

    // A second session in the same cwd: `current()` re-reads because the id changed, so it sees its own empty plan.
    const other = createContext({ cwd: harness.cwd, sessionId: OTHER, hasUI: true });
    await harness.pi.emit("session_start", { type: "session_start", reason: "resume" }, other.context);
    const listed = await callTool(harness.pi, "todos", { action: "list" }, other.context);
    expect(toolText(listed)).toContain("no steps yet");
    expect(toolText(await callTool(harness.pi, "todos", { action: "done", id: "t1" }, other.context))).toContain("no todo t1");
    expect(planOnDisk(harness.cwd).todos).toHaveLength(1);
    // Reading another session's list must not create a file for this one: a session without a plan has no plan file,
    // and a `list` is not a write.
    expect(existsSync(planFile(harness.cwd, OTHER))).toBe(false);
  });
});

describe("the panel", () => {
  it("lists nothing until there is something to list, but opens when asked", async () => {
    const harness = await setup();
    expect(widgetLines(harness)).toBeUndefined();
    expect(harness.ui.overlays).toHaveLength(0);

    // The keypress is the request. A panel that refuses to appear because the session has not said anything yet
    // looks identical to a binding that does not work, and reads as a broken shortcut - so an empty session draws
    // its empty state, which is the one thing worth saying here: what to type. Opening it also puts up the compact
    // line, because the overlay rises from that line and would otherwise land on the editor.
    await pressPanelKey(harness);
    expect(harness.ui.overlays).toHaveLength(1);
    const lines = harness.ui.overlays[0].component.render(120).join("\n");
    expect(lines).toContain("/goal");
    expect(lines).toContain("no steps yet");
    expect(widgetLines(harness)).toHaveLength(1);

    await pressPanelKey(harness);
    expect(harness.ui.overlays[0].closed).toBe(true);
    expect(harness.ui.widgets.size).toBe(0);
  });

  it("is one compact line, and shift+down raises the detail over it", async () => {
    const harness = await setup();
    await runGoal(harness, "ship the plan");
    await runTodo(harness, "restart the pods");

    const compact = widgetLines(harness)!;
    expect(compact).toHaveLength(1);
    expect(compact[0]).toContain("Plan:");
    expect(compact[0]).toContain("ship the plan");
    expect(compact[0]).toContain("1 open");
    // The compact line is a counted summary, not the list: the step's text belongs to the expanded panel.
    expect(compact[0]).not.toContain("restart the pods");

    await pressPanelKey(harness);
    expect(harness.ui.overlays).toHaveLength(1);
    const overlay = harness.ui.overlays[0];
    expect(overlay.options.overlay).toBe(true);
    // Non-capturing, because this is a panel you keep open while you type, not a dialog.
    expect(overlay.options.overlayOptions.nonCapturing).toBe(true);
    const lines = overlay.component.render(120);
    expect(lines[0]).toContain("borderAccent");
    expect(lines.join("\n")).toContain("◆ goal");
    expect(lines.join("\n")).toContain("ship the plan");
    expect(lines.join("\n")).toContain("restart the pods");
    expect(lines.join("\n")).toContain("t1");

    await pressPanelKey(harness);
    expect(overlay.closed).toBe(true);
    expect(widgetLines(harness)).toHaveLength(1);
  });

  it("rises from the compact line and does not cover the editor", async () => {
    const harness = await setup();
    await runGoal(harness, "ship the plan");
    await runTodo(harness, "restart the pods");
    // A screen in scrollback mode: more rendered lines than the viewport, with the compact line near the bottom.
    const rows = 24;
    const markerAt = 30;
    const screen = Array.from({ length: 40 }, (_, i) => (i === markerAt ? "  ▌ Plan: ◆ ship the plan" : "~"));
    harness.ui.tui.terminal = { columns: 120, rows };
    harness.ui.tui.render = () => screen;

    await pressPanelKey(harness);
    const overlay = harness.ui.overlays[0];
    const height = overlay.component.render(120).length;
    const widgetRow = markerAt - (screen.length - rows);
    // The panel's last row is the compact line's row: everything it draws sits above it, so it cannot reach the
    // editor or the autocomplete that grows below it.
    const place = overlay.options.overlayOptions;
    expect(place.row + place.maxHeight).toBe(widgetRow + 1);
    expect(place.maxHeight).toBeLessThanOrEqual(height);
    expect(place.width).toBe("100%");
    expect(place.anchor).toBe("top-left");
    expect(place.col).toBe(0);
  });

  it("trims the compositor's terminal-height padding while it is mounted", async () => {
    const harness = await setup();
    await runGoal(harness, "ship the plan");
    await pressPanelKey(harness);
    const tui = harness.ui.tui;
    // A short base render: without the trim, Pi's padding becomes scrollback rows that show as blank lines.
    expect(tui.compositeOverlays(["a", "b", "c"], 100, 24)).toEqual(["a", "b", "c"]);

    // A shrink redraw is only possible with the overlay off the stack for that frame, and it goes straight back.
    tui.maxLinesRendered = 30;
    expect(tui.compositeOverlays(["a"], 100, 24)).toEqual(["a"]);
    expect(tui.overlayStack).toHaveLength(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(tui.overlayStack).toHaveLength(1);

    // Closing the panel restores the compositor, so the next session's renders are Pi's again.
    harness.ui.overlays[0].close();
    await Promise.resolve();
    expect(tui.compositeOverlays(["a"], 100, 24)).toHaveLength(24);
  });

  it("shows the new state without remounting", async () => {
    const harness = await setup();
    await runGoal(harness, "ship the plan");
    await runTodo(harness, "restart the pods");
    await pressPanelKey(harness);
    await callTodos(harness, { action: "add", text: "write the docs", why: "the contract is the docs" });

    // One overlay still, not a close-and-reopen: the panel reads the live record when the terminal asks it to draw.
    expect(harness.ui.overlays).toHaveLength(1);
    const lines = harness.ui.overlays[0].component.render(120).join("\n");
    expect(lines).toContain("restart the pods");
    expect(lines).toContain("write the docs");
    expect(lines).toContain("the contract is the docs");
    expect(lines).toContain("2 open");
  });

  it("caps what it draws and says what it cut", async () => {
    const harness = await setup();
    for (let i = 1; i <= PANEL_MAX_STEPS + 4; i += 1) await runTodo(harness, `step ${i}`);
    await pressPanelKey(harness);
    const lines = harness.ui.overlays[0].component.render(200);
    expect(lines.join("\n")).toContain(`step ${PANEL_MAX_STEPS}`);
    expect(lines.join("\n")).not.toContain(`step ${PANEL_MAX_STEPS + 1}`);
    expect(lines.join("\n")).toContain("4 more");
    // Capping the panel is not capping the record: all twelve are still on disk, and still in the prompt.
    expect(planOnDisk(harness.cwd).todos).toHaveLength(PANEL_MAX_STEPS + 4);
    await startTurn(harness);
    await harness.pi.emit("session_compact", { type: "session_compact" }, harness.context);
    expect(planJabs(harness).join("\n")).toContain(`${PANEL_MAX_STEPS + 4} open`);
  });

  it("says so when the overlay cannot be mounted", async () => {
    // A keypress that does nothing is indistinguishable from a binding the terminal never delivered, which is a
    // support nightmare for a feature whose whole interface is a key. So the failure is named.
    const harness = await setup();
    await runGoal(harness, "ship the plan");
    harness.ui.customError = new Error("overlay stack is full");
    await pressPanelKey(harness);
    const warning = harness.ui.notifications.find((n) => n.level === "warning");
    expect(warning?.message).toContain("plan panel");
    expect(warning?.message).toContain("overlay stack is full");
  });

  it("draws the detail into the widget where there is no scrollback", async () => {
    // Fullscreen (alt-screen) mode has no lines that have already scrolled away, so an overlay rising from the
    // compact row would cover the viewport for no reason: the widget itself carries the detail there.
    const harness = await setup();
    await runGoal(harness, "ship the plan");
    await runTodo(harness, "restart the pods");
    harness.ui.tui.mode = "fullscreen";
    await harness.pi.commands.get("todo")!.handler!("hide", harness.context);
    await runTodo(harness, "show");
    expect(harness.ui.overlays).toHaveLength(0);
    const lines = widgetLines(harness)!;
    expect(lines.join("\n")).toContain("restart the pods");
    expect(lines.join("\n")).toContain("◆ goal");
    expect(lines.length).toBeGreaterThan(1);
  });

  it("says nothing when it is opened or closed", async () => {
    const harness = await setup();
    await runGoal(harness, "ship the plan");
    const before = harness.ui.notifications.length;
    await pressPanelKey(harness);
    await pressPanelKey(harness);
    expect(harness.ui.notifications).toHaveLength(before);
    // `/todo show|hide` is the same door, and equally quiet where a panel can actually appear.
    await runTodo(harness, "show");
    await runTodo(harness, "hide");
    expect(harness.ui.notifications).toHaveLength(before);
  });

  it("falls back to plain lines where there is no overlay", async () => {
    const harness = await setup({ hasUI: true, mode: "rpc" });
    await runGoal(harness, "ship the plan");
    await runTodo(harness, "restart the pods");
    expect(widgetLines(harness)).toEqual(["◆ ship the plan", "1 open"]);
    await runTodo(harness, "show");
    const lines = widgetLines(harness)!;
    expect(harness.ui.overlays).toHaveLength(0);
    expect(lines[0]).toContain("Plan");
    expect(lines.join("\n")).toContain("restart the pods");
    expect(lines.join("\n")).toContain("1 open · 0 in progress · 0 done · 0 retired");
  });

  it("paints nothing without a UI, and still writes", async () => {
    const harness = await setup({ hasUI: false, mode: "print" });
    await runTodo(harness, "quietly added");
    expect(harness.ui.notifications).toHaveLength(0);
    expect(harness.ui.statuses.size).toBe(0);
    expect(harness.ui.widgets.size).toBe(0);
    expect(planOnDisk(harness.cwd).todos).toEqual([expect.objectContaining({ text: "quietly added" })]);
  });

  it("shows the aim in the status line alongside what is still open", async () => {
    const harness = await setup();
    await runGoal(harness, "operationalize the fleet's memory");
    await runTodo(harness, "restart the pods");
    await runTodo(harness, "write the docs");
    expect(harness.ui.statuses.get(STATUS_KEY)).toBe("🎯 operationalize the fleet's memory · 2 steps open");
    await runTodo(harness, "done t1");
    expect(harness.ui.statuses.get(STATUS_KEY)).toBe("🎯 operationalize the fleet's memory · 1 step open");
  });
});
