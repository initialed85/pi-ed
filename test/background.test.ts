import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createContext, createFakePi, type FakePi } from "./harness.ts";
import { readFileSync as readSource } from "node:fs";

const MODULE = path.resolve("extensions/background.ts");
const SID = "01a1b2c3-4d5e-6f70-8a9b-0c1d2e3f4a5b";
let dirs: string[] = [];
afterEach(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); dirs = []; });

async function setup() {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-ed-background-")); dirs.push(cwd);
  const pi = createFakePi(); const { context, ui } = createContext({ cwd, sessionId: SID, hasUI: true });
  const mod = await import(MODULE); (mod as { default: (api: unknown) => void }).default(pi as any);
  return { pi, context, ui, cwd };
}

async function waitFor<T>(read: () => T | undefined, timeout = 3000): Promise<T> {
  const until = Date.now() + timeout;
  while (Date.now() < until) { const value = read(); if (value !== undefined) return value; await new Promise((resolve) => setTimeout(resolve, 20)); }
  throw new Error("timed out waiting for background job");
}

describe("background jobs", () => {
  it("renders expanded rows as rows, not a literal backslash-n", () => {
    const source = readSource(path.resolve("extensions/background.ts"), "utf8");
    expect(source).toContain('.join("\\n")');
    expect(source).not.toContain('.join("\\\\n")');
  });
  it("returns immediately, persists completion, and wakes the same session", async () => {
    const { pi, context, cwd } = await setup();
    const tool = pi.tools.get("background")!; const execute = tool.execute!;
    const started = Date.now();
    const result = await execute("call-1", { action: "start", command: "printf 'migration complete'" }, undefined, undefined, context as any);
    expect(Date.now() - started).toBeLessThan(500);
    const id = (result.details as { id: string }).id;
    const job = await waitFor(() => {
      const files = (() => { try { return readdirSync(path.join(cwd, ".pi/background", SID)); } catch { return []; } })();
      const file = files.find((name: string) => name === `${id}.json`); if (!file) return undefined; const job = JSON.parse(readFileSync(path.join(cwd, ".pi/background", SID, file), "utf8")); return job.state === "running" ? undefined : job;
    });
    expect(job.state).toBe("succeeded"); expect(job.output).toContain("migration complete");
    await waitFor(() => pi.sentUserMessages.find((message) => String((message as { content?: unknown }).content).includes("Background job")));
  });

  it("wakes even if painting the widget throws", async () => {
    const { pi, context, ui } = await setup();
    const tool = pi.tools.get("background")!;
    const result = await tool.execute!("call-1", { action: "start", command: "sleep 0.15; printf 'ui-broken'" }, undefined, undefined, context as any);
    expect((result.details as { error?: string }).error).toBeUndefined();
    (ui as any).setWidget = () => { throw new Error("stale ctx"); };
    await waitFor(() => pi.sentUserMessages.find((message) => String((message as { content?: unknown }).content).includes("ui-broken")));
  });

  it("keeps the list bounded no matter how much output the jobs hold", async () => {
    // The failure this exists for: 2026-12-10 on rooter, `list` returned every job with its full command and output,
    // 1.06-1.11 MB per call, ~280k tokens - twice the window - seventeen times in five minutes, with 60 compactions
    // in three hours that could never help, because no summariser shrinks a single message bigger than the context.
    const { pi, context } = await setup();
    const tool = pi.tools.get("background")!;
    const session = context.sessionManager.getSessionId();
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = join(context.cwd, ".pi", "background", session);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 40; i++) {
      const job = {
        id: `job${i}`, state: "succeeded", started_at: "2026-12-10T00:00:00.000Z",
        finished_at: "2026-12-10T00:00:01.000Z", exit_code: 0,
        command: `echo ${"x".repeat(4000)}`, output: "y".repeat(12000),
      };
      writeFileSync(join(dir, `${job.id}.json`), JSON.stringify(job));
    }
    const listed = await tool.execute!("call-1", { action: "list" } as never, undefined, undefined, context as any);
    const text = listed.content.map((part: { text?: string }) => part.text ?? "").join("");
    // 40 jobs x (4,000 command + 12,000 output) was ~640 KB. It has to be a few KB now, and say what it left out.
    expect(text.length).toBeLessThan(4000);
    expect(text).toContain("40 jobs");
    expect(text).toContain("older not shown");
    expect(text).not.toContain("y".repeat(200));
    expect((listed.details as { jobs: unknown[] }).jobs).toHaveLength(40);
    // Nothing is lost: the output is still readable through `show`, which is the door the list points at.
    const shown = await tool.execute!("call-2", { action: "show", jobId: "job7" } as never, undefined, undefined, context as any);
    expect(shown.content.map((part: { text?: string }) => part.text ?? "").join("")).toContain("y".repeat(200));
    const missing = await tool.execute!("call-3", { action: "show", jobId: "nope" } as never, undefined, undefined, context as any);
    expect(missing.details).toMatchObject({ error: "not found" });
  });

  it("prunes finished records at session start, and never a running one", async () => {
    // 174 records from one session is what made a single `list` cost twice the window; bounding the list alone leaves
    // the directory to grow forever, so the record set is bounded too.
    const { pi, context } = await setup();
    const session = context.sessionManager.getSessionId();
    const { mkdirSync, writeFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = join(context.cwd, ".pi", "background", session);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 60; i += 1) {
      writeFileSync(join(dir, `done${String(i).padStart(2, "0")}.json`), JSON.stringify({
        id: `done${String(i).padStart(2, "0")}`, state: "succeeded", started_at: `2026-12-10T00:${String(i).padStart(2, "0")}:00.000Z`,
        finished_at: `2026-12-10T00:${String(i).padStart(2, "0")}:01.000Z`, exit_code: 0, command: "grep -n x file", output: "",
      }));
    }
    writeFileSync(join(dir, "still-running.json"), JSON.stringify({
      id: "still-running", state: "running", started_at: "2026-12-01T00:00:00.000Z", command: "sleep 999",
    }));
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, context as any);
    const left = readdirSync(dir);
    expect(left).toContain("still-running.json");
    expect(left.length).toBeLessThanOrEqual(41); // 40 kept finished + the running one
    // The newest survive: done59 was the last thing that finished.
    expect(left).toContain("done59.json");
    expect(left).not.toContain("done00.json");
  });

  it("lists jobs and rejects an empty command without spawning", async () => {
    const { pi, context } = await setup(); const tool = pi.tools.get("background")!; const execute = tool.execute!;
    const empty = await execute("call-1", { action: "start", command: "   " }, undefined, undefined, context as any);
    expect(empty.details).toMatchObject({ error: "empty command" });
    const listed = await execute("call-2", { action: "list" }, undefined, undefined, context as any);
    expect(listed.details).toEqual({ jobs: [] });
  });
});

