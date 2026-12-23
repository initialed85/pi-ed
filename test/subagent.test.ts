import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import activate, {
  buildPiArgs,
  checkSubagents,
  loadRecords,
  markDone,
  touchChildActivity,
  type SubagentRecord,
} from "../extensions/subagent.ts";
import { callTool, createContext, createFakePi, renderedWidget, type FakePi } from "./harness.ts";

const SID = "sess-1";
const IDLE_ENV = "PI_SUBAGENT_IDLE_MS";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

let root: string;
let argsLog: string;
let previousEnv: NodeJS.ProcessEnv;

function fakePiScript(body: string): string {
  const path = join(root, "fake-pi");
  writeFileSync(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$@" > ${shellQuote(argsLog)}\n${body}\n`,
  );
  chmodSync(path, 0o755);
  process.env.PI_SUBAGENT_BIN = path;
  return path;
}

function recordPath(id: string): string {
  return join(root, ".pi", "subagents", SID, `${id}.json`);
}

function readRecord(id: string): SubagentRecord {
  return JSON.parse(readFileSync(recordPath(id), "utf8")) as SubagentRecord;
}

function readAllRecords(sessionId: string): SubagentRecord[] {
  return loadRecords(root, sessionId);
}

function setup(overrides: any = {}) {
  const pi = createFakePi();
  pi.setSessionName("ed");
  activate(pi as any);
  const record = createContext({
    cwd: root,
    sessionId: SID,
    sessionName: "ed",
    model: { provider: "rooter", id: "auto", maxTokens: 131000 },
    ...overrides,
  });
  return { pi, context: record.context, ui: record.ui, calls: record.calls };
}

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
}

function killIfAlive(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch { /* already gone */ }
  }
}

beforeEach(() => {
  previousEnv = { ...process.env };
  root = mkdtempSync(join(tmpdir(), "pi-subagent-"));
  argsLog = join(root, "args.log");
  fakePiScript("sleep 30");
  process.env.PI_SUBAGENT_NO_TMUX = "1";
  delete process.env.PI_SUBAGENT_RECORD;
  delete process.env.PI_SUBAGENT_DEPTH;
  delete process.env.PI_SUBAGENT_MAX_DEPTH;
});

afterEach(() => {
  try {
    const base = join(root, ".pi", "subagents");
    for (const dir of readdirSync(base)) {
      for (const file of readdirSync(join(base, dir))) {
        if (!/^sub-\d+\.json$/.test(file)) continue;
        const record = JSON.parse(readFileSync(join(base, dir, file), "utf8")) as SubagentRecord;
        killIfAlive(record.pid);
      }
    }
  } catch { /* best effort */ }
  rmSync(root, { recursive: true, force: true });
  process.env = previousEnv;
});

