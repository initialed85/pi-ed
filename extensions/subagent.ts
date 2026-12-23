/**
 * Subagents - independent Pi sessions spawned from this one, with clean or forked context.
 *
 * A subagent is a real `pi` subprocess, not a prompt trick:
 *
 *   - `clean` starts a fresh session in the same directory with the same model and thinking level.
 *   - `fork` starts from this session's current session file (`pi --fork <file>`), so the child has the
 *     parent's history up to here plus the task brief.
 *   - both get an implicit name `<parent>-<mode>-subagent-<n>` (passed as `--name`), which is also the
 *     name the team room knows them by. Parent and child talk over the existing `team_room` tool; the
 *     child is told the parent's session name and how to report `DONE:`.
 *
 * Where it runs:
 *
 *   - inside tmux (`$TMUX` set and tmux usable): each subagent is a pane split off the rightmost pane of
 *     the parent's window, then the window is laid out `even-horizontal`, so N subagents sit as narrow,
 *     full-height columns next to the session you are watching.
 *   - otherwise: a detached background process with stdout/stderr in a log file. The drawer is the same.
 *
 * State lives under `.pi/subagents/<parent-session-id>/` (one JSON record per subagent plus its launcher
 * script, exit code file and, for the detached fallback, log). The wrapper writes the exit code on exit
 * so a crash or a closed pane is distinguishable from a subagent still thinking.
 *
 * Nesting:
 *
 *   - root is depth 0; children inherit PI_SUBAGENT_DEPTH = parent + 1 and may spawn their own children until
 *     PI_SUBAGENT_MAX_DEPTH (default 3), where a further start is refused with `depth-limit`.
 *   - every child session runs the watchdog/panel for its own children; depth is stored on records and shown
 *     in list/show/panel, so the chain is visible from the root's records down.
 *
 * Completion and liveness:
 *
 *   - the child reports done by calling `subagent action="done"` (bookkeeping) and, per its brief,
 *     messaging the parent through `team_room` (which wakes the parent through the team room).
 *   - a parent-side watchdog ticks while the session lives. Activity is stamped by the child extension
 *     on its own lifecycle events (turn/tool/agent-settled), never by the team room heartbeat, so "idle"
 *     means no work rather than no network traffic. After `PI_SUBAGENT_IDLE_MS` (default 10m) with no
 *     activity and no done, or immediately if the process/pane dies without reporting done, the parent
 *     is woken with a custom message (`pi-subagent-wake`) to check on it. One idle wake per activity
 *     streak, persisted on the record so a restarted parent does not repeat it.
 *
 * The panel is `shift+right`; its style and compositor workarounds are lifted from `extensions/plan.ts`
 * (itself lifted from `initialed85/pi-team-room`) so the three drawers look and behave the same.
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { Type } from "typebox";
import { Box, Text, type TUI } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ROOT = ".pi/subagents";
const WIDGET_KEY = "subagents";
const PANEL_SHORTCUT = "shift+right";
const PANEL_MARK = "Subagents:";
const MAX_TASK = 16000;
const MAX_RESULT = 8000;
const DEFAULT_IDLE_MS = 10 * 60_000;
const DEFAULT_WATCH_MS = 15_000;
const DEFAULT_MAX_DEPTH = 3;
const PANEL_MAX_ROWS = 14;

type SubagentMode = "clean" | "fork";
type SubagentStatus = "starting" | "running" | "done" | "failed" | "cancelled";
type Runner = "tmux" | "process";

export type SubagentRecord = {
  id: string;
  index: number;
  name: string;
  mode: SubagentMode;
  task: string;
  status: SubagentStatus;
  parent_name: string;
  parent_session_id: string;
  depth?: number;
  cwd: string;
  model?: string;
  thinking?: string;
  runner: Runner;
  tmux_pane?: string;
  tmux_window?: string;
  pid?: number;
  script: string;
  exit_file: string;
  log_file?: string;
  created_at: string;
  started_at: string;
  last_activity_at: string;
  last_activity?: string;
  done_at?: string;
  result?: string;
  cancelled_at?: string;
  exit_code?: number | null;
  failure?: string;
  idle_woke_for?: string;
  exit_woke_at?: string;
  closed_at?: string;
  subtree_closed_at?: string;
  child_session_id?: string;
  child_session_file?: string;
};

const now = () => new Date().toISOString();
const idleMs = () => positiveEnv("PI_SUBAGENT_IDLE_MS", DEFAULT_IDLE_MS);
const watchMs = () => Math.max(250, positiveEnv("PI_SUBAGENT_WATCH_MS", DEFAULT_WATCH_MS));
const maxDepth = () => Math.max(1, Math.floor(positiveEnv("PI_SUBAGENT_MAX_DEPTH", DEFAULT_MAX_DEPTH)));
/** Root session is depth 0; old child records without depth are treated as depth 1. */
export function currentDepth(): number {
  const raw = process.env.PI_SUBAGENT_DEPTH;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return process.env.PI_SUBAGENT_RECORD?.trim() ? 1 : 0;
}
export function recordDepth(record: Pick<SubagentRecord, "depth">): number {
  return typeof record.depth === "number" && Number.isFinite(record.depth) ? record.depth : 1;
}
function positiveEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function dirOf(cwd: string, sessionId: string): string {
  return join(cwd, ROOT, sessionId);
}
function recordPath(cwd: string, sessionId: string, id: string): string {
  return join(dirOf(cwd, sessionId), `${id}.json`);
}
function sid(ctx: any): string {
  return String(ctx.sessionManager.getSessionId());
}

export function loadRecords(cwd: string, sessionId: string): SubagentRecord[] {
  try {
    return readdirSync(dirOf(cwd, sessionId))
      .filter((name) => /^sub-\d+\.json$/.test(name))
      .map((name) => JSON.parse(readFileSync(join(dirOf(cwd, sessionId), name), "utf8")) as SubagentRecord)
      .sort((a, b) => a.index - b.index);
  } catch {
    return [];
  }
}

function saveRecord(path: string, record: SubagentRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, path);
}

/** Read-modify-write without holding state in memory, so parent and child can both stamp the same record. */
export function updateRecord(path: string, mutate: (record: SubagentRecord) => void): SubagentRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as SubagentRecord;
    mutate(record);
    saveRecord(path, record);
    return record;
  } catch {
    return undefined;
  }
}

function truncate(text: string, width: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length <= width ? singleLine : `${singleLine.slice(0, Math.max(0, width - 1))}…`;
}

