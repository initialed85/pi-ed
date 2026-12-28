/**
 * Background shell jobs: start a slow command, keep using Pi, and get a user-message wake-up when it exits.
 *
 * Jobs are deliberately session-local and durable under `.pi/background/<session-id>/`. The child is not part of the
 * prompt, so starting/completing jobs cannot churn the provider prefix cache. Completion output is capped before it is
 * persisted or injected into the next turn.
 */
import { mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { Type } from "typebox";
import { Text, Box } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ROOT = ".pi/background";
const MAX_OUTPUT = 12000;
/** Characters of a job's command the list shows. One line, clipped: the list is an index, not a transcript. */
const LIST_COMMAND_CHARS = 120;
/** Jobs the list names. Older ones stay on disk and are reachable by `show`, which is what keeps the aggregate bounded. */
const LIST_MAX_JOBS = 25;
/**
 * Finished job records kept on disk. Rooter, 2026-12-10: 174 records from one session, most of them one-line greps,
 * which is what made a single `list` cost twice the context window. Finished jobs are a log, not state, so the oldest
 * are pruned; a running job is never touched.
 */
const KEEP_FINISHED_JOBS = 40;
const MAX_COMMAND = 4000;
type JobState = "running" | "succeeded" | "failed" | "cancelled";
type Job = { id: string; command: string; state: JobState; started_at: string; finished_at?: string; exit_code?: number | null; signal?: string; output?: string };
type Host = { notify: (job: Job) => void };
/**
 * Shared across extension reloads in this process. A background job outlives the extension instance that spawned it
 * and the ctx captured with it: Pi invalidates that ctx on session replacement/reload, while the child's `close`
 * handler still runs. Keeping the live child and the current session host here means the handler never touches a
 * captured ctx, and a reloaded extension for the same session can still cancel the job and deliver its completion.
 */
const SHARED: { hosts: Map<string, Host>; children: Map<string, ChildProcess> } =
  ((globalThis as any).__piEdBackgroundShared ??= { hosts: new Map(), children: new Map() });
const WIDGET = "background-jobs";
let expanded = false;
const sharedKey = (cwd: string, session: string) => `${cwd}\0${session}`;
const childKey = (cwd: string, session: string, id: string) => `${cwd}\0${session}\0${id}`;

function dir(cwd: string, sid: string) { return join(cwd, ROOT, sid); }
function file(cwd: string, sid: string, id: string) { return join(dir(cwd, sid), `${id}.json`); }
function save(cwd: string, sid: string, job: Job) { mkdirSync(dir(cwd, sid), { recursive: true }); writeFileSync(file(cwd, sid, job.id), `${JSON.stringify(job, null, 2)}\n`); }
function load(cwd: string, sid: string): Job[] {
  try { return readdirSync(dir(cwd, sid)).filter((x) => x.endsWith(".json")).map((x) => JSON.parse(readFileSync(join(dir(cwd, sid), x), "utf8")) as Job); }
  catch { return []; }
}
function sid(ctx: any): string { return ctx.sessionManager.getSessionId(); }
/**
 * Drop the oldest finished job records, keeping every running one and the newest `KEEP_FINISHED_JOBS` of the rest.
 *
 * Bound on the *directory*, not just on the list: the list was capped first, but 174 records of 14 KB is still 2 MB of
 * disk per session and every future `show` walks them. Deletes only, never rewrites, so a torn record cannot take a
 * live one with it; a file that disappears between listing and unlinking is someone else's prune and is ignored.
 */
function prune(cwd: string, sidValue: string): number {
  let removed = 0;
  try {
    const jobs = load(cwd, sidValue);
    const finished = jobs
      .filter((job) => job.state !== "running")
      .sort((a, b) => String(b.finished_at ?? b.started_at).localeCompare(String(a.finished_at ?? a.started_at)));
    for (const job of finished.slice(KEEP_FINISHED_JOBS)) {
      try { unlinkSync(file(cwd, sidValue, job.id)); removed += 1; } catch { /* already gone */ }
    }
  } catch { /* an unreadable directory is not a reason to fail a session start */ }
  return removed;
}
function wake(api: ExtensionAPI, job: Job) {
  const result = `Background job ${job.id} ${job.state}: ${job.command}\n${job.output || "(no output)"}`;
  api.sendUserMessage(`[background job complete]\n${result}`, { deliverAs: "followUp" });
}
function paint(ctx: any) {
  if (!ctx.hasUI) return;
  const jobs = load(ctx.cwd, sid(ctx));
  const compact = `Jobs · ${jobs.filter((j) => j.state === "running").length} running · ${jobs.length} total (shift+left)`;
  const lines = expanded
    ? (jobs.length ? jobs.map((j) => `${j.state === "succeeded" ? "✓" : j.state === "failed" ? "✗" : j.state === "running" ? "…" : "×"} ${j.id} · ${j.command}`) : ["No background jobs."])
    : [compact];
  if (ctx.mode !== "tui") { ctx.ui.setWidget(WIDGET, lines, { placement: "aboveEditor" }); return; }
  ctx.ui.setWidget(WIDGET, (tui: any, theme: any) => {
    const box = new Box(1, 0, (text: string) => theme.bg("customMessageBg", text));
    box.addChild(new Text(lines.join("\n"), 0, 0));
    return { render: (width: number) => box.render(width), invalidate: () => tui.requestRender?.() };
  }, { placement: "aboveEditor" });
}

export default function activate(api: ExtensionAPI): void {
  let currentHost: { key: string; host: Host } | undefined;
  const adoptHost = (ctx: any): Host => {
    const key = sharedKey(ctx.cwd, sid(ctx));
    const host: Host = {
      notify: (job) => {
        // This host's ctx/api belong to the currently active session; if it was invalidated without a shutdown event
        // (or during teardown), never let a completion handler escape as an uncaught exception. Paint and wake are
        // separated so a UI-only failure (e.g. stale ctx on the widget call) cannot swallow the wake itself.
        try { paint(ctx); } catch { /* the widget is cosmetic; the job record is already saved */ }
        try { wake(api, job); } catch { /* wake is best-effort too, but on its own */ }
      },
    };
    SHARED.hosts.set(key, host);
    currentHost = { key, host };
    return host;
  };
  api.registerShortcut("shift+left", { description: "Expand or collapse background jobs", handler: async (ctx) => { expanded = !expanded; paint(ctx); } });
  api.on("session_start", (_event, ctx) => {
    // One prune per session, before anything is painted: the widget counts what survives, and a list that is bounded
    // but reads a directory of hundreds of records is only half-fixed.
    prune(ctx.cwd, sid(ctx));
    adoptHost(ctx);
    paint(ctx);
  });
  api.on("session_shutdown", () => {
    if (currentHost && SHARED.hosts.get(currentHost.key) === currentHost.host) SHARED.hosts.delete(currentHost.key);
    currentHost = undefined;
  });
  api.registerTool({
    name: "background",
    label: "background",
    description: "Start, inspect, or cancel a durable background shell job. Start returns immediately; completion wakes the session with capped output.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("start"), Type.Literal("list"), Type.Literal("show"), Type.Literal("cancel")]),
      command: Type.Optional(Type.String({ description: "Shell command for start" })),
      jobId: Type.Optional(Type.String({ description: "Job id for show or cancel" })),
    }),
    annotations: { readOnlyHint: false, idempotentHint: false },
    async execute(_callId, params, _signal, _update, ctx) {
      const session = sid(ctx);
      // A list is an index, not a transcript.
      //
      // It used to return `JSON.stringify(jobs)`, full command and full output per job, and the aggregate is unbounded:
      // each record carries up to MAX_COMMAND + MAX_OUTPUT (4,000 + 12,000 chars), so sixty finished jobs is ~1 MB. On
      // rooter, 2026-12-10, that produced seventeen tool results of 1.06-1.11 MB in five minutes - ~280k tokens each,
      // twice a 131,072-token window - and 60 compactions in three hours, because no compactor can shrink a single
      // message that is already bigger than the context it has to fit in. The agent then asked for the list again,
      // because compaction had dropped the answer.
      //
      // So: id, state, exit, and one clipped line of the command. The output stays on disk and `show` returns it, which
      // means nothing is lost - only not carried in the context of every turn that wants to know what is running.
      if (params.action === "list") {
        const jobs = load(ctx.cwd, session);
        paint(ctx);
        const running = jobs.filter((job) => job.state === "running").length;
        const lines = jobs.map((job) => {
          const command = job.command.replace(/\s+/g, " ").trim();
          const clipped = command.length > LIST_COMMAND_CHARS ? `${command.slice(0, LIST_COMMAND_CHARS)}…` : command;
          const exit = job.exit_code === undefined || job.exit_code === null ? "" : ` exit ${job.exit_code}`;
          return `${job.id} ${job.state}${exit} · ${clipped}`;
        });
        const shown = lines.slice(-LIST_MAX_JOBS);
        const omitted = lines.length - shown.length;
        const text = [
          `${jobs.length} job${jobs.length === 1 ? "" : "s"} (${running} running)`,
          ...(omitted > 0 ? [`(${omitted} older not shown; they are still on disk and \`show\` reads any id)`] : []),
          ...shown,
        ].join("\n");
        // `details.jobs` keeps the ids and commands for a caller that wants them, without the outputs.
        const summary = jobs.map(({ id, state, started_at, finished_at, exit_code, signal, command }) => ({
          id, state, started_at, finished_at, exit_code, signal,
          command: command.slice(0, LIST_COMMAND_CHARS),
        }));
        return { content: [{ type: "text", text }], details: { jobs: summary } };
      }
      if (params.action === "show") {
        // The door the list points at. Same cap as the record itself, so this cannot become the new 1 MB result.
        const id = String(params.jobId ?? "");
        const job = load(ctx.cwd, session).find((candidate) => candidate.id === id);
        if (!job) return { content: [{ type: "text", text: `No background job ${id}.` }], details: { error: "not found" } };
        return { content: [{ type: "text", text: `${job.state}${job.exit_code === undefined || job.exit_code === null ? "" : ` exit ${job.exit_code}`} · ${job.command}\n${job.output || "(no output)"}` }], details: { job } };
      }
      if (params.action === "cancel") {
        const id = String(params.jobId ?? ""); const child = SHARED.children.get(childKey(ctx.cwd, session, id));
        if (!child) return { content: [{ type: "text", text: `No running background job ${id}.` }], details: { error: "not running" } };
        child.kill("SIGTERM"); paint(ctx); return { content: [{ type: "text", text: `Cancellation requested for ${id}.` }], details: { id } };
      }
      const command = String(params.command ?? "").trim();
      if (!command) return { content: [{ type: "text", text: "background start needs a command." }], details: { error: "empty command" } };
      if (command.length > MAX_COMMAND) return { content: [{ type: "text", text: `Command is limited to ${MAX_COMMAND} characters.` }], details: { error: "command too long" } };
      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      // Capture what the async close handler needs now. The captured ctx becomes stale on session replacement/reload,
      // and reading even ctx.cwd then throws (the 2026-12-19 slop-factory crash), so the handler below uses only these
      // plain strings and whichever host is active for that session when the child exits.
      const cwd = ctx.cwd;
      const key = sharedKey(cwd, session);
      adoptHost(ctx);
      const job: Job = { id, command, state: "running", started_at: new Date().toISOString() }; save(cwd, session, job); paint(ctx);
      const child = spawn("sh", ["-lc", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const runningKey = childKey(cwd, session, id);
      SHARED.children.set(runningKey, child);
      let output = ""; const collect = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-MAX_OUTPUT); };
      child.stdout?.on("data", collect); child.stderr?.on("data", collect);
      child.on("close", (code, signal) => {
        SHARED.children.delete(runningKey); job.state = signal ? "cancelled" : code === 0 ? "succeeded" : "failed"; job.exit_code = code; job.signal = signal ?? undefined; job.finished_at = new Date().toISOString(); job.output = output;
        try { save(cwd, session, job); } catch { /* best effort; never throw out of a child close handler */ }
        SHARED.hosts.get(key)?.notify(job);
      });
      child.unref();
      return { content: [{ type: "text", text: `Started background job ${id}. It will wake this session when complete.` }], details: { id, command } };
    },
  });

  api.registerCommand("jobs", { description: "List background jobs for this session", handler: async (_args, ctx) => { paint(ctx); if (ctx.hasUI) ctx.ui.notify(load(ctx.cwd, sid(ctx)).map((j) => `${j.id} ${j.state} ${j.command}`).join("\n") || "No background jobs.", "info"); } });
}