describe("subagent spawning", () => {
  it("uses the team room's unnamed-session fallback (last 8 hex of the session id) as the parent name", async () => {
    const pi = createFakePi();
    activate(pi as any);
    const record = createContext({
      cwd: root,
      sessionId: "01a28d17-690d-7417-8961-f34ff33d003b",
      model: { provider: "rooter", id: "auto" },
    });
    const result: any = await callTool(pi, "subagent", { action: "start", task: "unnamed parent" }, record.context);
    expect(result.details.name).toBe("pi-f33d003b-clean-subagent-1");
    const spawned = loadRecords(root, "01a28d17-690d-7417-8961-f34ff33d003b")[0];
    expect(spawned.parent_name).toBe("pi-f33d003b");
    expect(readFileSync(spawned.script, "utf8")).toContain('agent="pi-f33d003b"');
  });

  it("starts a clean subagent with the parent's model, thinking level and implicit name", async () => {
    const { pi, context } = setup();
    const result: any = await callTool(pi, "subagent", { action: "start", task: "Fix the widget", mode: "clean" }, context);

    expect(result.details).toMatchObject({ id: "sub-1", name: "ed-clean-subagent-1", mode: "clean", runner: "process" });
    expect(result.content[0].text).toContain("ed-clean-subagent-1");
    expect(result.content[0].text).toContain('team_room action="ask" agent="ed-clean-subagent-1"');

    const record = readRecord("sub-1");
    expect(record.name).toBe("ed-clean-subagent-1");
    expect(record.mode).toBe("clean");
    expect(record.model).toBe("rooter/auto");
    expect(record.thinking).toBe("high");
    expect(record.parent_name).toBe("ed");
    expect(record.status).toBe("starting");
    expect(record.pid).toBeTypeOf("number");

    const script = readFileSync(record.script, "utf8");
    expect(script).toContain("'--name' 'ed-clean-subagent-1'");
    expect(script).toContain("'--provider' 'rooter'");
    expect(script).toContain("'--model' 'auto'");
    expect(script).toContain("'--thinking' 'high'");
    expect(script).not.toContain("--fork");
    expect(script).toContain("DONE:");

    await waitFor(() => existsSync(argsLog) && readFileSync(argsLog, "utf8").includes("--name"));
    const args = readFileSync(argsLog, "utf8");
    expect(args).toContain("ed-clean-subagent-1");
    expect(args).toContain("You are a subagent of Pi session \"ed\"");
    expect(args).toContain("team_room action=ask agent=\"ed\"");
    expect(args).toContain("subagent tool with action=\"done\"");
  });

  it("forks the current session file in fork mode and refuses fork without one", async () => {
    const { pi, context } = setup({ sessionFile: "/tmp/parent-session.jsonl" });
    const result: any = await callTool(pi, "subagent", { action: "start", task: "Continue the refactor", mode: "fork" }, context);
    expect(result.details.name).toBe("ed-fork-subagent-1");
    const record = readRecord("sub-1");
    expect(record.mode).toBe("fork");
    const script = readFileSync(record.script, "utf8");
    expect(script).toContain("'--fork' '/tmp/parent-session.jsonl'");
    expect(script).toContain("'--name' 'ed-fork-subagent-1'");
    expect(script.indexOf("--fork")).toBeLessThan(script.indexOf("--name"));

    const noFile = setup({ sessionFile: undefined });
    const refused: any = await callTool(noFile.pi, "subagent", { action: "start", task: "x", mode: "fork" }, noFile.context);
    expect(refused.details.error).toBe("no-session-file");
  });

  it("numbers names per parent and keeps clean/fork naming predictable", async () => {
    const { pi, context } = setup({ sessionFile: "/tmp/parent.jsonl" });
    await callTool(pi, "subagent", { action: "start", task: "one" }, context);
    await callTool(pi, "subagent", { action: "start", task: "two", mode: "clean" }, context);
    await callTool(pi, "subagent", { action: "start", task: "three", mode: "fork" }, context);
    const records = loadRecords(root, SID);
    expect(records.map((r) => r.name)).toEqual([
      "ed-clean-subagent-1",
      "ed-clean-subagent-2",
      "ed-fork-subagent-3",
    ]);
    expect(records.map((r) => r.id)).toEqual(["sub-1", "sub-2", "sub-3"]);
  });

  it("lists, shows, cancels and kills the detached runner", async () => {
    const { pi, context } = setup();
    await callTool(pi, "subagent", { action: "start", task: "long task" }, context);
    const pid = readRecord("sub-1").pid!;

    const listed: any = await callTool(pi, "subagent", { action: "list" }, context);
    expect(listed.content[0].text).toContain("ed-clean-subagent-1");
    const shown: any = await callTool(pi, "subagent", { action: "show", subagent: "sub-1" }, context);
    expect(shown.content[0].text).toContain("task: long task");
    expect(shown.details.subagent.model).toBe("rooter/auto");

    const cancelled: any = await callTool(pi, "subagent", { action: "cancel", subagent: "1" }, context);
    expect(cancelled.details.status).toBe("cancelled");
    expect(readRecord("sub-1").status).toBe("cancelled");
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  });

  it("splits tmux columns, lays the window out even-horizontal, and forwards the parent environment", async () => {
    const envLog = join(root, "env.log");
    fakePiScript(`printf '%s\\n' "$TEST_SUBAGENT_SECRET" > ${shellQuote(envLog)}\nsleep 0.3`);
    process.env.TEST_SUBAGENT_SECRET = "s3cret";
    process.env.TMUX = "/tmp/tmux-test";
    process.env.TMUX_PANE = "%1";
    delete process.env.PI_SUBAGENT_NO_TMUX;

    const tmuxLog = join(root, "tmux.log");
    const fakeTmux = join(root, "fake-tmux");
    writeFileSync(
      fakeTmux,
      `#!/bin/sh
printf '%s\\n' "$*" >> ${shellQuote(tmuxLog)}
last=""
for arg in "$@"; do last="$arg"; done
case "$1" in
  -V) echo "tmux 3.8"; exit 0 ;;
  display-message)
    case "$last" in
      '#{window_id}') echo "@1" ;;
      '#{pane_id}') echo "%9" ;;
      *) echo "" ;;
    esac
    exit 0 ;;
  list-panes) echo "%1 0 120"; exit 0 ;;
  split-window) sh -c "$last" >/dev/null 2>&1 & echo "%9"; exit 0 ;;
  select-layout|kill-pane) exit 0 ;;
esac
exit 0
`,
    );
    chmodSync(fakeTmux, 0o755);
    process.env.PI_SUBAGENT_TMUX_BIN = fakeTmux;

    const { pi, context } = setup();
    const result: any = await callTool(pi, "subagent", { action: "start", task: "tmux task" }, context);
    expect(result.details).toMatchObject({ runner: "tmux", pane: "%9" });
    const record = readRecord("sub-1");
    expect(record.tmux_pane).toBe("%9");
    expect(record.tmux_window).toBe("@1");
    const calls = readFileSync(tmuxLog, "utf8");
    expect(calls).toContain("split-window -h -t %1");
    expect(calls).toContain("select-layout -t @1 even-horizontal");

    // The snapshot is sourced by the launcher and removed before Pi runs, and the child sees the parent env.
    await waitFor(() => existsSync(envLog) && readFileSync(envLog, "utf8").trim() === "s3cret");
    expect(existsSync(join(root, ".pi", "subagents", SID, "env-sub-1.sh"))).toBe(false);
    await waitFor(() => existsSync(argsLog));
    const args = readFileSync(argsLog, "utf8");
    expect(args).toContain("ed-clean-subagent-1");

    await callTool(pi, "subagent", { action: "cancel", subagent: "sub-1" }, context);
    expect(readRecord("sub-1").status).toBe("cancelled");
    expect(readFileSync(tmuxLog, "utf8")).toContain("kill-pane -t %9");
  });

  it("allows nested subagents up to depth 3, exposes the depth, and refuses one level deeper", async () => {
    const { pi, context } = setup();
    const rootStart: any = await callTool(pi, "subagent", { action: "start", task: "parent work" }, context);
    expect(rootStart.details).toMatchObject({ depth: 1, maxDepth: 3 });
    expect(readRecord("sub-1").depth).toBe(1);

    // Act as sub-1 (depth 1) in its own session and start a depth-2 child.
    process.env.PI_SUBAGENT_RECORD = recordPath("sub-1");
    process.env.PI_SUBAGENT_DEPTH = "1";
    const childContext = createContext({
      cwd: root,
      sessionId: "child-sess-1",
      sessionName: "ed-clean-subagent-1",
      model: { provider: "rooter", id: "auto", maxTokens: 131000 },
    }).context;
    const nested: any = await callTool(pi, "subagent", { action: "start", task: "nested work" }, childContext);
    expect(nested.details).toMatchObject({ id: "sub-1", depth: 2, maxDepth: 3 });
    expect(nested.content[0].text).toContain("depth 2/3");
    const childRecords = loadRecords(root, "child-sess-1");
    expect(childRecords).toHaveLength(1);
    expect(childRecords[0]).toMatchObject({ depth: 2, parent_session_id: "child-sess-1" });
    expect(readFileSync(childRecords[0].script, "utf8")).toContain("PI_SUBAGENT_DEPTH='2'");

    // The child can list/show its own nested subagent, with depth visible.
    const listed: any = await callTool(pi, "subagent", { action: "list" }, childContext);
    expect(listed.content[0].text).toContain("depth=2/3");
    expect(listed.details.subagents[0].depth).toBe(2);
    const shown: any = await callTool(pi, "subagent", { action: "show", subagent: "sub-1" }, childContext);
    expect(shown.content[0].text).toContain("depth 2/3");

    // Depth 2 starts depth 3, which is allowed; depth 3 cannot start a depth-4 child.
    process.env.PI_SUBAGENT_RECORD = join(root, ".pi", "subagents", "child-sess-1", "sub-1.json");
    process.env.PI_SUBAGENT_DEPTH = "2";
    const grandContext = createContext({
      cwd: root,
      sessionId: "grand-sess-1",
      sessionName: "ed-clean-subagent-1-clean-subagent-1",
      model: { provider: "rooter", id: "auto", maxTokens: 131000 },
    }).context;
    const deepest: any = await callTool(pi, "subagent", { action: "start", task: "deepest work" }, grandContext);
    expect(deepest.details).toMatchObject({ id: "sub-1", depth: 3, maxDepth: 3 });
    expect(loadRecords(root, "grand-sess-1")[0].depth).toBe(3);

    process.env.PI_SUBAGENT_RECORD = join(root, ".pi", "subagents", "grand-sess-1", "sub-1.json");
    process.env.PI_SUBAGENT_DEPTH = "3";
    const refused: any = await callTool(pi, "subagent", { action: "start", task: "too deep" }, grandContext);
    expect(refused.details).toEqual({ error: "depth-limit", depth: 3, maxDepth: 3 });
    expect(refused.content[0].text).toContain("depth 3/3");
    expect(loadRecords(root, "grand-sess-1")).toHaveLength(1);

    // Link the fake sessions' child ids as the real child extensions would on session_start.
    const rootChild = readRecord("sub-1");
    rootChild.child_session_id = "child-sess-1";
    writeFileSync(recordPath("sub-1"), JSON.stringify(rootChild));
    const nestedChild = loadRecords(root, "child-sess-1")[0];
    nestedChild.child_session_id = "grand-sess-1";
    writeFileSync(join(root, ".pi", "subagents", "child-sess-1", "sub-1.json"), JSON.stringify(nestedChild));
    const grandChild = loadRecords(root, "grand-sess-1")[0];
    grandChild.child_session_id = "great-sess-1";
    writeFileSync(join(root, ".pi", "subagents", "grand-sess-1", "sub-1.json"), JSON.stringify(grandChild));

    // A child still self-reports with action=done and no subagent field, even when it has children; that
    // shuts the child down and cancels its active descendants.
    process.env.PI_SUBAGENT_RECORD = recordPath("sub-1");
    process.env.PI_SUBAGENT_DEPTH = "1";
    const selfDone: any = await callTool(pi, "subagent", { action: "done", summary: "finished nested work" }, childContext);
    expect(selfDone.details).toMatchObject({ id: "sub-1", status: "done" });
    expect(readRecord("sub-1").status).toBe("done");
    expect(readAllRecords("child-sess-1")[0]).toMatchObject({ status: "cancelled", failure: "parent subagent finished" });
    expect(readAllRecords("grand-sess-1")[0]).toMatchObject({ status: "cancelled", failure: "parent subagent finished" });
    for (const session of ["child-sess-1", "grand-sess-1"]) {
      const pid = readAllRecords(session)[0].pid;
      if (pid) {
        await waitFor(() => {
          try {
            process.kill(pid, 0);
            return false;
          } catch {
            return true;
          }
        });
      }
    }
  });
});