/** Matches pi-team-room's `idHexTail`: unnamed sessions are known by the *last* 8 hex digits of the UUID. */
function idHexTail(id: string): string {
  const hex = id.replace(/[^0-9a-fA-F]/g, "");
  return (hex.length >= 8 ? hex.slice(-8) : id).toLowerCase();
}

function parentLabel(api: ExtensionAPI, ctx: any): string {
  const named =
    (typeof (api as any).getSessionName === "function" ? (api as any).getSessionName() : undefined) ??
    ctx.sessionManager.getSessionName?.();
  const label = typeof named === "string" && named.trim() ? named.trim() : `pi-${idHexTail(sid(ctx))}`;
  return label.slice(0, 80);
}

function childEnv(): string | undefined {
  const path = process.env.PI_SUBAGENT_RECORD;
  return path && path.trim() ? path.trim() : undefined;
}

function isChildSession(): boolean {
  return Boolean(childEnv());
}

/** The child side of the bookkeeping: only the fields that describe liveness/completion are touched. */
export function touchChildActivity(path: string, activity: string): void {
  updateRecord(path, (record) => {
    if (record.status === "done" || record.status === "cancelled" || record.status === "failed") return;
    if (record.status === "starting") record.status = "running";
    record.last_activity_at = now();
    record.last_activity = activity;
  });
}

export function markDone(path: string, summary: string): SubagentRecord | undefined {
  return updateRecord(path, (record) => {
    if (record.status === "done") {
      if (summary && !record.result) record.result = summary.slice(0, MAX_RESULT);
      return;
    }
    record.status = "done";
    record.done_at = now();
    record.result = summary.slice(0, MAX_RESULT);
    record.last_activity_at = record.done_at;
    record.last_activity = "reported done";
  });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function piBinary(): string {
  const configured = process.env.PI_SUBAGENT_BIN || process.env.PI_BIN;
  if (configured) return configured;
  // A tmux pane resolves `pi` against the tmux server's PATH until the launcher sources the parent environment;
  // pin the absolute path now so the child is the same install the parent is running.
  for (const entry of (process.env.PATH ?? "").split(":")) {
    if (!entry) continue;
    const candidate = join(entry, "pi");
    try {
      const stat = statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch { /* keep looking */ }
  }
  return "pi";
}

function modelSpec(ctx: any): { provider?: string; id?: string } {
  const model = ctx?.model;
  if (!model || typeof model !== "object") return {};
  return {
    provider: typeof model.provider === "string" ? model.provider : undefined,
    id: typeof model.id === "string" ? model.id : undefined,
  };
}

function thinkingSpec(api: ExtensionAPI, ctx: any): string | undefined {
  const level =
    (typeof (api as any).getThinkingLevel === "function" ? (api as any).getThinkingLevel() : undefined) ??
    ctx?.thinkingLevel;
  return typeof level === "string" && level.trim() ? level.trim() : undefined;
}

export function buildPrompt(options: {
  parentName: string;
  parentSessionId: string;
  name: string;
  mode: SubagentMode;
  task: string;
  depth?: number;
  maxDepth?: number;
}): string {
  const { parentName, parentSessionId, name, mode, task } = options;
  const depth = options.depth ?? 1;
  const limit = options.maxDepth ?? maxDepth();
  const spawnLine =
    depth >= limit
      ? `You are at the subagent depth limit (${depth}/${limit}); do not start further subagents.`
      : `You are at subagent depth ${depth}/${limit}; if the task genuinely splits you may start your own subagents with the subagent tool (max depth ${limit}), but finish or cancel them before you report done.`;
  return [
    `You are a subagent of Pi session "${parentName}" (session id ${parentSessionId}) at depth ${depth}/${limit}.`,
    `Your team-room name is "${name}". Mode: ${mode}${mode === "fork" ? " (this session was forked from the parent's history; the task below is new work for you)" : " (fresh context)"}.`,
    `You have the parent's working directory, model, thinking level, tools and AGENTS.md.`,
    `You may contact the parent at any time with the team_room tool: action=ask, agent="${parentName}". The parent can contact you by your name "${name}".`,
    `When you finish, send the parent a concise result with team_room action=ask agent="${parentName}" text="DONE: <summary>", then call the subagent tool with action="done" and summary="<summary>" (no subagent field — that reports your own completion) so the parent's watchdog records that you are finished; that call also shuts this subagent down and removes its tmux pane, so do not linger. If blocked, send "BLOCKED: <why>" and call subagent action="done" with the same summary.`,
    spawnLine,
    ``,
    `Task:`,
    task,
  ].join("\n");
}

export function buildPiArgs(options: {
  mode: SubagentMode;
  sessionFile?: string;
  name: string;
  model: { provider?: string; id?: string };
  thinking?: string;
  prompt: string;
}): string[] {
  const args: string[] = [];
  if (options.mode === "fork") {
    if (!options.sessionFile) throw new Error("cannot fork: this session has no session file");
    args.push("--fork", options.sessionFile);
  }
  args.push("--name", options.name);
  if (options.model.provider) args.push("--provider", options.model.provider);
  if (options.model.id) args.push("--model", options.model.id);
  if (options.thinking) args.push("--thinking", options.thinking);
  args.push("--", options.prompt);
  return args;
}

/** A script rather than an inline tmux command: quoting stays in one place, env is explicit, exit is recorded. */
export function writeLauncher(options: {
  scriptPath: string;
  cwd: string;
  env: Record<string, string>;
  envFile?: string;
  argv: string[];
  exitFile: string;
}): void {
  const lines = [
    "#!/bin/sh",
    `cd ${shellQuote(options.cwd)} || exit 1`,
    ...(options.envFile ? [`[ -f ${shellQuote(options.envFile)} ] && . ${shellQuote(options.envFile)}`, `rm -f ${shellQuote(options.envFile)}`] : []),
    ...Object.entries(options.env).map(([key, value]) => `export ${key}=${shellQuote(value)}`),
    `${shellQuote(piBinary())} ${options.argv.map(shellQuote).join(" ")}`,
    "__pi_subagent_code=$?",
    `printf '%s\\n' "$__pi_subagent_code" > ${shellQuote(options.exitFile)}`,
    "exit \"$__pi_subagent_code\"",
  ];
  writeFileSync(options.scriptPath, `${lines.join("\n")}\n`);
  chmodSync(options.scriptPath, 0o755);
}

/**
 * A tmux pane inherits the tmux server's environment, not this process's, so the parent's environment is
 * snapshotted for the launcher to source and delete. Mode 0600 because it can hold provider keys; not passed on
 * the tmux command line because that would put them in `ps`. The detached fallback inherits the environment.
 */
function writeEnvSnapshot(path: string, env: NodeJS.ProcessEnv): void {
  const skip = new Set(["TMUX", "TMUX_PANE", "PWD", "OLDPWD", "SHLVL", "_"]);
  const lines = ["#!/bin/sh"];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || skip.has(key)) continue;
    lines.push(`export ${key}=${shellQuote(value)}`);
  }
  writeFileSync(path, `${lines.join("\n")}\n`);
  chmodSync(path, 0o600);
}

