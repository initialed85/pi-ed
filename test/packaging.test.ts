import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { Text as RealText } from "@earendil-works/pi-tui";

import { createFakePi, fakeTheme, painted, type FakePi } from "./harness.ts";

const EXTENSIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../extensions");
/** Parked extensions are compiled, tested and swept against the live store, but are not in Pi's load path. */
const PARKED_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../parked");
// memory.ts is parked again on 2026-11-10, on Ed's direct instruction to turn Postgres memory off and pivot to
// cognee. It was parked earlier the same day, un-parked on measurements, and re-parked when the decision was made
// explicitly; parked/README.md carries both halves and the numbers. The list is pinned rather than derived so that a
// file quietly leaving the load path is a diff someone has to look at.
const PARKED = ["memory.ts"];

/**
 * The contract that holds for every extension in this directory, and the reason the directory can
 * be treated as a Pi package at all: each file is a module whose default export is
 * `function (pi: ExtensionAPI)`, and Pi discovers it by globbing this directory.
 *
 * Names are pinned here rather than discovered, so a file that disappears from the directory fails
 * the same way a file that never existed would.
 */
interface Surface {
  events: readonly string[];
  tools: readonly string[];
  commands: readonly string[];
  flags: readonly string[];
  /** Keys the file binds. A bound key is as much of an install as a command is - it takes a slot in the terminal -
   * so it is pinned here rather than left to whichever test happens to read the extension. */
  shortcuts?: readonly string[];
  messageRenderers: readonly string[];
  /**
   * Tools that appear only when the pod has been configured for them, so the surface can stay pinned without the
   * assertion depending on which environment CI happens to run in. An unlisted tool still fails: this widens what is
   * permitted, never what is required.
   */
  conditionalTools?: readonly string[];
  /** TUI-only renderers for custom entries, which are the ones the model never sees. */
  entryRenderers: readonly string[];
}