describe("subagent completion and watchdog", () => {
  it("records a child's done summary, shuts the child down, and stamps activity on child events", async () => {
    const { pi, context, calls } = setup();
    await callTool(pi, "subagent", { action: "start", task: "report" }, context);
    const path = recordPath("sub-1");
    touchChildActivity(path, "turn started");
    expect(readRecord("sub-1")).toMatchObject({ status: "running", last_activity: "turn started" });

    process.env.PI_SUBAGENT_RECORD = path;
    const done: any = await callTool(pi, "subagent", { action: "done", summary: "fixed it" }, context);
    expect(done.details).toMatchObject({ id: "sub-1", status: "done" });
    expect(done.content[0].text).toContain("shutting down");
    const record = readRecord("sub-1");
    expect(record.status).toBe("done");
    expect(record.result).toBe("fixed it");
    expect(record.done_at).toBeTruthy();
    await waitFor(() => calls.some((c: any) => c.name === "shutdown"));

    // A done record already reported through team_room must never produce an idle wake. The watchdog may
    // close its stale runner, but sending a wake message would be a bug.
    record.last_activity_at = new Date(Date.now() - 20 * 60_000).toISOString();
    writeFileSync(path, JSON.stringify(record));
    pi.sentMessages.length = 0;
    const actions = checkSubagents(pi as any, root, SID);
    expect(actions.filter((a) => a.startsWith("idle:") || a.startsWith("exit:") || a.startsWith("gone:"))).toEqual([]);
    expect(pi.sentMessages).toHaveLength(0);
    expect(readRecord("sub-1").closed_at).toBeTruthy();
  });

  it("closes the runner when the parent marks a subagent done, and the watchdog cleans up stale done runners", async () => {
    const { pi, context } = setup();
    await callTool(pi, "subagent", { action: "start", task: "long job" }, context);
    const pid = readRecord("sub-1").pid!;
    const done: any = await callTool(pi, "subagent", { action: "done", subagent: "sub-1", summary: "enough" }, context);
    expect(done.details).toMatchObject({ id: "sub-1", status: "done", closed: true });
    expect(readRecord("sub-1").closed_at).toBeTruthy();
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });

    // An old record that is already done but still has a live runner (as the root session accumulated).
    await callTool(pi, "subagent", { action: "start", task: "old job" }, context);
    const secondPid = readRecord("sub-2").pid!;
    const stale = readRecord("sub-2");
    stale.status = "done";
    stale.done_at = new Date().toISOString();
    delete stale.closed_at;
    writeFileSync(recordPath("sub-2"), JSON.stringify(stale));
    const actions = checkSubagents(pi as any, root, SID);
    expect(actions).toContain("closed:sub-2");
    expect(readRecord("sub-2").closed_at).toBeTruthy();
    await waitFor(() => {
      try {
        process.kill(secondPid, 0);
        return false;
      } catch {
        return true;
      }
    });
  });

  it("wakes the parent once per idle streak after >10m without done, and again after fresh activity", async () => {
    const { pi, context } = setup();
    await callTool(pi, "subagent", { action: "start", task: "stuck" }, context);
    const path = recordPath("sub-1");
    touchChildActivity(path, "turn started");

    const old = new Date(Date.now() - 11 * 60_000).toISOString();
    const record = readRecord("sub-1");
    record.last_activity_at = old;
    writeFileSync(path, JSON.stringify(record));

    const actions = checkSubagents(pi as any, root, SID);
    expect(actions).toEqual(["idle:sub-1"]);
    expect(pi.sentMessages).toHaveLength(1);
    const wake = pi.sentMessages[0];
    expect(wake.message.customType).toBe("pi-subagent-wake");
    expect(wake.message.content).toContain("subagent idle");
    expect(wake.message.content).toContain("ed-clean-subagent-1");
    expect(wake.message.content).toContain("without reporting done");
    expect(wake.options).toMatchObject({ deliverAs: "followUp", triggerTurn: true });

    // Same activity stamp: no second wake.
    expect(checkSubagents(pi as any, root, SID)).toEqual([]);
    expect(pi.sentMessages).toHaveLength(1);

    // New activity moves last_activity_at, so a later idle streak legitimately wakes again.
    touchChildActivity(path, "tool bash");
    const current = readRecord("sub-1");
    current.last_activity_at = new Date(Date.now() - 10.5 * 60_000).toISOString();
    writeFileSync(path, JSON.stringify(current));
    expect(checkSubagents(pi as any, root, SID)).toEqual(["idle:sub-1"]);
    expect(pi.sentMessages).toHaveLength(2);
  });

  it("marks an unreported exit/tmux-gone subagent failed and wakes once", async () => {
    const { pi, context } = setup();
    await callTool(pi, "subagent", { action: "start", task: "will die" }, context);
    const path = recordPath("sub-1");
    writeFileSync(join(root, ".pi", "subagents", SID, "exit-sub-1.txt"), "3\n");

    expect(checkSubagents(pi as any, root, SID)).toEqual(["exit:sub-1"]);
    const record = readRecord("sub-1");
    expect(record.status).toBe("failed");
    expect(record.exit_code).toBe(3);
    expect(record.failure).toBe("exited with status 3");
    expect(pi.sentMessages).toHaveLength(1);
    expect(pi.sentMessages[0].message.content).toContain("subagent exited");
    expect(pi.sentMessages[0].message.content).toContain("exited with status 3");

    // The next watchdog pass closes the runner left behind by the failed record, without another wake.
    expect(checkSubagents(pi as any, root, SID)).toEqual(["closed:sub-1"]);
    expect(pi.sentMessages).toHaveLength(1);
    expect(readRecord("sub-1").closed_at).toBeTruthy();
  });

  it("markDone is idempotent and buildPiArgs orders fork/name/model/thinking before the prompt", () => {
    const args = buildPiArgs({
      mode: "fork",
      sessionFile: "/tmp/parent.jsonl",
      name: "ed-fork-subagent-1",
      model: { provider: "rooter", id: "auto" },
      thinking: "high",
      prompt: "do it",
    });
    expect(args.slice(-2)).toEqual(["--", "do it"]);
    expect(args).toContain("--fork");
    expect(args.indexOf("--thinking")).toBeLessThan(args.indexOf("--"));

    process.env[IDLE_ENV] = "1000";
    const fake: SubagentRecord = {
      id: "sub-1",
      index: 1,
      name: "n",
      mode: "clean",
      task: "t",
      status: "running",
      parent_name: "ed",
      parent_session_id: SID,
      cwd: root,
      runner: "process",
      script: "",
      exit_file: "",
      created_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      last_activity_at: new Date().toISOString(),
    };
    const path = recordPath("sub-1");
    mkdirSync(join(root, ".pi", "subagents", SID), { recursive: true });
    writeFileSync(path, JSON.stringify(fake));
    markDone(path, "first");
    const afterFirst = readRecord("sub-1");
    markDone(path, "second");
    const afterSecond = readRecord("sub-1");
    expect(afterSecond.status).toBe("done");
    expect(afterSecond.result).toBe("first");
    expect(afterSecond.done_at).toBe(afterFirst.done_at);
  });
});