describe("background jobs across session replacement/reload", () => {
  it("never touches a stale captured ctx when the child finishes, and the reloaded session still gets the wake", async () => {
    const { pi, context, cwd } = await setup();
    const tool = pi.tools.get("background")!;
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, context as any);

    // A proxy standing in for the ctx the old extension instance captured: after session replacement/reload every
    // property access throws the exact stale-ctx error Pi uses, like the 2026-12-19 slop-factory crash.
    let stale = false;
    const oldCtx = new Proxy(context as any, {
      get(target, prop) {
        if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
        return (target as any)[prop];
      },
    });
    const started = await tool.execute!("call-1", { action: "start", command: "sleep 0.25; printf 'survived reload'" }, undefined, undefined, oldCtx);
    const id = (started.details as { id: string }).id;

    // Old session survives; old ctx becomes stale; same-session extension reloads with a fresh pi/context.
    stale = true;
    await pi.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, context as any);
    const reloadedPi = createFakePi();
    const reloaded = createContext({ cwd, sessionId: SID, hasUI: true });
    const { default: activate } = await import(MODULE);
    activate(reloadedPi as any);
    await reloadedPi.emit("session_start", { type: "session_start", reason: "reload" }, reloaded.context as any);

    const job = await waitFor(() => {
      try {
        const current = JSON.parse(readFileSync(path.join(cwd, ".pi/background", SID, `${id}.json`), "utf8"));
        return current.state === "running" ? undefined : current;
      } catch { return undefined; }
    });
    expect(job.state).toBe("succeeded");
    expect(job.output).toContain("survived reload");
    await waitFor(() => reloadedPi.sentUserMessages.find((message) => String((message as { content?: unknown }).content).includes("Background job")));
  });

  it("does not wake anything for a job that finishes after the session is gone", async () => {
    const { pi, context, cwd } = await setup();
    const tool = pi.tools.get("background")!;
    const started = await tool.execute!("call-1", { action: "start", command: "sleep 0.2; exit 7" }, undefined, undefined, context as any);
    const id = (started.details as { id: string }).id;
    await pi.emit("session_shutdown", { type: "session_shutdown", reason: "switch" }, context as any);
    const job = await waitFor(() => {
      try {
        const current = JSON.parse(readFileSync(path.join(cwd, ".pi/background", SID, `${id}.json`), "utf8"));
        return current.state === "running" ? undefined : current;
      } catch { return undefined; }
    });
    expect(job.state).toBe("failed");
    expect(job.exit_code).toBe(7);
    expect(pi.sentUserMessages).toHaveLength(0);
  });
});