const EXPECTED: Record<string, Surface> = {
  "background.ts": {
    // session_shutdown retires the current session host so a late child close never notifies a stale ctx; the
    // shared host/child map lets a same-session reload still cancel and wake jobs that outlive the old instance.
    events: ["session_start", "session_shutdown"],
    tools: ["background"],
    commands: ["jobs"],
    flags: [],
    shortcuts: ["shift+left"],
    messageRenderers: [],
    entryRenderers: [],
  },
  "subagent.ts": {
    // Both sides of the parent/child bookkeeping are registered in one file: the child stamps activity on its
    // own turn/tool boundaries (never the team-room heartbeat) so an idle subagent is measurable, and the parent
    // watches for >10m idle or a dead process without done and wakes itself with a `pi-subagent-wake` message.
    events: ["session_start", "turn_start", "tool_call", "turn_end", "agent_settled", "session_shutdown"],
    tools: ["subagent"],
    commands: ["subagents"],
    flags: [],
    shortcuts: ["shift+right"],
    messageRenderers: [],
    entryRenderers: [],
  },
  "auto-resume.ts": {
    // It has to see a run begin, see each tool finish, see the run settle and see the process stop:
    // that is the evidence a later resume reads, and none of it can be reconstructed afterwards.
    events: ["session_start", "agent_start", "tool_result", "agent_settled", "session_shutdown"],
    tools: ["auto_resume"],
    commands: ["auto-resume"],
    flags: ["auto-resume-off"],
    // The resume prompt is a message, so the model reads it. The markers are entries, so the model
    // never sees them and the transcript does not fill up with bookkeeping.
    messageRenderers: ["auto-resume-prompt"],
    entryRenderers: [],
  },
  "autopilot.ts": {
    events: ["session_start", "session_shutdown", "input", "agent_before_settle"],
    tools: [],
    commands: ["autopilot"],
    flags: ["autopilot", "autopilot-max", "autopilot-goal"],
    messageRenderers: ["autopilot"],
    entryRenderers: [],
  },
  "graphiti.ts": {
    // A pure client, like the cognee door it replaced: nothing here is lifecycle. It speaks when an agent asks and
    // asks nothing of the session. The tool names survived the swap on purpose — an agent that already knows to call
    // memory_remember should not have to learn a new verb because the store behind it changed.
    events: [],
    // memory_expire registers only when the pod carries PI_MEMORY_NEO4J_URL + PI_MEMORY_NEO4J_AUTH, which CI does
    // not, so it belongs in conditionalTools: the surface is still pinned and a fourth, undeclared tool still fails.
    tools: ["memory_remember", "memory_recall"],
    conditionalTools: ["memory_expire"],
    commands: ["graphiti"],
    flags: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "compaction-summary-guard.ts": {
    // `context_with_system` is the capture point for prefix-preserving compaction: it is the last hook before the
    // provider call, so its `messages` array is the request the model is about to hold. The handler never returns
    // messages - it is a witness, and a compaction request built from a rewritten transcript would miss the cache it
    // exists to hit. Verified as a real lifecycle event rather than assumed: typed in
    // dist/core/extensions/types.d.ts (`ContextWithSystemEvent`) and dispatched per LLM call by
    // `emitContext` in dist/core/extensions/runner.js.
    // `before_provider_request` is the payload witness: the rendered request (template flags and all) is only
    // visible there, and a summary that renders a different prompt shares no cached prefix however identical the
    // messages are. Neither handler returns anything, so both leave the live request exactly as Pi built it.
    // `agent_settled` is the trigger-file tick: it follows every turn boundary and fires while Pi is idle, which is
    // the only place `ctx.compact()` is legal, and it is the one entry point a compaction can be asked for without a
    // keyboard (a scheduled prompt arrives as ordinary text - measured on home-ops 2026-12-10).
    events: ["session_before_compact", "context_with_system", "before_provider_request", "agent_settled"],
    tools: [],
    commands: ["reverse-compact"],
    flags: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "stream-loop-guard.ts": {
    events: ["agent_start", "input", "session_start", "message_update", "message_end"],
    tools: [],
    commands: [],
    flags: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "truncated-continue.ts": {
    events: ["agent_start", "agent_settled"],
    tools: [],
    commands: [],
    flags: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "cache-warm-policy.ts": {
    // Pi merges `cache_warming_decision` by taking the last handler that answered, in extension load order
    // (runner.js `emitCacheWarmingDecision`), and idle-compaction also answers it - with `stop` only while a
    // summarisation is in flight. So this file watches the same compaction events and holds the veto itself:
    // a warm must not depend on which of the two Pi loaded first.
    // It also stamps `X-Turn-Catalyst` on the way out, which is a provider event and not a session one, and clears
    // its own warm approval when a real turn starts.
    // session_shutdown clears the pending post-compaction state, so a new session never inherits one.
    events: ["agent_start", "before_provider_headers", "session_before_compact", "session_compact", "session_compact_failed", "session_shutdown", "cache_warming_decision"],
    tools: [],
    commands: ["cache-warm"],
    flags: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "idle-compaction.ts": {
    // Compaction has no event of its own to hook, so this is the whole idle question: what a run looked like on the
    // way out (turn_start / agent_settled), what means somebody is busy again (tool_result, message_end, user_bash,
    // ui_prompt_start, before_agent_start, agent_start), what means a prompt is already queued, where Pi reports a
    // compaction it started itself (session_compact), and the idle probe that says whether the model is being called
    // for nothing (cache_warming_decision). agent_before_settle is the context-edit boundary, not a signal.
    // session_before_compact takes no decision about whether to summarise: Pi fires it on its own threshold path
    // too, and Pi's completion event carries no duration, so a start stamp is what makes a fleet compaction
    // measurable after the fact. What it does take is the gate on that path's behalf - 12 of the 21 summarisations
    // this volume completed on 2026-11-26 arrived through `pi:threshold`, none of them gated - and
    // session_compact_failed is where a hold is let go early, so a dead compaction does not make the fleet wait out
    // a TTL nobody has evidence about.
    // No turn_end on purpose: agent_settled follows every turn boundary and arms the window there, so a turn_end
    // handler would only cancel an arm and re-arm the same one.
    events: [
      "session_start",
      "turn_start",
      "tool_result",
      "message_end",
      "user_bash",
      "ui_prompt_start",
      "agent_start",
      "before_agent_start",
      "agent_settled",
      "agent_before_settle",
      "session_before_compact",
      "session_compact",
      "session_compact_failed",
      "session_shutdown",
      "cache_warming_decision",
    ],
    tools: [],
    commands: ["idle-compact"],
    flags: ["idle-compaction-off"],
    // Deliberately none: a compaction summary is a `compaction` entry Pi already renders, and a mid-run prune is a
    // `context_edit` entry Pi already renders. Drawing either one here would be drawing Pi's work again.
    messageRenderers: [],
    entryRenderers: [],
  },
  "loop-guard.ts": {
    events: ["input", "session_start", "session_tree", "tool_call", "turn_end"],
    tools: [],
    commands: [],
    flags: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "memory.ts": {
    // It has to see a session arrive, see each turn finish, see the agent go idle, see the harness about to throw
    // context away, and see the process stop. Those are the write points and the dream triggers, and none of them can
    // be inferred from the others. agent_start is here to cancel a pending dream rather than to record anything.
    events: ["session_start", "turn_end", "agent_start", "agent_settled", "session_before_compact", "session_shutdown"],
    tools: ["memory_search", "memory_dream"],
    commands: ["memory"],
    flags: [],
    // The dream instruction is a message the model reads. Nothing here is an entry renderer: the raw history lives in
    // Postgres, not in the session file, so there is no custom entry to draw.
    messageRenderers: ["memory:dream"],
    entryRenderers: [],
  },
  "queue-reload.ts": {
    // A settle hook is not optional here: a tool context has no `reload()`, so the tool records the request and
    // this handler dispatches the command that does. Without `agent_settled` the tool is a no-op.
    events: ["agent_settled"],
    tools: ["queue_reload"],
    commands: ["queue-reload"],
    flags: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "schedule.ts": {
    events: ["session_start", "session_info_changed", "session_shutdown"],
    tools: ["schedule_jobs"],
    commands: ["at", "cron", "every", "schedule"],
    flags: ["schedules-off", "schedule-name", "schedule-tz", "schedule-tick"],
    // Two render paths on purpose: the injected prompt (a message the model sees) and the audit line (an
    // entry only the transcript shows).
    messageRenderers: ["schedule-run"],
    entryRenderers: ["schedule"],
  },
  "searxng.ts": {
    events: [],
    // The whole point of this file is that it replaces the built-in tool of the same name.
    tools: ["web_search"],
    commands: [],
    flags: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "session-commands.ts": {
    events: [],
    tools: [],
    commands: ["continue", "clear"],
    flags: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "session-markers.ts": {
    events: [],
    tools: [],
    commands: ["comment", "score"],
    flags: [],
    messageRenderers: [],
    // The one string the analysis pass greps for in the session JSONL.
    entryRenderers: ["model-marker"],
  },
  "rooter-route.ts": {
    // Response headers are the only source of the backend binding; this extension must not register any
    // request, turn, or prompt hook that could alter provider behaviour.
    events: ["after_provider_response"],
    tools: [],
    commands: [],
    flags: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "turn-stats.ts": {
    // The row is written from a lifecycle context, so these are what it has to listen to in order to
    // time a provider call and name the model that answered it. agent_end rather than turn_end
    // because it is the sweep for a turn that ended without ever producing an answer.
    events: [
      "session_start",
      "session_tree",
      "turn_start",
      "before_provider_request",
      "after_provider_response",
      "provider_stream_event",
      "message_end",
      "turn_end",
      "agent_end",
    ],
    tools: [],
    commands: [],
    flags: [],
    messageRenderers: [],
    // A session entry, not a custom message: entries stay out of the model's context.
    entryRenderers: ["turn-stats"],
  },
  "background-compaction.ts": {
    // The swap is a `compaction` entry appended at a turn boundary (`turn_end`, `agent_before_settle`), where no other
    // compactor runs. `session_before_compact` is the fallback for wherever Pi compacts anyway: it hands Pi a ready job,
    // or races Pi's summary against one in flight (the last handler of that event wins, so a later pi-vcc still
    // overrides it, and `session_compact` records that). `context_with_system` and `before_provider_request` are
    // witnesses of the live request (the prefill has to match it byte for byte), `message_update` times the first token
    // after a swap, `message_end` reads the cache hit after it, `session_shutdown` aborts a job in flight.
    events: ["turn_end", "agent_before_settle", "session_before_compact", "context_with_system", "before_provider_request", "message_update", "message_end", "session_compact", "session_shutdown"],
    tools: [],
    commands: [],
    flags: [],
    shortcuts: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "context-prep.ts": {
    // Context edits can only be appended at a turn boundary, so the same two events as background-compaction; `/prep`
    // is the status, dry run and per-session switch.
    events: ["turn_end", "agent_before_settle"],
    tools: [],
    commands: ["prep"],
    flags: [],
    shortcuts: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "compaction-timing.ts": {
    // Both ends of the clock are needed: `session_before_compact` stamps the start (returning nothing, so whichever
    // extension actually produces the summary keeps doing it and the ordering between them does not matter),
    // `session_compact` reports the elapsed time next to the compaction output, and `session_compact_failed` clears
    // the stamp so a later success is not measured from a start that belonged to something else.
    events: ["session_before_compact", "session_compact", "session_compact_failed"],
    tools: [],
    commands: [],
    flags: [],
    shortcuts: [],
    messageRenderers: [],
    entryRenderers: [],
  },
  "plan.ts": {
    // The state is *not* in the prompt section any more, and this is the measurement behind that: the rendered block
    // sat inside the system prompt, so every goal or todo change made the next request bill 0 cached tokens - the
    // whole conversation re-prefilled (measured 2026-12-10, twice). The section is now a static pointer that never
    // changes, and the state travels as appended `plan` messages, which extend the prefix instead of splitting it.
    // That is what `session_compact` is for: Pi's summariser serialises only user/assistant/toolResult, so a `custom`
    // message is invisible to compaction and the plan is re-stated in full on the far side of one.
    // `session_shutdown` is the stamp, not a cleanup: it marks the plan as belonging to a session that is over so
    // the next session to list the directory cannot read a finished one's open steps as live instructions.
    events: ["session_start", "session_info_changed", "session_shutdown", "before_agent_start", "session_compact"],
    tools: ["todos"],
    // The aim used to have no model-facing door at all. Ed reversed that on 2026-12-12 so long-running agents can
    // aim themselves; it is `goal` on the `todos` tool now, and the precedence (set when none, replace your own with a
    // reason, never replace a human's) is enforced in `setGoalFromModel` rather than here, so a future branch in the
    // handler cannot bypass it. `/direction` stays human-only.
    commands: ["direction", "goal", "todo"],
    flags: [],
    shortcuts: ["shift+down"],
    messageRenderers: [],
    entryRenderers: [],
  },
  "tags.ts": {
    // Not bookkeeping for its own sake: the footer has to be rebuilt when the branch changes, because
    // tags are branch-relative and /tree and /resume move the branch out from under it.
    events: ["session_start", "session_tree"],
    tools: [],
    commands: ["tag"],
    flags: [],
    messageRenderers: [],
    // The one string the analysis pass greps for in the session JSONL.
    entryRenderers: ["tag"],
  },
} as const;

const FILES = Object.keys(EXPECTED);

/**
 * Where a file lives decides whether Pi loads it, and that is the whole difference between these two directories -
 * `pi.extensions` points at `./extensions` and nothing else, so a file moved to `parked/` stops reaching sessions
 * without anything having to remember to exclude it.
 */
const dirFor = (name: string): string => (PARKED.includes(name) ? PARKED_DIR : EXTENSIONS_DIR);

/**
 * Some extensions are inert unless they are configured, and "inert" is the behaviour worth pinning - test/memory.test.ts
 * asserts it. The packaging contract is about what an extension registers when it *is* configured, so those files are
 * loaded with a placeholder that configures them. No credentials here: this DSN points at a closed port.
 */
const LOAD_ENV: Record<string, Record<string, string>> = {
  "memory.ts": { PI_MEMORY_DSN: "postgres://packaging:packaging@127.0.0.1:1/packaging" },
  // A door URL that points at a closed port on the loopback, which is how a laptop would set it. Graphiti needs no
  // credential in-cluster, so there is nothing here that a Secret could have leaked.
  "graphiti.ts": { MEMORY_GRAPH_URL: "http://127.0.0.1:1", MEMORY_AGENT: "packaging-test" },
  // Off unless enabled; an agent dir that does not exist keeps a developer's own background-compaction.json out of it.
  "background-compaction.ts": { PI_ED_BACKGROUND_COMPACTION: "1", PI_CODING_AGENT_DIR: "/nonexistent/pi-ed-packaging" },
};

function loadModuleEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  // A developer's own herdr session sets these; the extensions here must not read them.
  delete env.HERDR_ENV;
  delete env.HERDR_SOCKET_PATH;
  delete env.HERDR_PANE_ID;
  // The same reasoning as the herdr keys: a developer's own agent pod exports these, and a packaging test that
  // inherits them is asserting that an extension registers its surface when it is configured by *somebody else's*
  // environment — which is not the contract being pinned. Graphiti in particular registers nothing without
  // MEMORY_GRAPH_URL, so an inherited URL would make the inert case invisible rather than tested.
  delete env.MEMORY_GRAPH_URL;
  delete env.MEMORY_AGENT;
  delete env.PI_MEMORY_DSN;
  for (const key of Object.keys(env)) if (key.startsWith("COGNEE_")) delete env[key];
  return env;
}

async function load(name: string): Promise<FakePi> {
  const previousEnv = loadModuleEnv();
  Object.assign(previousEnv, LOAD_ENV[name] ?? {});
  const restore = { ...process.env };
  process.env = previousEnv as NodeJS.ProcessEnv;
  vi.resetModules();
  try {
    const mod = await import(path.join(dirFor(name), name));
    const pi = createFakePi();
    expect(typeof mod.default, `${name} default export`).toBe("function");
    mod.default(pi as any);
    return pi;
  } finally {
    process.env = restore;
  }
}

describe("extensions directory", () => {
  it("contains exactly the files this suite knows about", () => {
    expect(readdirSync(EXTENSIONS_DIR).sort()).toEqual(FILES.filter((name) => !PARKED.includes(name)).sort());
  });

  it("agrees with the package-shape guard that CI runs", () => {
    // Two pinned lists of the same directory, one here and one in hack/check-package-shape.mjs, and the comment in that
    // file claimed they "agree by being read together". Nothing asserted it, so they drifted: adding an extension here
    // alone left CI's package-shape step failing on `unexpected ...` while this suite stayed green. The drift reached
    // master and cost a round trip through Woodpecker to notice.
    //
    // So the guard is run rather than re-implemented here. It is the thing CI actually gates on, and running it means
    // this suite fails for the same reason CI does instead of passing next to it.
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    let stdout = "";
    let verdict = "";
    try {
      stdout = execFileSync("node", ["./hack/check-package-shape.mjs"], { cwd: root, encoding: "utf8" });
    } catch (error: any) {
      verdict = String(error.stderr ?? error.message ?? "");
    }
    // The stderr carries the missing/unexpected names, so a failure here says which extension to reconcile.
    expect(verdict, `package-shape guard rejected the extensions directory: ${verdict.trim()}`).toBe("");
    expect(stdout).toMatch(/ok: \d+ extensions discovered/);
  });

  it("keeps the parked directory explainable even when it holds nothing", () => {
    // The directory is allowed to hold no code but never to hold no reasons: an unexplained `parked/` gets tidied
    // away, and with it the record of why an extension left the fleet and what it would take to bring it back.
    expect(readdirSync(PARKED_DIR).filter((name) => name.endsWith(".ts")).sort()).toEqual([...PARKED].sort());
    const why = readFileSync(path.join(PARKED_DIR, "README.md"), "utf8");
    expect(why).toContain("graphiti");
    expect(why).toContain("git mv");
  });

  it("holds no file that something else manages", () => {
    // ~/.pi/agent/extensions also holds integrations that other tools write and overwrite on update
    // (herdr's pi integration is one). Those belong to their own project: copying one here means the
    // next upstream install silently diverges from this repo, and "our copy" stops being true. The markers
    // below are how such a file announces itself.
    const managed = /installed by|managed by|@ts-nocheck|INTEGRATION_ID/i;
    for (const name of FILES) {
      const head = readFileSync(path.join(dirFor(name), name), "utf8").slice(0, 2000);
      expect(head.match(managed), name).toBeNull();
    }
  });

  for (const name of FILES) {
    describe(name, () => {
      let pi: FakePi;

      beforeEach(async () => {
        pi = await load(name);
      });

      it("registers the expected surface", () => {
        // Tools are checked as containment in both directions rather than strict equality, because a conditional
        // tool is present in one environment and absent in another and the surface must stay pinned either way.
        const registered = [...pi.tools.keys()].sort();
        for (const tool of EXPECTED[name].tools) expect(registered, `${name}: ${tool}`).toContain(tool);
        const allowed = new Set([...EXPECTED[name].tools, ...(EXPECTED[name].conditionalTools ?? [])]);
        expect(registered.filter((tool) => !allowed.has(tool)), `${name}: undeclared tool`).toEqual([]);
        expect([...pi.commands.keys()].sort()).toEqual([...EXPECTED[name].commands].sort());
        expect([...pi.flags.keys()].sort()).toEqual([...EXPECTED[name].flags].sort());
        expect([...pi.shortcuts.keys()].sort()).toEqual([...(EXPECTED[name].shortcuts ?? [])].sort());
        expect([...pi.messageRenderers.keys()].sort()).toEqual([...EXPECTED[name].messageRenderers].sort());
        expect([...pi.entryRenderers.keys()].sort()).toEqual([...EXPECTED[name].entryRenderers].sort());
        expect([...new Set(pi.lifecycleEvents)].sort()).toEqual([...EXPECTED[name].events].sort());
      });

      it("has a description and a handler for every command", () => {
        for (const [command, options] of pi.commands) {
          expect(typeof options.handler, `${name}: ${command} handler`).toBe("function");
          expect(options.description, `${name}: ${command} description`).toBeTruthy();
        }
      });

      it("has a complete tool definition for every tool", () => {
        for (const [tool, definition] of pi.tools) {
          expect(definition.label, `${name}: ${tool} label`).toBeTruthy();
          expect(definition.description, `${name}: ${tool} description`).toBeTruthy();
          expect(definition.parameters, `${name}: ${tool} parameters`).toBeDefined();
          expect(typeof definition.execute, `${name}: ${tool} execute`).toBe("function");
        }
      });

      it("only registers events that exist in Pi's lifecycle", () => {
        // Not a copy of the upstream list: a typo'd event name is accepted by Pi and silently never
        // fires, which is the failure worth catching here.
        const known = new Set([
          "session_start",
          "session_info_changed",
          "session_before_switch",
          "session_before_fork",
          "session_before_compact",
          "session_compact",
          "session_compact_failed",
          "session_shutdown",
          "session_tree",
          "session_before_tree",
          "input",
          "agent_start",
          "agent_before_settle",
          "agent_settled",
          "agent_end",
          "before_agent_start",
          "turn_start",
          "turn_end",
          "tool_call",
          "tool_result",
          "tool_execution_start",
          "tool_execution_update",
          "tool_execution_end",
          "message_start",
          "message_update",
          "message_end",
          "context",
          // Verified against the installed pi rather than assumed: `transformContext` in dist/core/sdk.js hands every
          // LLM call to `emitContext`, which dispatches `context_with_system` after the plain `context` handlers, with
          // the finished transcript including the system prompt at index 0.
          "context_with_system",
          "user_bash",
          "ui_prompt_start",
          "cache_warming_decision",
          "model_select",
          // Verified against the installed pi-coding-agent rather than assumed: `ui_prompt_start` is dispatched from
          // the extension runner's own emitUIPromptEvent (dist/core/extensions/runner.js) and typed in
          // dist/core/extensions/types.d.ts; `cache_warming_decision` is emitted by the cache warmer
          // (dist/core/cache-warmer.js) through `this.decide(...)`, and an extension returning { action: "stop" } is
          // honoured as "stopped by extension". Both are dispatched to extension handlers, which is the bar this list
          // exists to hold.
          // The provider-facing events. They are the only place a client can see response headers, and
          // the only honest way to time a call and hear which model a stream actually used.
          "before_provider_request",
          // Verified against the installed pi rather than assumed: typed as its own overload in
          // dist/core/extensions/types.d.ts (`headers: ProviderHeaders`) and dispatched from sdk.js, where
          // `transformHeaders` hands the composed request headers to `emitBeforeProviderHeaders` for every request
          // built through `buildRequestOptions` - including the one the cache warmer reuses.
          "before_provider_headers",
          "after_provider_response",
          "provider_stream_event",
        ]);
        for (const event of new Set(pi.lifecycleEvents)) {
          expect(known.has(event), `${name}: unknown event "${event}"`).toBe(true);
        }
      });
    });
  }
});

describe("harness", () => {
  it("labels theme fragments so renderer tests can see which colour produced them", () => {
    expect(fakeTheme.fg("accent", "x") + fakeTheme.bold("y")).toBe("[accent]x[/accent]*y*");
  });

  it("reads real pi-tui Text/Box trees", () => {
    // The extensions render with the real Text/Box classes, so painted() has to work against them
    // rather than against a stub of the thing being rendered.
    expect(painted(new RealText("hello", 0, 0))).toBe("hello");
  });
});

describe("ci shape", () => {
  // 2026-11-08: four pi-ed pipelines in a row died with exit 134 and `Ineffective mark-compacts near heap limit`
  // while every home-ops pipeline passed. No test was broken. Woodpecker's kubernetes backend sized the step pod at
  // cpu 1 / 512Mi, os.cpus() inside that pod reported the host node's cores, vitest forked per host core, and the
  // suite's measured peak (~650 MB of vitest main + forks + the npm wrapper) walked straight through the limit. An
  // OOM and a failing test look identical from a badge, so the two decisions that fixed it are pinned here rather
  // than left as configuration someone can tidy away.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  it("pins the worker count instead of letting it follow the host's cores", () => {
    const config = readFileSync(path.join(root, "vitest.config.ts"), "utf8");
    expect(config).toMatch(/maxWorkers:\s*\d+/);
    expect(config, "os.cpus() reports the node a CI pod landed on, not the quota that pod is limited to").not.toMatch(/maxWorkers:[^\n]*os\.cpus\(/);
  });

  it("gives the test step a pod big enough for the suite it runs", () => {
    const ci = readFileSync(path.join(root, ".woodpecker", "ci.yaml"), "utf8");
    const testStep = ci.slice(ci.indexOf("- name: test"), ci.indexOf("- name: package-shape"));
    expect(testStep, "the k8s backend only takes resources under backend_options.kubernetes").toContain("backend_options:");
    // Comments are stripped before matching rather than excluded by the pattern. A key and its value being separated
    // by an explanation is normal YAML and the thing this repository is made of; a guard that forbids it would punish
    // documentation, which is a worse outcome than a slightly looser match.
    const declarations = testStep.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
    const limit = /limits:\s*memory:\s*(\d+)Mi/.exec(declarations);
    expect(limit, "a step whose memory limit is inherited from a backend default is a step that fails as an OOM").toBeTruthy();
    // Measured peak with maxWorkers 2 is ~390 MB; the pod limit also has to cover the heap caps the step hands out.
    expect(Number(limit![1]), "measured peak RSS of the test step is ~390 MB at node 22, with two 768 MB heap caps").toBeGreaterThanOrEqual(1024);
  });
});