describe("subagent panel", () => {
  it("hides when empty, shows a compact line, and shift+right opens the same box as the other drawers", async () => {
    process.env.PI_SUBAGENT_WATCH_MS = "250";
    const { pi, context } = setup();
    await pi.emit("session_start", { type: "session_start" }, context);
    expect(renderedWidget(context.ui, "subagents")).toBeUndefined();

    await callTool(pi, "subagent", { action: "start", task: "drawer task" }, context);
    const compact = renderedWidget(context.ui, "subagents")!.join("\n");
    expect(compact).toContain("Subagents:");
    expect(compact).toContain("1 running");
    // The compact line uses the same rail/mark style as the plan and team-room drawers.
    expect(compact).toContain("▌");
    expect(compact).toContain("(shift+right)");

    const shortcut = pi.shortcuts.get("shift+right")!;
    await shortcut.handler(context);
    expect(context.ui.overlays).toHaveLength(1);
    const overlay = context.ui.overlays[0];
    const text = overlay.component!.render(160).join("\n");
    expect(text).toContain("Subagents");
    expect(text).toContain("ed-clean-subagent-1");
    expect(text).toContain("clean");
    expect(text).toContain("drawer task");
    expect(text).toContain("team_room");

    await shortcut.handler(context);
    expect(context.ui.overlays[0].closed).toBe(true);

    const cmd: any = await pi.commands.get("subagents")!.handler!("", context);
    void cmd;
    expect(context.ui.notifications.at(-1)!.message).toContain("ed-clean-subagent-1");

    await pi.emit("session_shutdown", { type: "session_shutdown" }, context);
  });

  it("renders plain lines in non-tui modes", async () => {
    const { pi, context } = setup({ mode: "rpc", hasUI: true });
    await callTool(pi, "subagent", { action: "start", task: "rpc task" }, context);
    await pi.shortcuts.get("shift+right")!.handler(context);
    const lines = renderedWidget(context.ui, "subagents")!;
    expect(lines.join("\n")).toContain("ed-clean-subagent-1");
    expect(lines.join("\n")).toContain("rpc task");
    await pi.shortcuts.get("shift+right")!.handler(context);
  });
});

describe("subagent panel empty state", () => {
  it("opens the empty drawer on shift+right even with no subagent ever started", async () => {
    process.env.PI_SUBAGENT_WATCH_MS = "250";
    const { pi, context } = setup();
    await pi.emit("session_start", { type: "session_start" }, context);
    expect(renderedWidget(context.ui, "subagents")).toBeUndefined();
    const shortcut = pi.shortcuts.get("shift+right")!;
    await shortcut.handler(context);
    expect(context.ui.overlays).toHaveLength(1);
    const text = context.ui.overlays[0].component!.render(160).join("\n");
    expect(text).toContain("Subagents");
    expect(text).toContain("no subagents");
    expect(renderedWidget(context.ui, "subagents")!.join("\n")).toContain("Subagents:");
    await shortcut.handler(context);
    await pi.emit("session_shutdown", { type: "session_shutdown" }, context);
  });
});