function tmux(args: string[], timeout = 2000): { ok: boolean; timedOut: boolean; stdout: string; stderr: string } {
  try {
    const result = spawnSync(process.env.PI_SUBAGENT_TMUX_BIN || "tmux", args, {
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      ok: result.status === 0,
      timedOut: Boolean((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"),
      stdout: String(result.stdout ?? "").trim(),
      stderr: String(result.stderr ?? "").trim(),
    };
  } catch (error) {
    return { ok: false, timedOut: false, stdout: "", stderr: String(error) };
  }
}

function tmuxAvailable(): boolean {
  if (process.env.PI_SUBAGENT_NO_TMUX === "1") return false;
  return tmux(["-V"]).ok;
}

function rightmostPane(windowId: string): string | undefined {
  const listed = tmux(["list-panes", "-t", windowId, "-F", "#{pane_id} #{pane_left} #{pane_width}"]);
  if (!listed.ok) return undefined;
  let best: { id: string; left: number } | undefined;
  for (const line of listed.stdout.split("\n")) {
    const [id, left] = line.trim().split(/\s+/);
    if (!id || !/^%\d+$/.test(id)) continue;
    const leftValue = Number(left);
    if (!Number.isFinite(leftValue)) continue;
    if (!best || leftValue > best.left) best = { id, left: leftValue };
  }
  return best?.id;
}

/** Spawn in a tmux column when the parent is inside tmux; otherwise a detached process with a log. */
function launch(options: {
  cwd: string;
  runner: Runner;
  scriptPath: string;
  logPath: string;
  env: Record<string, string>;
}): { runner: Runner; pane?: string; window?: string; pid?: number; warning?: string } {
  if (options.runner === "tmux") {
    const parentPane = process.env.TMUX_PANE;
    if (parentPane) {
      const windowResult = tmux(["display-message", "-p", "-t", parentPane, "#{window_id}"]);
      const windowId = windowResult.ok ? windowResult.stdout : "";
      const target = (windowId && rightmostPane(windowId)) || parentPane;
      const split = tmux([
        "split-window",
        "-h",
        "-t",
        target,
        "-c",
        options.cwd,
        "-P",
        "-F",
        "#{pane_id}",
        `sh ${shellQuote(options.scriptPath)}`,
      ]);
      if (split.ok && split.stdout) {
        if (windowId) tmux(["select-layout", "-t", windowId, "even-horizontal"]);
        return { runner: "tmux", pane: split.stdout.split("\n")[0].trim(), window: windowId || undefined };
      }
      // tmux is there but refused (server gone, permissions, too many panes): do not lose the subagent.
      const fallback = launchDetached(options.cwd, options.scriptPath, options.logPath);
      return { ...fallback, warning: `tmux split failed (${split.stderr || "no pane id"}), fell back to a background process` };
    }
  }
  return launchDetached(options.cwd, options.scriptPath, options.logPath);
}

function launchDetached(cwd: string, scriptPath: string, logPath: string): { runner: Runner; pid?: number } {
  const fd = openSync(logPath, "a");
  try {
    const child = spawn("sh", [scriptPath], { cwd, detached: true, stdio: ["ignore", fd, fd] });
    child.unref();
    return { runner: "process", pid: child.pid };
  } finally {
    closeSync(fd);
  }
}

function readExit(record: SubagentRecord): number | undefined {
  try {
    const raw = readFileSync(record.exit_file, "utf8").trim();
    if (!raw) return undefined;
    const code = Number.parseInt(raw, 10);
    return Number.isFinite(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

function alive(record: SubagentRecord): boolean {
  if (record.runner === "tmux" && record.tmux_pane) {
    const shown = tmux(["display-message", "-p", "-t", record.tmux_pane, "#{pane_id}"], 1500);
    if (shown.timedOut) return true; // a slow tmux is not proof the pane is gone
    return shown.ok && shown.stdout.split("\n")[0].trim() === record.tmux_pane;
  }
  if (record.runner === "process" && typeof record.pid === "number") {
    try {
      process.kill(record.pid, 0);
    } catch (error: any) {
      return error?.code === "EPERM";
    }
    // A pid from an old record can be recycled by an unrelated process; on Linux confirm the exact launcher
    // argv still points at this record's script before a watchdog cleanup may kill its process group.
    if (!record.script || !existsSync("/proc")) return true;
    try {
      const argv = readFileSync(`/proc/${record.pid}/cmdline`, "utf8").split("\0").filter(Boolean);
      return argv.includes(record.script);
    } catch {
      return false;
    }
  }
  return false;
}

/** Cancel and close a session's recorded children and all of their descendants. */
function closeSubtree(cwd: string, sessionId: string, reason: string): void {
  for (const child of loadRecords(cwd, sessionId)) {
    const wasActive = child.status === "starting" || child.status === "running";
    if (child.subtree_closed_at && !wasActive) continue;
    const childFile = recordPath(cwd, sessionId, child.id);
    if (wasActive) closeRunner(child);
    updateRecord(childFile, (record) => {
      if (record.status === "starting" || record.status === "running") {
        record.status = "cancelled";
        record.cancelled_at = now();
        record.failure = reason;
        record.last_activity_at = now();
        record.last_activity = "cancelled";
      }
      if (!record.closed_at) record.closed_at = now();
      record.subtree_closed_at = now();
    });
    if (child.child_session_id) closeSubtree(cwd, child.child_session_id, reason);
  }
}

function closeRunner(record: SubagentRecord): boolean {
  let closed = false;
  if (record.runner === "tmux" && record.tmux_pane) {
    if (alive(record)) {
      const killed = tmux(["kill-pane", "-t", record.tmux_pane]);
      closed = killed.ok;
    }
    if (closed && record.tmux_window) tmux(["select-layout", "-t", record.tmux_window, "even-horizontal"]);
  } else if (record.runner === "process" && typeof record.pid === "number" && alive(record)) {
    try {
      process.kill(-record.pid, "SIGTERM");
      closed = true;
    } catch {
      try {
        process.kill(record.pid, "SIGTERM");
        closed = true;
      } catch {
        closed = false; /* already gone or not permitted */
      }
    }
  }
  return closed;
}

function wakeParent(api: ExtensionAPI, kind: "idle" | "exit", record: SubagentRecord, detail: string): boolean {
  const label = kind === "idle" ? "subagent idle" : "subagent exited";
  const message = [
    `[${label}] ${record.name} (${record.id}, ${record.mode}) ${detail}`,
    `Last activity: ${record.last_activity ?? "none"} at ${record.last_activity_at}.`,
    `Check on it with team_room action="ask" agent="${record.name}", inspect it with subagent action="show" subagent="${record.id}", or close it with subagent action="cancel" subagent="${record.id}".`,
  ].join("\n");
  try {
    (api as any).sendMessage(
      { customType: "pi-subagent-wake", content: message, display: true, details: { kind, id: record.id, name: record.name } },
      { deliverAs: "followUp", triggerTurn: true },
    );
    return true;
  } catch {
    // The record stays actionable in the panel; a wake that could not be delivered is retried on the next tick.
    return false;
  }
}

function idleAge(record: SubagentRecord): number {
  const stamp = Date.parse(record.last_activity_at) || Date.parse(record.started_at) || Date.now();
  return Math.max(0, Date.now() - stamp);
}

/** One watchdog pass: notice dead processes and idle-but-not-done subagents, waking the parent once per condition. */
export function checkSubagents(api: ExtensionAPI, cwd: string, sessionId: string, notify = true): string[] {
  const actions: string[] = [];
  const records = loadRecords(cwd, sessionId);
  for (const snapshot of records) {
    const path = recordPath(cwd, sessionId, snapshot.id);
    if (snapshot.status === "done" || snapshot.status === "cancelled" || snapshot.status === "failed") {
      // Completion now shuts the child down, but old records (or a runner that ignored shutdown) can
      // still have a live pane/process. Close it and stamp closed_at so the window does not grow forever.
      if (!snapshot.closed_at) {
        const wasAlive = alive(snapshot);
        const closed = wasAlive && closeRunner(snapshot);
        // A failed kill must stay retryable: only stamp closed_at when the runner is confirmed gone.
        if (closed || !wasAlive) {
          updateRecord(path, (record) => {
            if (!record.closed_at) record.closed_at = now();
          });
        }
        if (closed) actions.push(`closed:${snapshot.id}`);
      }
      if (snapshot.child_session_id) closeSubtree(cwd, snapshot.child_session_id, "parent runner closed");
      continue;
    }
    if (snapshot.status !== "starting" && snapshot.status !== "running") continue;
    const exitCode = readExit(snapshot);
    if (exitCode !== undefined) {
      const failed = updateRecord(path, (record) => {
        if (record.status !== "starting" && record.status !== "running") return;
        record.exit_code = exitCode;
        record.status = "failed";
        record.failure = exitCode === 0 ? "exited without reporting done (exit 0)" : `exited with status ${exitCode}`;
        record.last_activity_at = now();
        record.last_activity = "exited";
        if (!record.exit_woke_at) record.exit_woke_at = now();
      });
      if (failed && failed.status === "failed" && !snapshot.exit_woke_at) {
        actions.push(`exit:${failed.id}`);
        if (notify) wakeParent(api, "exit", failed, `${failed.failure} without reporting done.`);
      }
      continue;
    }
    if (!alive(snapshot)) {
      const failed = updateRecord(path, (record) => {
        if (record.status !== "starting" && record.status !== "running") return;
        record.status = "failed";
        record.failure = record.runner === "tmux" ? "tmux pane is gone without reporting done" : "process is gone without reporting done";
        record.last_activity_at = now();
        record.last_activity = "gone";
        if (!record.exit_woke_at) record.exit_woke_at = now();
      });
      if (failed && failed.status === "failed" && !snapshot.exit_woke_at) {
        actions.push(`gone:${failed.id}`);
        if (notify) wakeParent(api, "exit", failed, `${failed.failure}.`);
      }
      continue;
    }
    if (idleAge(snapshot) > idleMs() && snapshot.idle_woke_for !== snapshot.last_activity_at) {
      // Stamp the streak only once the wake is delivered, so a failed send is retried on the next tick.
      if (!notify || wakeParent(api, "idle", snapshot, `has been idle for ${Math.round(idleAge(snapshot) / 60_000)}m without reporting done.`)) {
        const woken = updateRecord(path, (record) => {
          if (record.status !== "starting" && record.status !== "running") return;
          record.idle_woke_for = snapshot.last_activity_at;
        });
        if (woken && woken.status !== "done" && woken.status !== "failed" && woken.status !== "cancelled") {
          actions.push(`idle:${woken.id}`);
        }
      }
    }
  }
  return actions;
}

// --- panel (lifted from plan.ts, itself lifted from pi-team-room) ------------------------------------------------

type PanelTheme = {
  fg(color: string, text: string): string;
  bg(color: string, text: string): string;
  bold(text: string): string;
};
type OverlayEntry = { component?: unknown };
type RenderingTui = TUI & {
  compositeOverlays?: (lines: string[], width: number, height: number) => string[];
  overlayStack?: OverlayEntry[];
  previousLines?: string[];
  maxLinesRendered?: number;
};
type PanelState = {
  data?: SubagentRecord[];
  widgetTui?: TUI;
  overlayTui?: TUI;
  overlayDone?: () => void;
  overlayComponent?: { render(width: number): string[] };
  owned: Set<unknown>;
  restoreCompositorPatch?: () => void;
};
const newPanelState = (): PanelState => ({ owned: new Set() });
let panelVisible = false;

function statusMark(theme: PanelTheme, status: SubagentStatus): string {
  if (status === "running") return theme.fg("warning", "●");
  if (status === "starting") return theme.fg("warning", "◐");
  if (status === "done") return theme.fg("success", "✓");
  if (status === "failed") return theme.fg("error", "✗");
  return theme.fg("dim", "○");
}

function ageText(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(ms / 3_600_000)}h`;
}

function shortCounts(records: SubagentRecord[]): string {
  const running = records.filter((r) => r.status === "starting" || r.status === "running").length;
  const done = records.filter((r) => r.status === "done").length;
  const failed = records.filter((r) => r.status === "failed").length;
  const parts: string[] = [];
  if (running) parts.push(`${running} running`);
  if (done) parts.push(`${done} done`);
  if (failed) parts.push(`${failed} failed`);
  if (!parts.length && records.length) parts.push(`${records.length} total`);
  return parts.join(" · ") || "none";
}

function buildSubagentBox(records: SubagentRecord[], theme: PanelTheme, expanded: boolean, includeTrailingSpacer = false): Box {
  const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));
  const addLine = (line: string): void => box.addChild(new Text(line, 0, 0));
  const rail = theme.fg("accent", "▌ ");
  if (expanded) {
    box.addChild({
      render: (width: number) => [theme.fg("borderAccent", "─".repeat(Math.max(1, width)))],
      invalidate: () => undefined,
    });
  }
  if (!expanded) {
    addLine(`${rail}${theme.bold(theme.fg("accent", PANEL_MARK))} ${theme.fg("dim", shortCounts(records))} ${theme.fg("muted", `(${PANEL_SHORTCUT})`)}`);
    return box;
  }
  addLine(`${rail}${theme.bold(theme.fg("accent", "Subagents"))} ${theme.fg("dim", "— this session")} ${theme.fg("muted", `(${PANEL_SHORTCUT} to close)`)}`);
  if (records.length === 0) {
    addLine(`${rail}${theme.fg("dim", "no subagents · use the subagent tool: action=start, task=\"...\", mode=clean|fork")}`);
  }
  for (const record of records.slice(-PANEL_MAX_ROWS)) {
    const modeText = record.mode === "fork" ? theme.fg("warning", "↳ fork") : theme.fg("accent", "◆ clean");
    const status = record.status === "starting" || record.status === "running"
      ? theme.fg("warning", `${record.status} · idle ${ageText(idleAge(record))}`)
      : record.status === "done"
        ? theme.fg("success", `done${record.done_at ? ` · ${ageText(Math.max(0, Date.now() - Date.parse(record.done_at)))} ago` : ""}`)
        : record.status === "failed"
          ? theme.fg("error", `failed${record.failure ? ` · ${truncate(record.failure, 40)}` : ""}`)
          : theme.fg("dim", "cancelled");
    addLine(
      [
        rail,
        statusMark(theme, record.status),
        theme.fg("muted", `${record.id} d${recordDepth(record)}/${maxDepth()}`),
        theme.fg("text", truncate(record.name, 44)),
        modeText,
        status,
      ].join(" "),
    );
    const detail = record.result || record.task;
    if (detail) {
      addLine(`${rail}${theme.fg("dim", truncate(detail, 150))}`);
    }
  }
  const hidden = records.length - Math.min(records.length, PANEL_MAX_ROWS);
  if (hidden > 0) addLine(`${rail}${theme.fg("muted", `… ${hidden} older · /subagents lists them`)}`);
  addLine(`${rail}${theme.fg("dim", `talk with team_room · child reports DONE then subagent action=done · ${Math.round(idleMs() / 60_000)}m idle wakes you`)}`);
  if (includeTrailingSpacer) addLine("");
  return box;
}

function subagentLines(records: SubagentRecord[], expanded: boolean): string[] {
  const lines: string[] = [];
  if (expanded) lines.push("─── Subagents ───");
  lines.push(`${records.length ? shortCounts(records) : "no subagents"}`);
  if (expanded) {
    for (const record of records) {
      lines.push(`${record.id} ${record.name} [${record.mode}] depth=${recordDepth(record)}/${maxDepth()} ${record.status} idle=${ageText(idleAge(record))}`);
      if (record.result || record.task) lines.push(`  ${truncate(record.result || record.task, 180)}`);
      if (record.failure) lines.push(`  failed: ${record.failure}`);
    }
  }
  return lines.map((line) => line.slice(0, 200));
}

function panelOverlayPosition(tui: TUI, height: number, renderedLines?: string[]): { row: number; maxHeight: number } {
  const lines = renderedLines || tui.render(tui.terminal.columns);
  let widgetLine = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(PANEL_MARK)) widgetLine = i;
  }
  const viewportTop = Math.max(0, lines.length - tui.terminal.rows);
  const widgetRow = widgetLine >= 0 ? widgetLine - viewportTop : undefined;
  const targetLine = widgetLine >= 0 ? widgetLine - height + 1 : tui.terminal.rows - height;
  const row = Math.max(0, Math.min(tui.terminal.rows - 1, targetLine - viewportTop));
  const availableAboveWidget = widgetRow === undefined ? tui.terminal.rows - row : widgetRow - row + 1;
  return { row, maxHeight: Math.max(1, Math.min(tui.terminal.rows - row, availableAboveWidget)) };
}

function patchCompositor(state: PanelState, tui: TUI): void {
  if (state.restoreCompositorPatch) return;
  const renderingTui = tui as RenderingTui;
  let owner = Object.getPrototypeOf(renderingTui) as object | null;
  while (owner && !Object.prototype.hasOwnProperty.call(owner, "compositeOverlays")) {
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  const inherited = owner && (owner as Partial<RenderingTui>).compositeOverlays;
  const original = inherited || renderingTui.compositeOverlays;
  if (!original) return;
  const owned = state.owned;
  const patched = function (this: RenderingTui, lines: string[], width: number, height: number): string[] {
    const composed = original.call(this, lines, width, height);
    const stack = this.overlayStack;
    const mounted = !stack || stack.some((entry) => owned.has(entry.component));
    const trimmed = mounted && composed.length > lines.length ? composed.slice(0, lines.length) : composed;
    if (mounted) detachOwnedForShrink(state, this, stack, lines);
    return trimmed;
  };
  renderingTui.compositeOverlays = patched;
  state.restoreCompositorPatch = () => {
    renderingTui.compositeOverlays = original;
    state.restoreCompositorPatch = undefined;
  };
}

function detachOwnedForShrink(state: PanelState, tui: RenderingTui, stack: OverlayEntry[] | undefined, lines: string[]): void {
  if (!stack || stack.length === 0) return;
  const previousLength = Math.max(
    Array.isArray(tui.previousLines) ? tui.previousLines.length : 0,
    typeof tui.maxLinesRendered === "number" ? tui.maxLinesRendered : 0,
  );
  if (lines.length >= previousLength) return;
  const owned = stack.filter((entry) => state.owned.has(entry.component));
  if (owned.length === 0 || owned.length !== stack.length) return;
  stack.splice(0, stack.length);
  queueMicrotask(() => {
    const currentStack = tui.overlayStack;
    if (!currentStack) return;
    for (const entry of owned) {
      if (state.owned.has(entry.component) && !currentStack.includes(entry)) currentStack.push(entry);
    }
  });
}

function closePanelOverlay(state: PanelState): void {
  const done = state.overlayDone;
  state.overlayDone = undefined;
  state.overlayTui = undefined;
  if (state.overlayComponent) state.owned.delete(state.overlayComponent);
  state.overlayComponent = undefined;
  if (state.owned.size === 0) state.restoreCompositorPatch?.();
  done?.();
}

function openPanelOverlay(state: PanelState, ctx: ExtensionContext | any): void {
  if (ctx.mode !== "tui" || state.overlayDone) return;
  if (state.widgetTui) patchCompositor(state, state.widgetTui);
  let theme: PanelTheme = ctx.ui.theme as unknown as PanelTheme;
  const component = {
    render: (width: number): string[] => (state.data ? buildSubagentBox(state.data, theme, true, true).render(width) : []),
    invalidate: (): void => {
      theme = ctx.ui.theme as unknown as PanelTheme;
    },
  };
  state.owned.add(component);
  state.overlayComponent = component;
  const overlay = ctx.ui.custom((tui: TUI, initialTheme: unknown, _keybindings: unknown, done: (value?: unknown) => void) => {
    state.overlayTui = tui;
    // Install the trimmer here, not only off `state.widgetTui`: in a session that has never had a subagent the
    // widget is mounted in the same paint that opens this overlay, so the old check could miss it and the
    // non-capturing overlay would paint with Pi's full terminal-height padding instead of its own rows.
    patchCompositor(state, tui);
    theme = initialTheme as PanelTheme;
    state.overlayDone = () => done(undefined);
    return component;
  }, {
    overlay: true,
    overlayOptions: {
      anchor: "top-left",
      get row(): number {
        const tui = state.overlayTui || state.widgetTui;
        const height = state.overlayComponent?.render(tui?.terminal.columns ?? 80).length ?? 1;
        return tui ? panelOverlayPosition(tui, height).row : 0;
      },
      col: 0,
      width: "100%",
      get maxHeight(): number {
        const tui = state.overlayTui || state.widgetTui;
        const height = state.overlayComponent?.render(tui?.terminal.columns ?? 80).length ?? 1;
        return tui ? panelOverlayPosition(tui, height).maxHeight : 1;
      },
      nonCapturing: true,
    },
  });
  void overlay.catch((error: unknown) => {
    ctx.ui.notify(`⚠️ subagents panel · ${String(error instanceof Error ? error.message : error).slice(0, 120)}`, "warning");
  }).finally(() => {
    state.owned.delete(component);
    if (state.overlayComponent === component) {
      state.overlayComponent = undefined;
      state.overlayDone = undefined;
      state.overlayTui = undefined;
    }
    if (state.owned.size === 0) state.restoreCompositorPatch?.();
  });
}

// --- extension --------------------------------------------------------------------------------------------------

export default function activate(pi: ExtensionAPI) {
  const panel = newPanelState();
  let watchTimer: ReturnType<typeof setInterval> | undefined;
  let childShutdownScheduled = false;

  const paint = (ctx: any) => {
    if (!ctx.hasUI) return;
    const records = loadRecords(ctx.cwd, sid(ctx));
    panel.data = records;
    if (!records.length && !panelVisible) {
      closePanelOverlay(panel);
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }
    if (ctx.mode !== "tui") {
      closePanelOverlay(panel);
      ctx.ui.setWidget(WIDGET_KEY, subagentLines(records, panelVisible));
      return;
    }
    const widgetMode = (panel.widgetTui as (TUI & { mode?: string }) | undefined)?.mode;
    const regularMode = widgetMode === undefined ? true : widgetMode === "regular";
    const mountWidget = () =>
      ctx.ui.setWidget(WIDGET_KEY, (tui: TUI, theme: unknown) => {
        panel.widgetTui = tui;
        const regular = (tui as TUI & { mode?: string }).mode === "regular";
        const drawExpanded = panelVisible && !regular;
        const panelTheme = theme as PanelTheme;
        let box = buildSubagentBox(panel.data ?? records, panelTheme, drawExpanded);
        return {
          render: (width: number) => box.render(width),
          invalidate: () => {
            box = buildSubagentBox(panel.data ?? records, ctx.ui.theme as unknown as PanelTheme, drawExpanded);
          },
        };
      }, { placement: "aboveEditor" });
    if (panelVisible && regularMode) {
      // Mount the compact line first: the overlay's geometry and compositor patch are anchored to that widget, and
      // an empty session has never mounted one before this keypress.
      mountWidget();
      openPanelOverlay(panel, ctx);
    } else {
      closePanelOverlay(panel);
      mountWidget();
    }
  };

  const stopWatch = () => {
    if (watchTimer) clearInterval(watchTimer);
    watchTimer = undefined;
  };
  const startWatch = (ctx: any) => {
    stopWatch();
    const tick = () => {
      try {
        checkSubagents(pi, ctx.cwd, sid(ctx));
      } catch { /* a transient disk/process error must not kill the watcher */ }
      try {
        paint(ctx);
      } catch { /* no UI or a torn record is not a reason to stop watching */ }
    };
    tick();
    watchTimer = setInterval(tick, watchMs());
    (watchTimer as any).unref?.();
  };

  // Child-side activity stamps: every real turn/tool boundary refreshes last_activity_at. The team-room
  // heartbeat does not, so an idle subagent stays idle even while its session is still alive on the network.
  const touch = (activity: string) => {
    const path = childEnv();
    if (path && existsSync(path)) touchChildActivity(path, activity);
  };
  pi.on("session_start", (_event, ctx: any) => {
    if (isChildSession()) {
      touch("session started");
      const path = childEnv();
      if (path) {
        updateRecord(path, (record) => {
          record.child_session_id = sid(ctx);
          record.child_session_file = ctx.sessionManager.getSessionFile?.();
        });
      }
    }
    // Nested subagents need their own watchdog too, so the child session watches its own children.
    startWatch(ctx);
  });
  pi.on("turn_start", () => touch("turn started"));
  pi.on("tool_call", (event: any) => touch(`tool ${String(event?.toolName ?? event?.name ?? "call")}`));
  pi.on("turn_end", () => touch("turn ended"));
  pi.on("agent_settled", () => touch("agent settled"));
  pi.on("session_shutdown", (_event, ctx: any) => {
    if (isChildSession()) {
      touch("session shutdown");
      if (ctx?.cwd && ctx?.sessionManager) closeSubtree(ctx.cwd, sid(ctx), "parent subagent shut down");
    }
    stopWatch();
    closePanelOverlay(panel);
  });

  pi.registerShortcut(PANEL_SHORTCUT as any, {
    description: "Toggle the subagents drawer",
    handler: async (ctx: any) => {
      panelVisible = !panelVisible;
      paint(ctx);
    },
  });

  pi.registerCommand("subagents", {
    description: "List subagents for this session",
    handler: async (_args: string, ctx: any) => {
      const records = loadRecords(ctx.cwd, sid(ctx));
      paint(ctx);
      const text = records.length
        ? records
            .map(
              (r) =>
                `${r.id} ${r.name} [${r.mode}] ${r.status} · idle ${ageText(idleAge(r))}${r.result ? ` · ${truncate(r.result, 60)}` : r.failure ? ` · ${r.failure}` : ""}`,
            )
            .join("\n")
        : "No subagents for this session.";
      if (ctx.hasUI) ctx.ui.notify(text, "info");
    },
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Spawn and manage child Pi sessions for a task. mode=clean starts fresh context; mode=fork forks this session's history. Children inherit this session's cwd, model, thinking level and tools, get the implicit --name <parent>-<mode>-subagent-<n>, run as tmux columns when inside tmux (otherwise detached background processes), and talk to the parent over team_room under that name. Subagents may nest up to PI_SUBAGENT_MAX_DEPTH (default 3): a child at depth < max can start its own children; depth is on every record and shown in list/show/panel. The child reports DONE over team_room then calls action=done (with no subagent field for itself), which also shuts the child down and closes its pane; a parent action=done with subagent also closes the runner. The parent is woken after 10m idle without done or if a child exits without reporting; the watchdog also closes runners left behind by done/cancelled/failed records. Actions: start (task, mode), list, show (subagent), cancel (subagent), done (subagent, summary; also the child's self-report action).",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("start"), Type.Literal("list"), Type.Literal("show"), Type.Literal("cancel"), Type.Literal("done")]),
      task: Type.Optional(Type.String({ description: "Task brief for action=start" })),
      mode: Type.Optional(Type.Union([Type.Literal("clean"), Type.Literal("fork")], { description: "clean = fresh context (default); fork = fork this session's history" })),
      subagent: Type.Optional(Type.String({ description: "Subagent id (e.g. sub-1) or name, for show/cancel/done" })),
      summary: Type.Optional(Type.String({ description: "Result summary for action=done" })),
    }),
    async execute(_callId, params: any, _signal, _update, ctx: any) {
      const path = childEnv();
      const selfReport = Boolean(path) && params.action === "done" && !String(params.subagent ?? "").trim();
      if (selfReport) {
        // A child's action=done without a subagent field reports its own completion; other actions (including
        // managing its own nested children with a subagent field) run through the same parent-side paths below.
        if (!path || !existsSync(path)) {
          return { content: [{ type: "text", text: "This subagent's record is missing." }], details: { error: "not-found" } };
        }
        const summary = String(params.summary ?? "").slice(0, MAX_RESULT);
        // A child reporting done must not leave its own nested children running without a parent.
        if (ctx?.cwd && ctx?.sessionManager) closeSubtree(ctx.cwd, sid(ctx), "parent subagent finished");
        const updated = markDone(path, summary);
        // Let the tool result reach the transcript/parent, then exit gracefully so the launcher writes its
        // exit code and the tmux pane closes instead of leaving an idle child Pi behind.
        if (!childShutdownScheduled) {
          childShutdownScheduled = true;
          setTimeout(() => {
            try {
              ctx.shutdown();
            } catch {
              process.exit(0);
            }
          }, 100);
        }
        return {
          content: [{ type: "text", text: `Recorded done for ${updated?.name ?? "this subagent"}; shutting down.` }],
          details: { id: updated?.id, name: updated?.name, status: updated?.status },
        };
      }

      const sessionId = sid(ctx);
      const records = loadRecords(ctx.cwd, sessionId);
      const resolve = (query: string | undefined): SubagentRecord | undefined => {
        const wanted = String(query ?? "").trim().toLowerCase();
        if (!wanted) return undefined;
        return records.find(
          (r) => r.id.toLowerCase() === wanted || r.name.toLowerCase() === wanted || `sub-${wanted}` === r.id.toLowerCase(),
        );
      };

      if (params.action === "list") {
        const lines = records.length
          ? records.map(
              (r) =>
                `${r.id} ${r.name} [${r.mode}] depth=${recordDepth(r)}/${maxDepth()} ${r.status} · idle ${ageText(idleAge(r))}${r.result ? ` · ${truncate(r.result, 60)}` : r.failure ? ` · ${r.failure}` : ""}`,
            )
          : ["No subagents for this session."];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            count: records.length,
            depth: currentDepth(),
            maxDepth: maxDepth(),
            subagents: records.map((r) => ({ id: r.id, name: r.name, mode: r.mode, depth: recordDepth(r), status: r.status })),
          },
        };
      }

      if (params.action === "show") {
        const record = resolve(params.subagent);
        if (!record) {
          return { content: [{ type: "text", text: `No subagent matching ${String(params.subagent ?? "(missing)")}.` }], details: { error: "not-found" } };
        }
        const text = [
          `${record.id} ${record.name} [${record.mode}] ${record.status}`,
          `parent: ${record.parent_name} (depth ${recordDepth(record)}/${maxDepth()}) · runner: ${record.runner}${record.tmux_pane ? ` · pane ${record.tmux_pane}` : record.pid ? ` · pid ${record.pid}` : ""}`,
          `model: ${record.model ?? "(default)"}${record.thinking ? ` · thinking ${record.thinking}` : ""}`,
          `started: ${record.started_at} · last activity: ${record.last_activity ?? "none"} (${ageText(idleAge(record))} ago)`,
          ...(record.done_at ? [`done: ${record.done_at}`] : []),
          ...(record.failure ? [`failure: ${record.failure}`] : []),
          ...(record.exit_code !== undefined ? [`exit code: ${record.exit_code}`] : []),
          ``,
          `task: ${record.task}`,
          ...(record.result ? [``, `result: ${record.result}`] : []),
          ...(record.log_file ? [``, `log: ${record.log_file}`] : []),
        ].join("\n");
        return { content: [{ type: "text", text }], details: { subagent: record } };
      }

      if (params.action === "done") {
        const record = resolve(params.subagent);
        if (!record) {
          return { content: [{ type: "text", text: `No subagent matching ${String(params.subagent ?? "(missing)")}.` }], details: { error: "not-found" } };
        }
        const recordFile = recordPath(ctx.cwd, sessionId, record.id);
        const updated = markDone(recordFile, String(params.summary ?? record.result ?? ""));
        const wasAlive = alive(record);
        const closed = wasAlive && closeRunner(record);
        if (closed || !wasAlive) {
          updateRecord(recordFile, (r) => {
            if (!r.closed_at) r.closed_at = now();
          });
        }
        if (record.child_session_id) closeSubtree(ctx.cwd, record.child_session_id, "parent marked done");
        paint(ctx);
        return {
          content: [{ type: "text", text: `Marked ${record.id} (${record.name}) done${closed ? " and closed its runner" : ""}.` }],
          details: { id: record.id, status: updated?.status, closed },
        };
      }

      if (params.action === "cancel") {
        const record = resolve(params.subagent);
        if (!record) {
          return { content: [{ type: "text", text: `No subagent matching ${String(params.subagent ?? "(missing)")}.` }], details: { error: "not-found" } };
        }
        const active = record.status === "starting" || record.status === "running";
        closeRunner(record);
        if (record.child_session_id) closeSubtree(ctx.cwd, record.child_session_id, "parent cancelled");
        const updated = updateRecord(recordPath(ctx.cwd, sessionId, record.id), (r) => {
          if (active && (r.status === "starting" || r.status === "running")) {
            r.status = "cancelled";
            r.cancelled_at = now();
            r.failure = "cancelled by parent";
            r.last_activity_at = now();
            r.last_activity = "cancelled";
          } else {
            r.closed_at = now();
          }
        });
        paint(ctx);
        return {
          content: [
            {
              type: "text",
              text: active
                ? `Cancelled ${record.id} (${record.name}).`
                : `Closed ${record.id} (${record.name})'s runner; it was already ${record.status}.`,
            },
          ],
          details: { id: record.id, status: updated?.status, closed: !active },
        };
      }

      // action === "start"
      const task = String(params.task ?? "").trim();
      if (!task) {
        return { content: [{ type: "text", text: "action=start requires a non-empty task." }], details: { error: "missing-task" } };
      }
      if (task.length > MAX_TASK) {
        return {
          content: [{ type: "text", text: `task is ${task.length} characters; the limit is ${MAX_TASK}. Put the detail in a file and reference it.` }],
          details: { error: "task-too-long" },
        };
      }
      const depth = currentDepth();
      const limit = maxDepth();
      if (depth >= limit) {
        return {
          content: [
            {
              type: "text",
              text: `Cannot start a subagent at depth ${depth}/${limit}: the nested-subagent limit is ${limit}. Finish this task or report blocked.`,
            },
          ],
          details: { error: "depth-limit", depth, maxDepth: limit },
        };
      }
      const childDepth = depth + 1;
      const mode: SubagentMode = params.mode === "fork" ? "fork" : "clean";
      const sessionFile = ctx.sessionManager.getSessionFile?.();
      if (mode === "fork" && !sessionFile) {
        return {
          content: [{ type: "text", text: "mode=fork needs a session file for this session, and there is none." }],
          details: { error: "no-session-file" },
        };
      }
      const index = records.reduce((max, r) => Math.max(max, r.index), 0) + 1;
      const parentName = parentLabel(pi, ctx);
      const suffix = `-${mode}-subagent-${index}`;
      // Team room truncates a session name to 80 characters, so keep the whole implicit name inside that or
      // parent and child would know each other by different strings.
      const name = `${parentName.slice(0, Math.max(1, 80 - suffix.length))}${suffix}`;
      const id = `sub-${index}`;
      const model = modelSpec(ctx);
      const thinking = thinkingSpec(pi, ctx);
      const prompt = buildPrompt({ parentName, parentSessionId: sessionId, name, mode, task, depth: childDepth, maxDepth: limit });
      const args = buildPiArgs({ mode, sessionFile, name, model, thinking, prompt });
      const directory = dirOf(ctx.cwd, sessionId);
      mkdirSync(directory, { recursive: true });
      const scriptPath = join(directory, `run-${id}.sh`);
      const exitFile = join(directory, `exit-${id}.txt`);
      const logPath = join(directory, `${id}.log`);
      const recordFile = recordPath(ctx.cwd, sessionId, id);
      const env: Record<string, string> = {
        PI_SUBAGENT_ID: id,
        PI_SUBAGENT_NAME: name,
        PI_SUBAGENT_PARENT: parentName,
        PI_SUBAGENT_PARENT_SESSION_ID: sessionId,
        PI_SUBAGENT_RECORD: recordFile,
        PI_SUBAGENT_DEPTH: String(childDepth),
      };
      const runner: Runner = tmuxAvailable() && process.env.TMUX && process.env.TMUX_PANE ? "tmux" : "process";
      const envFile = runner === "tmux" ? join(directory, `env-${id}.sh`) : undefined;
      if (envFile) writeEnvSnapshot(envFile, process.env);
      writeLauncher({ scriptPath, cwd: ctx.cwd, env, envFile, argv: args, exitFile });

      const initial: SubagentRecord = {
        id,
        index,
        name,
        mode,
        task,
        status: "starting",
        parent_name: parentName,
        parent_session_id: sessionId,
        depth: childDepth,
        cwd: ctx.cwd,
        model: model.provider && model.id ? `${model.provider}/${model.id}` : undefined,
        thinking,
        runner,
        script: scriptPath,
        exit_file: exitFile,
        log_file: runner === "process" ? logPath : undefined,
        created_at: now(),
        started_at: now(),
        last_activity_at: now(),
        last_activity: "spawned",
      };
      saveRecord(recordFile, initial);

      let launched: ReturnType<typeof launch>;
      try {
        launched = launch({ cwd: ctx.cwd, runner, scriptPath, logPath, env });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        updateRecord(recordFile, (record) => {
          record.status = "failed";
          record.failure = `spawn failed: ${message}`;
          record.last_activity_at = now();
          record.last_activity = "spawn failed";
        });
        paint(ctx);
        return { content: [{ type: "text", text: `Failed to start ${id} (${name}): ${message}` }], details: { error: "spawn-failed", id } };
      }

      const updated = updateRecord(recordFile, (record) => {
        record.runner = launched.runner;
        record.tmux_pane = launched.pane;
        record.tmux_window = launched.window;
        record.pid = launched.pid;
        if (launched.runner === "process") record.log_file = logPath;
      });
      paint(ctx);
      const where =
        launched.runner === "tmux"
          ? `tmux pane ${launched.pane ?? "?"}`
          : `background pid ${launched.pid ?? "?"} (log ${logPath})`;
      const lines = [
        `Started ${id} ${name} (${mode}, depth ${childDepth}/${limit}, model ${initial.model ?? "session default"}) in ${where}.`,
        `Talk to it with team_room action="ask" agent="${name}"; it will report DONE back to "${parentName}".`,
        `The watchdog wakes this session after ${Math.round(idleMs() / 60_000)}m idle without done, or immediately if it dies.`,
        ...(launched.warning ? [`Note: ${launched.warning}.`] : []),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { id, name, mode, depth: childDepth, maxDepth: limit, runner: launched.runner, pane: launched.pane, pid: launched.pid, status: updated?.status ?? "starting" },
      };
    },
  });
}
