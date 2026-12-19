/**
 * Background compaction is only worth anything if two things hold, and these tests pin both:
 *
 *   - the policy never makes a session worse: every case it cannot vouch for (not ready, another branch, a compaction
 *     since, another model, too big) returns nothing and leaves Pi to compact as it always did;
 *   - what was prefilled is what Pi sends after the swap, message for message. The fixture below renders both sides
 *     through the real openai-completions provider and Pi's real projection: the prefill from the job, and the first
 *     request after the compaction entry the swap appended. A cache hit needs the second to start with the first.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildSessionProjection, compact as realCompact, convertToLlm } from "@earendil-works/pi-coding-agent";

/** compaction-summary-guard calls Pi's compact() directly; the order tests give it a summary of its own. */
const guardCompact = vi.hoisted(() => ({ impl: undefined as undefined | ((...args: any[]) => unknown) }));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  return { ...actual, compact: (...args: any[]) => (guardCompact.impl ? guardCompact.impl(...args) : actual.compact(...args)) };
});
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { createFakePi } from "./harness.ts";
import { createBackgroundCompaction } from "../extensions/background-compaction.ts";
import {
  JOB_EVENT,
  acquireSlot,
  carryHookFileLists,
  classifyReading,
  cutAtLastUserTurn,
  resolveRetrySettings,
  decisionTokens,
  shouldHold,
  staleReason,
  failureReason,
  jobEvent,
  swapBlockerCode,
  warmBlockerCode,
  defaultConfig,
  describeDifference,
  firstDifference,
  hasImage,
  isRooterModel,
  loadConfig,
  newJob,
  prefillBody,
  releaseSlot,
  resolveCompactionSettings,
  servesModel,
  shouldStart,
  swapDecision,
  thresholds,
  transition,
  withLiveSystemMessage,
  WARM_HEADER,
  messageSnippet,
  pushLine,
  splitSummaryPrompt,
  summaryPromptText,
  topUpDue,
  warmBlocker,
  warmInstruction,
  warmSummaryBody,
  type BackgroundCompactionConfig,
  type Job,
} from "../lib/background-compaction.ts";

let dirs: string[] = [];
// pi-ed's compaction experiments are on by default (and vitest.config says so too); here they mean "the summary guard
// answers session_before_compact too", which only the tests about that ask for.
beforeEach(() => {
  process.env.PI_ED_COMPACTION_EXPERIMENTS = "0";
  guardCompact.impl = undefined;
});
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  delete process.env.PI_CODING_AGENT_DIR;
});
const tempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-ed-bgc-"));
  dirs.push(dir);
  return dir;
};

const config = (overrides: Partial<BackgroundCompactionConfig> = {}): BackgroundCompactionConfig => ({ ...defaultConfig({}), enabled: true, modelBaseUrls: ["http://main/v1"], ...overrides });

describe("config and thresholds", () => {
  it("is off unless something turns it on, and the env switch beats the files", () => {
    const home = tempDir();
    expect(loadConfig(home, { PI_CODING_AGENT_DIR: home }).enabled).toBe(false);
    writeFileSync(path.join(home, "background-compaction.json"), JSON.stringify({ enabled: true, startPercent: 50, mainUrl: "http://m:1/" }));
    const on = loadConfig(home, { PI_CODING_AGENT_DIR: home });
    expect(on).toMatchObject({ enabled: true, startPercent: 50, mainUrl: "http://m:1", modelBaseUrls: ["http://m:1/v1"] });
    expect(loadConfig(home, { PI_CODING_AGENT_DIR: home, PI_ED_BACKGROUND_COMPACTION: "0" }).enabled).toBe(false);
  });

  it("only treats the rooter provider as eligible, regardless of baseUrl", () => {
    expect(isRooterModel({ provider: "rooter" })).toBe(true);
    expect(isRooterModel({ provider: "openrouter" })).toBe(false);
    expect(isRooterModel({ provider: "strata" })).toBe(false);
    expect(isRooterModel(undefined)).toBe(false);
    expect(servesModel(config({ modelBaseUrls: ["http://main/v1"] }), "http://main/v1")).toBe(true);
  });

  it("resolves Pi's compaction settings with model overrides winning", () => {
    const settings = resolveCompactionSettings(
      [{ compaction: { reserveTokens: 20000, modelOverrides: { "strata/q": { keepRecentTokens: 5000 } } } }, { compaction: { reserveTokens: 30000 } }],
      "strata/q",
    );
    expect(settings).toEqual({ enabled: true, reserveTokens: 30000, keepRecentTokens: 5000 });
  });

  it("starts at 70% of the window by default, never later than 80% of Pi's threshold, and swaps a margin before Pi", () => {
    expect(thresholds(config(), 131072, 16384)).toEqual({ pi: 114688, start: 91750, swap: 112640 });
    // A low Pi threshold pulls the start down with it.
    expect(thresholds(config(), 131072, 100000).start).toBe(Math.floor(31072 * 0.8));
    expect(thresholds(config({ startTokens: 5000 }), 131072, 100000).start).toBe(5000);
  });
});

describe("state machine and policy", () => {
  const t = { pi: 10000, start: 6000, swap: 9000 };
  const job = (patch: Partial<Job> = {}): Job =>
    Object.assign(newJob({ id: "1", epoch: "root", pathIds: ["a", "b", "c"], firstKeptEntryId: "b", tokensAtStart: 6500, model: "strata/q", thinkingLevel: "high" }), patch);

  it("only moves along the pipeline", () => {
    const j = job();
    transition(j, "summarizing");
    expect(() => transition(j, "ready")).toThrow(/summarizing -> ready/);
    transition(j, "prefilling");
    transition(j, "pushing");
    transition(j, "ready");
    transition(j, "swapped");
    transition(j, "verified");
    expect(j.history.map((h) => h.state)).toEqual(["queued", "summarizing", "prefilling", "pushing", "ready", "swapped", "verified"]);
  });

  it("starts once per epoch, between the start and swap thresholds", () => {
    expect(shouldStart({ job: undefined, epoch: "root", tokens: 5999, thresholds: t })).toBe(false);
    expect(shouldStart({ job: undefined, epoch: "root", tokens: 6000, thresholds: t })).toBe(true);
    expect(shouldStart({ job: undefined, epoch: "root", tokens: 9000, thresholds: t })).toBe(false);
    expect(shouldStart({ job: job(), epoch: "root", tokens: 7000, thresholds: t })).toBe(false); // in flight
    expect(shouldStart({ job: job({ state: "failed" }), epoch: "root", tokens: 7000, thresholds: t })).toBe(false); // not retried
    expect(shouldStart({ job: job({ state: "failed" }), epoch: "c9", tokens: 7000, thresholds: t })).toBe(true); // Pi compacted since
    expect(shouldStart({ job: job({ state: "swapped" }), epoch: "c9", tokens: 7000, thresholds: t })).toBe(true);
    // A skipped job may be followed on the same epoch; the extension waits for the cut to move.
    expect(shouldStart({ job: job({ state: "skipped" }), epoch: "root", tokens: 7000, thresholds: t })).toBe(true);
  });

  it("reports a skipped job as not ready, with its reason", () => {
    const base = { config: { useSummaryWithoutState: true }, branchIds: ["a", "b", "c"], epoch: "root", model: "strata/q", thinkingLevel: "high", tokens: 9100, thresholds: t };
    const skipped = transition(job(), "skipped", { skipReason: "image", error: "an image in the kept messages" });
    expect(swapDecision({ ...base, job: skipped })).toEqual({ swap: false, reason: "not-ready (image)" });
  });

  it("finds images in rendered messages", () => {
    expect(hasImage([{ role: "user", content: "text" }, { role: "user", content: [{ type: "text", text: "x" }] }])).toBe(false);
    expect(hasImage([{ role: "user", content: [{ type: "text", text: "x" }, { type: "image_url", image_url: { url: "data:" } }] }])).toBe(true);
    expect(hasImage([{ role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }] }])).toBe(true);
    expect(hasImage([{ role: "user", content: "x", images: ["b64"] }])).toBe(true);
  });

  it("swaps only a ready job on the same branch, epoch, model and thinking level", () => {
    const base = { config: { useSummaryWithoutState: false }, branchIds: ["a", "b", "c", "d"], epoch: "root", model: "strata/q", thinkingLevel: "high", tokens: 9100, thresholds: t };
    const ready = job({ state: "ready", summary: "s", prefillTokens: 3000, unprefilledTokens: 0 });
    expect(swapDecision({ ...base, job: ready })).toEqual({ swap: true });
    expect(swapDecision({ ...base, job: ready, tokens: 8999 })).toMatchObject({ swap: false, quiet: true });
    expect(swapDecision({ ...base, job: job({ state: "pushing", summary: "s" }) })).toMatchObject({ swap: false, reason: "not-ready (pushing)" });
    expect(swapDecision({ ...base, job: ready, branchIds: ["a", "x", "c", "d"] })).toMatchObject({ reason: "branch-changed" });
    expect(swapDecision({ ...base, job: ready, epoch: "c2" })).toMatchObject({ reason: "compacted-since" });
    expect(swapDecision({ ...base, job: ready, model: "strata/other" }).swap).toBe(false);
    expect(swapDecision({ ...base, job: ready, thinkingLevel: "off" }).swap).toBe(false);
    // 3000 prefilled + 9000 added since the start is still past the swap line.
    expect(swapDecision({ ...base, job: ready, tokens: 15500 })).toMatchObject({ reason: expect.stringMatching(/^still-too-big/) });
    // A summary without its state is used only when asked for.
    const summaryOnly = job({ state: "pushing", summary: "s" });
    expect(swapDecision({ ...base, config: { useSummaryWithoutState: true }, job: summaryOnly })).toEqual({ swap: true });
  });

  it("cuts the compacted context at its last user turn", () => {
    const messages = [{ role: "system" }, { role: "user" }, { role: "assistant" }, { role: "user" }, { role: "assistant" }, { role: "tool" }];
    expect(cutAtLastUserTurn(messages)).toHaveLength(4);
    expect(cutAtLastUserTurn([{ role: "system" }, { role: "assistant" }])).toBeUndefined();
  });

  it("compares message lists by value and drops only the streaming fields from the prefill", () => {
    expect(firstDifference([{ a: 1 }], [{ a: 1 }, { b: 2 }])).toBe(-1);
    expect(firstDifference([{ a: 1 }, { b: 2 }], [{ a: 1 }, { b: 3 }])).toBe(1);
    expect(prefillBody({ model: "q", stream: true, stream_options: {}, tools: [1], reasoning_effort: "high", messages: [0] }, [9])).toEqual({ model: "q", tools: [1], reasoning_effort: "high", messages: [9] });
  });

  it("leads with the live system message, and only replaces a system message with a system message", () => {
    const rendered = [{ role: "system", content: "transcript order" }, { role: "user", content: "u" }];
    expect(withLiveSystemMessage(rendered, [{ role: "system", content: "forced" }, { role: "user", content: "old" }])).toEqual([{ role: "system", content: "forced" }, { role: "user", content: "u" }]);
    expect(withLiveSystemMessage(rendered, [{ role: "user", content: "no system prompt" }])).toEqual(rendered);
    expect(withLiveSystemMessage(rendered, undefined)).toEqual(rendered);
    expect(withLiveSystemMessage([{ role: "user", content: "u" }], [{ role: "system", content: "s" }])).toEqual([{ role: "user", content: "u" }]);
  });

  it("describes where two messages first differ", () => {
    const line = describeDifference({ content: "abcdef" }, { content: "abcXef" }, 3);
    expect(line).toBe(`expected 20 chars, actual 20 chars, first difference at 15: expected "abcdef" actual "abcXef"`);
  });

  it("hands out at most maxConcurrent slots across processes, and takes over a dead owner's", () => {
    const dir = tempDir();
    const first = acquireSlot(dir, 1, 101, () => true);
    expect(first).toBeTruthy();
    expect(acquireSlot(dir, 1, 102, () => true)).toBeUndefined();
    expect(acquireSlot(dir, 1, 102, (pid) => pid !== 101)).toBeTruthy();
    releaseSlot(first);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The fixture: a real branch, Pi's real prepareCompaction and projection, the real openai-completions provider.

const MODEL = {
  id: "Qwen4-35B-A3B-UD-Q3_K_XL",
  name: "Qwen4",
  api: "openai-completions",
  provider: "rooter",
  baseUrl: "http://main/v1",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 20000,
  maxTokens: 4096,
};
const SYSTEM = { role: "system", content: "You are a coding agent.", timestamp: 1 };
const TOOLS = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } }];

let nextId = 0;
function entry(message: Record<string, unknown>, parent: string | null): Record<string, any> {
  const id = `e${++nextId}`;
  return { type: "message", id, parentId: parent, timestamp: new Date(1_800_000_000_000 + nextId * 1000).toISOString(), message: { timestamp: 1_800_000_000_000 + nextId, ...message } };
}
/** One user request answered with a thinking assistant turn, a tool call and its result, then a final answer. */
function exchange(parent: string | null, n: number, words: number): Array<Record<string, any>> {
  const text = `${"lorem ipsum ".repeat(words)}${n}`;
  const user = entry({ role: "user", content: [{ type: "text", text: `request ${n}: ${text}` }] }, parent);
  const call = entry(
    { role: "assistant", api: "openai-completions", provider: "rooter", model: MODEL.id, stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, content: [{ type: "thinking", thinking: `thinking about ${n}` }, { type: "toolCall", id: `call${n}`, name: "read", arguments: { path: `f${n}.ts` } }] },
    user.id,
  );
  const result = entry({ role: "toolResult", toolCallId: `call${n}`, toolName: "read", isError: false, content: [{ type: "text", text: `contents of f${n}: ${text}` }] }, call.id);
  const answer = entry(
    { role: "assistant", api: "openai-completions", provider: "rooter", model: MODEL.id, stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, content: [{ type: "thinking", thinking: `done ${n}` }, { type: "text", text: `answer ${n}` }] },
    result.id,
  );
  return [user, call, result, answer];
}

/** A screenshot from a tool, on the tool result of exchange `n` (entries are user, call, result, answer). */
function withImage(branch: Array<Record<string, any>>, n: number): Array<Record<string, any>> {
  return branch.map((e, i) =>
    i === (n - 1) * 4 + 2 ? { ...e, message: { ...e.message, content: [...e.message.content, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }] } } : e,
  );
}

/** What the session's provider sends for this branch: the system message, then Pi's projection, rendered. */
async function renderBranch(branch: Array<Record<string, any>>, system: Record<string, unknown> = SYSTEM): Promise<Record<string, any>> {
  let payload: Record<string, any> | undefined;
  const stream = streamSimple(MODEL as never, { messages: [{ ...system, toolsAdded: TOOLS }, ...convertToLlm(buildSessionProjection(branch as never).messages)] } as never, {
    reasoning: "high",
    apiKey: "k",
    onPayload: (built: unknown) => {
      payload = JSON.parse(JSON.stringify(built));
      throw new Error("render only");
    },
  } as never);
  try {
    for await (const _ of stream) {
      // drain
    }
  } catch {
    // the render-only throw
  }
  return payload!;
}

async function loadRealPrepare() {
  const file = path.resolve("node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js");
  return ((await import(file)) as { prepareCompaction: (entries: unknown[], settings: unknown) => any }).prepareCompaction;
}

/**
 * `forcedSystem`: what a `before_agent_start` handler returning `systemPrompt` does (pi-team-room). Pi projects that
 * text onto the request after the context handlers, so `context_with_system` still sees the transcript's structured
 * system message while the provider sends the forced one.
 */
/** `options.server`: answers a request before the default fakes do (return undefined to fall through); `options.realCompact`:
 * Pi's own `compact()` (it then sends its summarisation requests through the stream function the warm path passes). */
async function setUpFixture(
  overrides: Partial<BackgroundCompactionConfig> = {},
  forcedSystem?: string,
  options: {
    server?: (url: string, body: any) => Promise<unknown> | unknown;
    realCompact?: boolean;
    /** Pi's own summary in the race: a fake, or "real" for Pi's own compact() over the registry's stream function. */
    piCompact?: ((prep: any, signal: AbortSignal) => Promise<unknown>) | "real";
    /** The model registry's streamSimple (the runtime's), for the race's real compact(). */
    registryStream?: (model: any, context: any, options: any) => unknown;
    /** The session's model (a custom provider such as rooter/auto). */
    model?: Record<string, unknown>;
    settings?: Record<string, unknown>;
    /** Load compaction-summary-guard into the same Pi, before or after this extension. */
    guard?: "before" | "after";
  } = {},
) {
  const home = tempDir();
  process.env.PI_CODING_AGENT_DIR = home;
  mkdirSync(path.join(home, ".pi"), { recursive: true });
  // Pi compacts at 20000 - 8000 = 12000 tokens and keeps ~1500 recent ones.
  writeFileSync(path.join(home, "settings.json"), JSON.stringify({ compaction: { reserveTokens: 8000, keepRecentTokens: 1500 }, ...options.settings }));
  const cfg = config({ startTokens: 6000, swapMarginTokens: 1000, logFile: path.join(home, "bgc.log"), eventSink: path.join(home, "container.log"), ...overrides });

  const fakeSummary = (prep: any) => ({ summary: "## Goal\nKeep going.\n", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore, details: { readFiles: [], modifiedFiles: [] } });
  const prefills: Array<Record<string, any>> = [];
  const pushes: Array<Record<string, any>> = [];
  const compacts: unknown[] = [];
  /** Pi's own summary, as session_before_compact writes it for the race: (preparation, its signal). */
  const piCompacts: Array<{ prep: any; signal: AbortSignal; args: any[] }> = [];
  const parked = { id: "st1", tokens: 4321 };
  let releasePush: () => void = () => {};
  const pushGate = new Promise<void>((resolve) => (releasePush = resolve));
  const pi = createFakePi();
  const guard = options.guard ? (await import("../extensions/compaction-summary-guard.ts")).default : undefined;
  if (options.guard === "before") guard!(pi as never);
  createBackgroundCompaction({
    config: cfg,
    prepareCompaction: await loadRealPrepare(),
    compact: (async (prep: any, ...rest: any[]) => {
      // Pi's own summary (the race in session_before_compact) goes to the session's model; the job's to the compactor.
      if (rest[0]?.baseUrl === MODEL.baseUrl) {
        piCompacts.push({ prep, signal: rest[4], args: rest });
        if (options.piCompact === "real") return (realCompact as any)(prep, ...rest);
        return options.piCompact ? options.piCompact(prep, rest[4]) : { ...fakeSummary(prep), summary: "## Goal\nPi's own.\n" };
      }
      compacts.push(prep);
      // Pi's own compact() when the warm path hands it a stream function; the cold path (no stream function) would
      // reach a real server, so it gets the fake.
      return options.realCompact && rest[6] ? (realCompact as any)(prep, ...rest) : fakeSummary(prep);
    }) as never,
    postJson: async (url, _key, body, signal) => {
      const answer = await options.server?.(url, body);
      if (answer !== undefined) return answer as Record<string, any>;
      if (url.endsWith("/v1/state/prefill")) {
        prefills.push(body as Record<string, any>);
        return parked;
      }
      pushes.push({ url, body, signal });
      await pushGate;
      return { imported: true };
    },
    getJson: async (url) => (url.endsWith("/v1/models") ? { data: [{ id: MODEL.id }] } : { states: [parked] }),
    slotDir: path.join(home, "slots"),
    slotPollMs: 5,
    waitPollMs: 5,
  })(pi as never);
  if (options.guard === "after") guard!(pi as never);

  let branch: Array<Record<string, any>> = [];
  let tokens = 0;
  const ctx: Record<string, any> = {
    cwd: home,
    model: options.model ?? MODEL,
    thinkingLevel: "high",
    ui: { notify: () => {} },
    getContextUsage: () => ({ tokens, contextWindow: MODEL.contextWindow, percent: (tokens / MODEL.contextWindow) * 100 }),
    sessionManager: { getBranch: () => branch, getSessionId: () => "sess-1234" },
    modelRegistry: {
      streamSimple: (model: unknown, context: unknown, streamOptions: unknown) =>
        options.registryStream?.(model, context, streamOptions) ?? streamSimple(model as never, context as never, streamOptions as never),
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: {} }),
    },
  };
  const fire = async (event: string, payload: Record<string, any>) => {
    const results = [];
    for (const handler of pi.handlersFor(event)) results.push(await handler(payload, ctx));
    // Pi keeps the last answer (ExtensionRunner.emit); every other event here has one answering handler.
    return results.filter((r) => r !== undefined).at(-1);
  };
  /** A provider request as the agent makes it: both witness hooks, from the branch as it stands. */
  const request = async () => {
    const payload = await renderBranch(branch, forcedSystem === undefined ? SYSTEM : { ...SYSTEM, content: forcedSystem });
    await fire("context_with_system", { messages: [{ ...SYSTEM, toolsAdded: TOOLS }] });
    await fire("before_provider_request", { payload });
    return payload;
  };
  const turnEnd = (at: number) => {
    tokens = at;
    return fire("turn_end", { outcome: "completed", entries: [], continue: false });
  };
  const logLines = () => {
    try {
      return readFileSync(cfg.logFile, "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  const waitForLog = async (pattern: RegExp) => {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      if (logLines().some((line) => pattern.test(line))) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`no log line matching ${pattern}:\n${logLines().join("\n")}`);
  };
  /** The `bc_job` events, as the container log got them. */
  const events = (): Array<Record<string, any>> => {
    try {
      return readFileSync(cfg.eventSink, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const waitForEvent = async (): Promise<Record<string, any>> => {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      if (events().length) return events()[0]!;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`no bc_job event:\n${logLines().join("\n")}`);
  };
  const extend = (n: number, words: number) => {
    branch = [...branch, ...exchange(branch.at(-1)?.id ?? null, n, words)];
  };
  /** Exchange `n` up to its tool result: the branch as it stands at the turn_end of a tool call, mid-loop. */
  const extendToToolResult = (n: number, words: number) => {
    branch = [...branch, ...exchange(branch.at(-1)?.id ?? null, n, words).slice(0, 3)];
  };
  const prepare = await loadRealPrepare();
  /** Pi's threshold compaction starting: session_before_compact as `_runAutoCompaction` emits it, at `at` tokens. */
  const piCompaction = (at: number, signal: AbortSignal = new AbortController().signal) => {
    tokens = at;
    return fire("session_before_compact", { reason: "threshold", preparation: prepare(branch, { enabled: true, reserveTokens: 8000, keepRecentTokens: 1500 }), branchEntries: branch, willRetry: false, signal });
  };
  return { fire, request, turnEnd, piCompaction, waitForLog, logLines, events, waitForEvent, extend, extendToToolResult, prefills, pushes, compacts, piCompacts, releasePush, getBranch: () => branch, setBranch: (b: typeof branch) => (branch = b) };
}

describe("background compaction, end to end against Pi's own projection and provider", () => {
  it("never starts for a non-rooter model, even when its baseUrl is listed", async () => {
    const f = await setUpFixture({}, undefined, {
      model: { ...MODEL, provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214", baseUrl: MODEL.baseUrl },
    });
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    expect(await f.turnEnd(7000)).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.logLines()).toEqual([]);
    expect(f.compacts).toHaveLength(0);
    expect(f.prefills).toHaveLength(0);
  });

  it("prefills exactly the messages the first request after the swap starts with", async () => {
    const f = await setUpFixture();
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    const live = await f.request();
    await f.turnEnd(7000);
    await f.waitForLog(/job 1 pushing/);
    f.releasePush();
    await f.waitForLog(/job 1 ready/);

    const body = f.prefills[0]!;
    // The live request's own render fields, and nothing that asks for a reply.
    expect(body.tools).toEqual(live.tools);
    expect(body.reasoning_effort ?? null).toEqual(live.reasoning_effort ?? null);
    expect(body.chat_template_kwargs ?? null).toEqual(live.chat_template_kwargs ?? null);
    expect(body.stream).toBeUndefined();
    expect(body.messages.at(-1).role).toBe("user");
    expect(body.messages.length, "kept turns are prefilled, not only the system message and summary").toBeGreaterThan(3);
    expect(f.pushes[0]).toMatchObject({ url: expect.stringContaining("/v1/state/st1/push"), body: { to: "http://192.168.11.128:8088" } });

    // The session keeps working while the job ran: two more exchanges, then the turn that reaches the swap line.
    f.extend(7, 150);
    f.extend(8, 150);
    await f.request();
    const result = await f.turnEnd(11500);
    const draft = result?.entries?.at(-1);
    expect(draft).toMatchObject({ type: "compaction", summary: "## Goal\nKeep going.\n" });

    // Pi appends the draft; its next request must start with what was prefilled.
    const branch = f.getBranch();
    f.setBranch([...branch, { ...draft, id: "c1", parentId: branch.at(-1)!.id, timestamp: new Date().toISOString(), tokensBefore: 11500 }]);
    f.extend(9, 10);
    const after = await f.request();
    expect(firstDifference(body.messages, after.messages)).toBe(-1);
    expect(after.messages.length).toBeGreaterThan(body.messages.length);
    await f.waitForLog(/first request after the swap starts with the \d+ prefilled messages, byte for byte/);

    await f.fire("message_end", { message: { role: "assistant", usage: { input: 300, cacheRead: 4321, cacheWrite: 0 } } });
    await f.waitForLog(/4321 of 4621 prompt tokens came from cache; 4321 tokens were prefilled/);
    await f.waitForLog(/job 1 verified/);
  });

  it("prefills the live system message when a before_agent_start handler forces the prompt", async () => {
    const forced = `${SYSTEM.content}\n\n## Shared team room\nUse team_room only for meaningful updates.`;
    const f = await setUpFixture({}, forced);
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    const live = await f.request();
    await f.turnEnd(7000);
    await f.waitForLog(/job 1 pushing/);
    f.releasePush();
    await f.waitForLog(/job 1 ready/);

    const body = f.prefills[0]!;
    expect(body.messages[0]).toEqual(live.messages[0]);
    expect(body.messages[0].content).toContain("## Shared team room");
    await f.waitForLog(/job 1: the rendered system message differs from the live one; prefilling with the live one/);
    await f.waitForLog(/job 1: system message, rendered vs live: expected \d+ chars, actual \d+ chars, first difference at \d+: .*Shared team room/);
    expect(f.logLines().some((line) => /the prefill does not start with the live system message/.test(line))).toBe(false);

    f.extend(7, 150);
    await f.request();
    const draft = (await f.turnEnd(11500))?.entries?.at(-1);
    expect(draft).toMatchObject({ type: "compaction" });
    const branch = f.getBranch();
    f.setBranch([...branch, { ...draft, id: "c1", parentId: branch.at(-1)!.id, timestamp: new Date().toISOString(), tokensBefore: 11500 }]);
    f.extend(8, 10);
    const after = await f.request();
    expect(firstDifference(body.messages, after.messages)).toBe(-1);
    await f.waitForLog(/first request after the swap starts with the \d+ prefilled messages, byte for byte/);
  });

  it("logs where message 0 differs when the request after the swap does not start with the prefill", async () => {
    const f = await setUpFixture({}, "forced prompt v1");
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7000);
    await f.waitForLog(/job 1 pushing/);
    f.releasePush();
    await f.waitForLog(/job 1 ready/);
    f.extend(7, 150);
    await f.request();
    const draft = (await f.turnEnd(11500))?.entries?.at(-1);
    const branch = f.getBranch();
    f.setBranch([...branch, { ...draft, id: "c1", parentId: branch.at(-1)!.id, timestamp: new Date().toISOString(), tokensBefore: 11500 }]);
    f.extend(8, 10);
    // The prompt changed between the job's snapshot and the swap: a genuinely volatile system prompt.
    const payload = await renderBranch(f.getBranch(), { ...SYSTEM, content: "forced prompt v2" });
    await f.fire("before_provider_request", { payload });
    await f.waitForLog(/job 1: MISMATCH after the swap: message 0 differs/);
    await f.waitForLog(/job 1: message 0, prefilled vs sent: expected \d+ chars, actual \d+ chars, first difference at \d+: .*forced prompt v1.*forced prompt v2/);
  });

  it("falls back to Pi's compaction when the job is not ready at the swap line", async () => {
    const f = await setUpFixture();
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7000);
    await f.waitForLog(/job 1 pushing/); // the push hangs: a slow Wi-Fi link
    f.extend(7, 150);
    expect(await f.turnEnd(11500)).toBeUndefined();
    await f.waitForLog(/not swapping at 11500 tokens: not-ready \(pushing\); Pi compacts as usual/);
    await f.fire("session_compact", { reason: "threshold", compactionEntry: { id: "pi1" } });
    await f.waitForLog(/job 1 discarded.*Pi compacted first \(threshold\)/);
  });

  it("does not swap onto a branch the job was not built from", async () => {
    const f = await setUpFixture();
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7000);
    f.releasePush();
    await f.waitForLog(/job 1 ready/);
    // /tree back two exchanges and continue elsewhere.
    f.setBranch(f.getBranch().slice(0, 16));
    f.extend(70, 150);
    expect(await f.turnEnd(11500)).toBeUndefined();
    await f.waitForLog(/branch-changed/);
  });

  it("skips a job whose kept messages hold an image, without summarising, until the cut moves", async () => {
    const f = await setUpFixture();
    for (let n = 1; n <= 5; n++) f.extend(n, 150);
    f.extend(6, 10); // short enough to be kept whole
    f.setBranch(withImage(f.getBranch(), 6));
    await f.request();
    await f.turnEnd(7000);
    await f.waitForLog(/job 1 skipped: an image in the kept messages \(RustingStrata can't prefill images into a state\); Pi compacts as usual/);
    expect(f.compacts).toHaveLength(0);
    expect(f.prefills).toHaveLength(0);

    // Same cut next turn: no new job.
    await f.turnEnd(7100);
    await f.waitForLog(/not starting: the cut from entry \S+ still keeps an image \(job 1 skipped\)/);
    expect(f.logLines().some((line) => /job 2 /.test(line))).toBe(false);

    // At the swap line the reason is the image, not a failure.
    expect(await f.turnEnd(11500)).toBeUndefined();
    await f.waitForLog(/not swapping at 11500 tokens: not-ready \(image\); Pi compacts as usual/);

    // Enough new turns move the cut past the image: a new job runs.
    for (let n = 7; n <= 10; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7200);
    await f.waitForLog(/job 2 pushing/);
    expect(f.compacts).toHaveLength(1);
  });

  it("proceeds when the only image is in the part being summarised", async () => {
    const f = await setUpFixture();
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    f.setBranch(withImage(f.getBranch(), 1));
    await f.request();
    await f.turnEnd(7000);
    await f.waitForLog(/job 1 pushing/);
    expect(f.compacts).toHaveLength(1);
    expect(hasImage(f.prefills[0]!.messages)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The warm summary and the top-up.

const MAIN = "http://192.168.11.128:8088";
const COMPACTOR = "http://192.168.137.111:8088";

describe("warm summary and top-up helpers", () => {
  it("knows Pi's two summarisation prompt shapes, taken from Pi's own compact()", async () => {
    // Pi's real compact(), with a stream function that records what it was asked and answers like a model.
    const prompts: string[] = [];
    const streamFn = async (_model: unknown, context: any) => ({
      result: async () => {
        prompts.push(summaryPromptText(context));
        return { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      },
    });
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
    const prep = { firstKeptEntryId: "k", messagesToSummarize: [user("history")], turnPrefixMessages: [user("turn start")], isSplitTurn: true, tokensBefore: 10, previousSummary: "## Goal\nold", fileOps: { read: new Set(), written: new Set(), edited: new Set() }, settings: {} };
    const result = await realCompact(prep as never, MODEL as never, "k", undefined, undefined, undefined, undefined, streamFn as never);
    expect(prompts).toHaveLength(2);
    const history = splitSummaryPrompt(prompts[0]!);
    expect(history?.kind).toBe("history");
    expect(history?.instructions).toMatch(/^<previous-summary>\n## Goal\nold\n<\/previous-summary>\n\nThe messages above are NEW conversation messages/);
    expect(history?.instructions).toContain("## Next Steps");
    const prefix = splitSummaryPrompt(prompts[1]!);
    expect(prefix?.kind).toBe("turn-prefix");
    expect(prefix?.instructions).toMatch(/^The messages above are earlier context/);
    expect(result.summary).toContain("**Turn Context (split turn):**");
    expect(splitSummaryPrompt("something else")).toBeUndefined();
  });

  it("puts the scope and Pi's instructions in one user turn after the live messages, with the live render fields", () => {
    const instruction = warmInstruction("history", "PI PROMPT", { until: 'the user message that begins "fix it"' });
    expect(instruction.startsWith(WARM_HEADER)).toBe(true);
    expect(instruction).toContain('up to, but not including, the user message that begins "fix it"');
    expect(instruction.endsWith("PI PROMPT")).toBe(true);
    expect(warmInstruction("turn-prefix", "P", { from: "the user message A", until: "the assistant message B" })).toContain("from the user message A up to, but not including, the assistant message B");
    const live = { model: "q", stream: true, stream_options: {}, tools: [1], reasoning_effort: "xhigh", messages: [{ role: "system" }] };
    const body = warmSummaryBody(live, [{ role: "system" }, { role: "tool" }], "do it", { maxTokens: 100, thinkingBudget: 512 });
    expect(body).toEqual({ model: "q", tools: [1], reasoning_effort: "xhigh", messages: [{ role: "system" }, { role: "tool" }, { role: "user", content: "do it" }], stream: false, tool_choice: "none", max_tokens: 100, thinking_budget: 512 });
    expect(warmSummaryBody(live, [], "x", { maxTokens: 1, thinkingBudget: 0 }).thinking_budget).toBeUndefined();
  });

  it("names a message by its role and first words", () => {
    expect(messageSnippet({ role: "user", content: [{ type: "text", text: "fix   the\nbuild" }] })).toBe('the user message that begins "fix the build"');
    expect(messageSnippet({ role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(200) }] }, 5)).toBe('the tool result (read) that begins "xxxxx…"');
    expect(messageSnippet({ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "a" } }] })).toBe('the assistant message that begins "read({"path":"a"})"');
  });

  it("only exports a live history the compactor can continue", () => {
    expect(warmBlocker([{ role: "system" }, { role: "user", content: "x" }])).toBeUndefined();
    expect(warmBlocker([{ role: "system" }, { role: "tool", content: "x" }])).toBeUndefined();
    expect(warmBlocker([{ role: "system" }, { role: "assistant", content: "x" }])).toMatch(/assistant turn/);
    expect(warmBlocker([{ role: "user", content: [{ type: "image_url", image_url: { url: "data:" } }] }])).toMatch(/image/);
    expect(warmBlocker([])).toBeTruthy();
  });

  it("tops up a parked job as the context grows, and pushes it at the push line", () => {
    const t = { pi: 100_000, start: 70_000, swap: 98_000 };
    const cfg = { topUpMinTokens: 2000, pushLeadTokens: 8000 };
    expect(pushLine(cfg, t)).toBe(90_000);
    expect(pushLine({ pushLeadTokens: 50_000 }, t)).toBe(70_000);
    const job = Object.assign(newJob({ id: "1", epoch: "root", pathIds: [], firstKeptEntryId: "a", tokensAtStart: 72_000, model: "m", thinkingLevel: "high" }), { state: "parked" as const, tokensAtSnapshot: 75_000 });
    expect(topUpDue({ config: cfg, job, tokens: 76_000, thresholds: t })).toBeUndefined();
    expect(topUpDue({ config: cfg, job, tokens: 77_000, thresholds: t })).toBe("top-up");
    expect(topUpDue({ config: cfg, job, tokens: 90_000, thresholds: t })).toBe("push");
    expect(topUpDue({ config: cfg, job: { ...job, state: "ready" }, tokens: 90_000, thresholds: t })).toBeUndefined();
  });

  it("counts only what was added since the last top-up toward the size after the swap", () => {
    const t = { pi: 10000, start: 6000, swap: 9000 };
    const base = { config: { useSummaryWithoutState: false }, branchIds: ["a"], epoch: "root", model: "m", thinkingLevel: "high", thresholds: t };
    const job = Object.assign(newJob({ id: "1", epoch: "root", pathIds: ["a"], firstKeptEntryId: "a", tokensAtStart: 6000, model: "m", thinkingLevel: "high" }), { state: "ready" as const, summary: "s", prefillTokens: 5000, unprefilledTokens: 0 });
    // From the start: 5000 + (10500 - 6000) is past the line; from a top-up at 8000: 5000 + 2500 is not.
    expect(swapDecision({ ...base, job, tokens: 10500 })).toMatchObject({ swap: false, reason: expect.stringMatching(/^still-too-big/) });
    expect(swapDecision({ ...base, job: { ...job, tokensAtSnapshot: 8000 }, tokens: 10500 })).toEqual({ swap: true });
  });
});

/** A fake pair of servers for the warm path: the export on the main server, its push, and the summary on the compactor. */
function warmServer(options: { chat?: (body: any) => unknown; exportFails?: boolean } = {}) {
  const calls: Array<{ url: string; body: any }> = [];
  const server = (url: string, body: any) => {
    if (url === `${MAIN}/v1/state/prefill`) {
      calls.push({ url, body });
      if (options.exportFails) throw new Error("HTTP 503");
      return { id: "live000000000001", tokens: 9000, reused: 9000, bytes: 9e7 };
    }
    if (url === `${MAIN}/v1/state/live000000000001/push`) {
      calls.push({ url, body });
      return { bytes: 9e7, remote: { id: "live000000000001", tokens: 9000 }, timings: { transfer_ms: 900 } };
    }
    if (url === `${COMPACTOR}/v1/chat/completions`) {
      calls.push({ url, body });
      return (
        options.chat?.(body) ?? {
          choices: [{ message: { role: "assistant", content: "## Goal\nWarm summary.", reasoning_content: "thinking" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 9100, prompt_tokens_details: { cached_tokens: 9000 }, completion_tokens: 40 },
          timings: { prompt_ms: 300, predicted_ms: 1200 },
        }
      );
    }
    return undefined;
  };
  return { server, calls };
}

/** Six full exchanges, then a seventh up to its tool result; the live request is the one that asked for that call. */
async function midLoop(f: Awaited<ReturnType<typeof setUpFixture>>) {
  for (let n = 1; n <= 6; n++) f.extend(n, 150);
  f.extendToToolResult(7, 150);
  const branch = f.getBranch();
  f.setBranch(branch.slice(0, -2));
  const live = await f.request();
  f.setBranch(branch);
  return live;
}

describe("warm summary, end to end against Pi's own compact()", () => {
  it("exports the live state before the next request, and writes the summary as a continuation of it", async () => {
    const warm = warmServer();
    const f = await setUpFixture({ warmThinkingBudget: 777 }, undefined, { server: warm.server, realCompact: true });
    const live = await midLoop(f);
    await f.turnEnd(7000);
    // The boundary returned only after the export: the session's next request cannot overtake it.
    expect(warm.calls[0]).toMatchObject({ url: `${MAIN}/v1/state/prefill` });
    expect(warm.calls[0]!.body).toEqual(prefillBody(live, live.messages));
    await f.waitForLog(/job 1 pushing/);
    f.releasePush();
    await f.waitForLog(/job 1 ready/);

    expect(warm.calls[1]).toMatchObject({ url: `${MAIN}/v1/state/live000000000001/push`, body: { to: COMPACTOR } });
    const chats = warm.calls.filter((c) => c.url.endsWith("/v1/chat/completions"));
    expect(chats.length).toBeGreaterThanOrEqual(1);
    for (const chat of chats) {
      // The live request, unchanged, then one instruction turn: the prompt starts with the exported history.
      expect(chat.body.messages.slice(0, -1)).toEqual(live.messages);
      expect(chat.body.tools).toEqual(live.tools);
      expect(chat.body.reasoning_effort).toEqual(live.reasoning_effort);
      expect(chat.body).toMatchObject({ stream: false, tool_choice: "none", thinking_budget: 777 });
      const turn = chat.body.messages.at(-1);
      expect(turn.role).toBe("user");
      expect(turn.content.startsWith(WARM_HEADER)).toBe(true);
      expect(turn.content).toMatch(/up to, but not including, the (user|assistant|tool result).* that begins "/);
    }
    // Pi's own prompt and format, from its own compact().
    expect(chats[0]!.body.messages.at(-1).content).toContain("## Constraints & Preferences");
    await f.waitForLog(/job 1: exported the session's state on the main server: 9000 tokens, 9000 of them from its cache/);
    await f.waitForLog(/job 1: warm summary \(history\): 9100 prompt tokens, 9000 from the imported state, 40 out/);
    await f.waitForLog(/job 1: summary written warm/);

    // The swap appends Pi's result built from the warm reply.
    f.extend(8, 150);
    await f.request();
    const draft = (await f.turnEnd(11500))?.entries?.at(-1);
    expect(draft.summary.startsWith("## Goal\nWarm summary.")).toBe(true);
    expect(draft.details.backgroundCompaction.summaryPath).toBe("warm");
  });

  it("writes the summary cold when the export fails", async () => {
    const warm = warmServer({ exportFails: true });
    const f = await setUpFixture({}, undefined, { server: warm.server });
    await midLoop(f);
    await f.turnEnd(7000);
    await f.waitForLog(/warm summary not possible \(exporting from the main server failed after [\d.]+s: HTTP 503\); writing it cold/);
    await f.waitForLog(/summary written cold/);
    expect(f.compacts).toHaveLength(1);
    expect(warm.calls.some((c) => c.url.endsWith("/v1/chat/completions"))).toBe(false);
  });

  it("falls back to the cold summary when the warm one calls a tool", async () => {
    const warm = warmServer({ chat: () => ({ choices: [{ message: { content: "<tool_call>\n<function=read>" }, finish_reason: "stop" }], usage: {} }) });
    const f = await setUpFixture({}, undefined, { server: warm.server, realCompact: true });
    await midLoop(f);
    await f.turnEnd(7000);
    await f.waitForLog(/warm summary failed \(the warm summary called a tool\); writing it cold/);
    await f.waitForLog(/summary written cold/);
  });

  it("writes it cold, without exporting, while another job holds the compactor", async () => {
    const warm = warmServer();
    const f = await setUpFixture({}, undefined, { server: warm.server });
    // Another Pi process on this machine holds the only slot.
    const other = acquireSlot(path.join(process.env.PI_CODING_AGENT_DIR!, "slots"), 1, process.ppid, () => true);
    await midLoop(f);
    await f.turnEnd(7000);
    await f.waitForLog(/the compactor is busy with another job; writing the summary cold once it is free/);
    expect(warm.calls).toHaveLength(0);
    releaseSlot(other);
    await f.waitForLog(/summary written cold/);
  });
});

describe("top-up, end to end", () => {
  it("follows the session on the compactor, pushes once at the push line, and the request after the swap starts with it", async () => {
    // Pi compacts at 12000, the swap is at 11000, the push line at 10000.
    const f = await setUpFixture({ warmSummary: false, topUpMinTokens: 500, pushLeadTokens: 1000 });
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7000);
    await f.waitForLog(/job 1 parked, .*topping up until the push line/);
    expect(f.pushes).toHaveLength(0);
    const initial = f.prefills[0]!.messages;

    // Two more exchanges: a top-up, which extends what is parked.
    f.extend(7, 150);
    await f.request();
    await f.turnEnd(8000);
    await f.waitForLog(/job 1: topped up at 8000 tokens/);
    const topped = f.prefills[1]!;
    expect(firstDifference(initial, topped.messages)).toBe(-1);
    expect(topped.messages.length).toBeGreaterThan(initial.length);
    expect(f.pushes).toHaveLength(0);

    // The push line: one more top-up, then the push.
    f.extend(8, 150);
    await f.request();
    await f.turnEnd(10200);
    await f.waitForLog(/job 1 pushing/);
    f.releasePush();
    await f.waitForLog(/job 1 ready/);
    expect(f.pushes).toHaveLength(1);
    const pushed = f.prefills.at(-1)!.messages;

    f.extend(9, 20);
    await f.request();
    const draft = (await f.turnEnd(11200))?.entries?.at(-1);
    expect(draft).toMatchObject({ type: "compaction" });
    const branch = f.getBranch();
    f.setBranch([...branch, { ...draft, id: "c1", parentId: branch.at(-1)!.id, timestamp: new Date().toISOString(), tokensBefore: 11200 }]);
    f.extend(10, 10);
    const after = await f.request();
    expect(firstDifference(pushed, after.messages)).toBe(-1);
    await f.waitForLog(new RegExp(`first request after the swap starts with the ${pushed.length} prefilled messages, byte for byte`));
  });

  it("pushes straight after a top-up that was still running when the push line came", async () => {
    let releaseTopUp: () => void = () => {};
    const topUpGate = new Promise<void>((resolve) => (releaseTopUp = resolve));
    let compactorPrefills = 0;
    const server = async (url: string) => {
      if (url !== `${COMPACTOR}/v1/state/prefill`) return undefined;
      if (++compactorPrefills === 2) await topUpGate; // the first top-up hangs
      return undefined; // then the default fake answers
    };
    const f = await setUpFixture({ warmSummary: false, topUpMinTokens: 500, pushLeadTokens: 1000 }, undefined, { server });
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7000);
    await f.waitForLog(/job 1 parked/);
    f.extend(7, 150);
    await f.request();
    await f.turnEnd(8000); // a top-up starts and hangs
    f.extend(8, 150);
    await f.request();
    await f.turnEnd(10200); // the push line, while it runs
    expect(f.pushes).toHaveLength(0);
    f.releasePush();
    releaseTopUp();
    await f.waitForLog(/job 1 ready/); // with no further boundary
    expect(f.pushes).toHaveLength(1);
  });

  it("pushes at once when the context jumps past the swap line while the job is parked", async () => {
    const f = await setUpFixture({ warmSummary: false, topUpMinTokens: 100000, pushLeadTokens: 1000 });
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7000);
    await f.waitForLog(/job 1 parked/);
    f.releasePush();
    f.extend(7, 150);
    await f.request();
    const result = await f.turnEnd(11500);
    await f.waitForLog(/job 1: at the swap line while still parked on the compactor; pushing now/);
    expect(result?.entries?.at(-1)).toMatchObject({ type: "compaction" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The `bc_job` event: one JSON line per job outcome, counts and timings only.

describe("bc_job events", () => {
  it("puts counts, timings and codes in the event, and never a message, the summary or an error text", () => {
    const job = newJob({ id: "3", sessionId: "sess-1", epoch: "root", pathIds: [], firstKeptEntryId: "e1", tokensAtStart: 7000, model: "strata/q", thinkingLevel: "high" }, 1000);
    transition(job, "summarizing", {}, 1100);
    transition(job, "prefilling", { summary: "SECRET SUMMARY", messages: [{ role: "user", content: "SECRET MESSAGE" }], summaryPath: "warm", unprefilledTokens: 12 }, 2000);
    transition(job, "parked", { stateId: "st1", prefillTokens: 4321, topUps: 2 }, 3000);
    transition(job, "pushing", {}, 3100);
    transition(job, "ready", {}, 3200);
    transition(job, "swapped", {}, 3300);
    Object.assign(job.timings, { warmSummary: 900, summary: 950, prefill: 400, topUp: 120, push: 80 });
    const event = jobEvent(job, { result: "swapped", reason: "verified", host: "box", compactorModel: "q-mac", swap: { tokensAtSwap: 11500, swapToReplyMs: 2500, ttftMs: 300, replyMs: 2000, promptTokens: 5000, cachedTokens: 4000 } }, 5000);
    expect(event).toEqual({
      ts: new Date(5000).toISOString(),
      msg: JOB_EVENT,
      event: JOB_EVENT,
      session: "sess-1",
      job: 3,
      host: "box",
      model: "strata/q",
      compactor_model: "q-mac",
      thinking: "high",
      result: "swapped",
      reason: "verified",
      ended_in: undefined,
      pi_reason: undefined,
      swap_blocker: undefined,
      path: "warm",
      warm_fallback: undefined,
      tokens_at_start: 7000,
      prefill_tokens: 4321,
      unprefilled_tokens: 12,
      top_ups: 2,
      warm_summary_ms: 900,
      summary_ms: 950,
      prefill_ms: 400,
      top_up_ms: 120,
      push_ms: 80,
      total_ms: 4000,
      tokens_at_swap: 11500,
      swap_to_reply_ms: 2500,
      ttft_ms: 300,
      reply_ms: 2000,
      prompt_tokens: 5000,
      cached_tokens: 4000,
      uncached_tokens: 1000,
      cached_ratio: 0.8,
    });
    const failed = newJob({ id: "4", epoch: "root", pathIds: [], firstKeptEntryId: "e1", tokensAtStart: 7000, model: "m", thinkingLevel: "off" });
    transition(failed, "summarizing");
    transition(failed, "failed", { error: "HTTP 500 SECRET REPLY", reason: "summary_failed" });
    const line = JSON.stringify(jobEvent(failed, { result: "failed", reason: failed.reason!, host: "box" }));
    expect(JSON.parse(line)).toMatchObject({ result: "failed", reason: "summary_failed", ended_in: "summarizing", top_ups: 0 });
    expect(line + JSON.stringify(event)).not.toMatch(/SECRET/);
  });

  it("codes failures by the state they happened in, and the swap and warm blockers", () => {
    expect(failureReason("summarizing", false)).toBe("summary_failed");
    expect(failureReason("prefilling", false)).toBe("prefill_failed");
    expect(failureReason("pushing", false)).toBe("push_failed");
    expect(failureReason("queued", false)).toBe("precheck_failed");
    expect(failureReason("pushing", true)).toBe("timeout");
    expect(swapBlockerCode("not-ready (pushing)")).toBe("not_ready_pushing");
    expect(swapBlockerCode("still-too-big (~12000 tokens after the swap)")).toBe("still_too_big");
    expect(swapBlockerCode("model-changed (a/b -> c/d)")).toBe("model_changed");
    expect(swapBlockerCode("branch-changed")).toBe("branch_changed");
    expect(warmBlockerCode(warmBlocker([{ role: "user", content: "x" }, { role: "assistant", content: "y" }])!)).toBe("ends_on_assistant");
    expect(warmBlockerCode(warmBlocker([])!)).toBe("no_live_request");
  });

  /** Six exchanges, a job built and pushed, then the swap appended and Pi's next request: the first reply is next. */
  async function swapped(f: Awaited<ReturnType<typeof setUpFixture>>, system?: Record<string, unknown>) {
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7000);
    f.releasePush();
    await f.waitForLog(/job 1 ready/);
    f.extend(7, 150);
    await f.request();
    const draft = (await f.turnEnd(11500))?.entries?.at(-1);
    const branch = f.getBranch();
    f.setBranch([...branch, { ...draft, id: "c1", parentId: branch.at(-1)!.id, timestamp: new Date().toISOString(), tokensBefore: 11500 }]);
    f.extend(8, 10);
    if (system) await f.fire("before_provider_request", { payload: await renderBranch(f.getBranch(), system) });
    else await f.request();
  }

  it("reports a verified swap with the first reply's timings and cache counts, to the log file and the container log", async () => {
    const f = await setUpFixture();
    await swapped(f);
    await f.fire("message_update", { message: { role: "assistant" } });
    await f.fire("message_end", { message: { role: "assistant", usage: { input: 300, cacheRead: 4321, cacheWrite: 0 } } });
    const event = await f.waitForEvent();
    expect(event).toMatchObject({
      event: "bc_job",
      session: "sess-1234",
      job: 1,
      model: "rooter/Qwen4-35B-A3B-UD-Q3_K_XL",
      result: "swapped",
      reason: "verified",
      path: "cold",
      warm_fallback: "ends_on_assistant",
      tokens_at_swap: 11500,
      prefill_tokens: 4321,
      prompt_tokens: 4621,
      cached_tokens: 4321,
      uncached_tokens: 300,
    });
    for (const field of ["summary_ms", "prefill_ms", "push_ms", "swap_to_reply_ms", "ttft_ms", "reply_ms", "total_ms"]) expect(event[field], field).toBeTypeOf("number");
    expect(f.events()).toHaveLength(1);
    expect(f.logLines().filter((line) => line.includes('"event":"bc_job"')).map((line) => JSON.parse(line))).toEqual([event]);
  });

  it("reports a mismatch after the swap", async () => {
    const f = await setUpFixture({}, "forced prompt v1");
    await swapped(f, { ...SYSTEM, content: "forced prompt v2" });
    await f.fire("message_end", { message: { role: "assistant", usage: { input: 5000, cacheRead: 0, cacheWrite: 0 } } });
    expect(await f.waitForEvent()).toMatchObject({ result: "swapped", reason: "mismatch", cached_tokens: 0, uncached_tokens: 5000, cached_ratio: 0 });
  });

  it("reports a swap whose first reply never came when the session ends", async () => {
    const f = await setUpFixture();
    await swapped(f);
    await f.fire("session_shutdown", {});
    expect(await f.waitForEvent()).toMatchObject({ result: "swapped", reason: "unverified", tokens_at_swap: 11500 });
  });

  it("reports a job Pi compacted before, with what held the swap back", async () => {
    const f = await setUpFixture();
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7000);
    await f.waitForLog(/job 1 pushing/);
    f.extend(7, 150);
    await f.turnEnd(11500);
    await f.fire("session_compact", { reason: "threshold", compactionEntry: { id: "pi1" } });
    expect(await f.waitForEvent()).toMatchObject({ result: "discarded", reason: "pi_compacted_first", pi_reason: "threshold", swap_blocker: "not_ready_pushing", ended_in: "pushing" });
  });

  it("reports a skipped job", async () => {
    const f = await setUpFixture();
    for (let n = 1; n <= 5; n++) f.extend(n, 150);
    f.extend(6, 10);
    f.setBranch(withImage(f.getBranch(), 6));
    await f.request();
    await f.turnEnd(7000);
    expect(await f.waitForEvent()).toMatchObject({ result: "skipped", reason: "image", job: 1 });
  });

  it("reports a failed prefill on the compactor, without the error text", async () => {
    const f = await setUpFixture({}, undefined, {
      server: (url) => {
        if (url === `${COMPACTOR}/v1/state/prefill`) throw new Error("HTTP 500 SECRET REPLY");
        return undefined;
      },
    });
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7000);
    const event = await f.waitForEvent();
    expect(event).toMatchObject({ result: "failed", reason: "prefill_failed", ended_in: "prefilling", path: "cold" });
    expect(JSON.stringify(event)).not.toMatch(/SECRET/);
  });

  it("reports a failed push", async () => {
    const f = await setUpFixture({}, undefined, {
      server: (url) => {
        if (url.endsWith("/v1/state/st1/push")) throw new Error("connection reset");
        return undefined;
      },
    });
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7000);
    expect(await f.waitForEvent()).toMatchObject({ result: "failed", reason: "push_failed", ended_in: "pushing" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Pi's own compaction: handing it the job, racing it, and what a job nobody can use stops doing.

describe("swap timing policy", () => {
  const t = { pi: 10000, start: 6000, swap: 9000 };
  const job = (patch: Partial<Job> = {}): Job =>
    Object.assign(newJob({ id: "1", epoch: "root", pathIds: ["a", "b"], firstKeptEntryId: "b", tokensAtStart: 6500, model: "strata/q", thinkingLevel: "high" }), patch);
  const here = { branchIds: ["a", "b", "c"], epoch: "root", model: "strata/q", thinkingLevel: "high" };

  it("knows when a job can no longer be swapped in, whatever it finishes as", () => {
    expect(staleReason(job(), here)).toBeUndefined();
    expect(staleReason(job(), { ...here, branchIds: ["a", "x"] })).toBe("branch-changed");
    expect(staleReason(job(), { ...here, epoch: "c1" })).toBe("compacted-since");
    expect(staleReason(job(), { ...here, model: "strata/other" })).toMatch(/^model-changed/);
    expect(staleReason(job(), { ...here, thinkingLevel: "off" })).toMatch(/^thinking-changed/);
  });

  it("holds Pi only for a job whose summary is written, inside the window, until its deadline", () => {
    const config = { waitMs: 90_000 };
    expect(shouldHold({ config, job: job({ state: "summarizing" }), tokens: 9500, contextWindow: 12000 })).toBe(false);
    for (const state of ["prefilling", "parked", "pushing"] as const) expect(shouldHold({ config, job: job({ state }), tokens: 9500, contextWindow: 12000 })).toBe(true);
    expect(shouldHold({ config, job: job({ state: "pushing" }), tokens: 12000, contextWindow: 12000 })).toBe(false);
    expect(shouldHold({ config: { waitMs: 0 }, job: job({ state: "pushing" }), tokens: 9500, contextWindow: 12000 })).toBe(false);
    expect(shouldHold({ config, job: job({ state: "pushing", holdUntil: 1000 }), tokens: 9500, contextWindow: 12000, now: 2000 })).toBe(false);
  });

  it("tells Pi's whole-context estimate past the window from a genuine overflow, and decides on each accordingly", () => {
    // Within the window: whatever its source, the reading is the size.
    expect(classifyReading(11000, 12000, { usageTokens: 9000, wholeContextEstimate: false })).toBe("within-window");
    expect(classifyReading(null, 12000, { wholeContextEstimate: true })).toBe("within-window");
    // Past it, on Pi's chars/4 estimate of everything (a context edit or compaction since the measured reply, or none).
    expect(classifyReading(1_289_438, 12000, { usageTokens: 9000, wholeContextEstimate: true })).toBe("estimate-past-window");
    expect(classifyReading(1_289_438, 12000, { wholeContextEstimate: false })).toBe("estimate-past-window");
    // Past it, on a measured reply plus what has been added since: that is what will be sent.
    expect(classifyReading(25000, 12000, { usageTokens: 11000, wholeContextEstimate: false })).toBe("overflow");

    expect(decisionTokens(1_289_438, t, "estimate-past-window")).toBe(t.pi);
    expect(decisionTokens(1_289_438, t, "estimate-past-window", true)).toBe(t.pi);
    expect(decisionTokens(25000, t, "overflow")).toBe(25000);
    expect(decisionTokens(25000, t, "overflow", true)).toBe(25000);
    expect(decisionTokens(8000, t, "within-window")).toBe(8000);
    expect(decisionTokens(null, t, "within-window")).toBeNull();
    // Pi has decided to compact: at least the swap line.
    expect(decisionTokens(8000, t, "within-window", true)).toBe(t.swap);
    expect(decisionTokens(9500, t, "within-window", true)).toBe(9500);
    expect(decisionTokens(null, t, "within-window", true)).toBe(t.pi);

    // The invariant this buys: an estimate never refuses a ready job as too big; a genuine overflow still can.
    const ready = job({ state: "ready", prefillTokens: 2000, tokensAtSnapshot: 7000 });
    const at = (tokens: number | null | undefined) => swapDecision({ config: { useSummaryWithoutState: false }, job: ready, ...here, tokens, thresholds: t });
    expect(at(decisionTokens(1_289_438, t, "estimate-past-window"))).toEqual({ swap: true });
    expect(at(decisionTokens(25000, t, "overflow"))).toMatchObject({ swap: false, reason: expect.stringMatching(/still-too-big/) });
  });

  it("resolves Pi's summarisation retry policy from the settings over Pi's defaults", () => {
    expect(resolveRetrySettings([])).toEqual({ enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60_000 });
    expect(resolveRetrySettings([{ retry: { maxRetries: 5 } }, { retry: { enabled: false, baseDelayMs: 10 } }])).toEqual({ enabled: false, maxRetries: 5, baseDelayMs: 10, maxAgentDelayMs: 60_000 });
  });

  it("carries the file lists of a compaction a hook appended, which Pi drops", () => {
    const ops = { read: new Set(["a.ts"]), edited: new Set<string>() };
    carryHookFileLists([{ type: "compaction", fromHook: true, details: { readFiles: ["b.ts"], modifiedFiles: ["c.ts"] } }, { type: "message" }], ops);
    expect([...ops.read]).toEqual(["a.ts", "b.ts"]);
    expect([...ops.edited]).toEqual(["c.ts"]);
    const pis = { read: new Set<string>(), edited: new Set<string>() };
    carryHookFileLists([{ type: "compaction", fromHook: false, details: { readFiles: ["b.ts"] } }], pis);
    expect(pis.read.size).toBe(0); // Pi carries its own
  });
});

describe("Pi's own compaction with compaction-summary-guard on, in both load orders", () => {
  const guardSummary = (prep: any) => ({ summary: "## Goal\nGuard.\n", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore, details: { readFiles: [], modifiedFiles: [] }, usage: { input: 1, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 11 } });

  for (const order of ["before", "after"] as const) {
    it(`hands over a ready job, and the guard (loaded ${order}) writes nothing`, async () => {
      process.env.PI_ED_COMPACTION_EXPERIMENTS = "1";
      let guardCalls = 0;
      guardCompact.impl = async (prep: any) => (guardCalls++, guardSummary(prep));
      const f = await setUpFixture({}, undefined, { guard: order });
      for (let n = 1; n <= 7; n++) f.extend(n, 150);
      await f.request();
      await f.turnEnd(7000);
      f.releasePush();
      await f.waitForLog(/job 1 ready/);
      const answer = await f.piCompaction(12500);
      expect(answer?.compaction).toMatchObject({ details: { backgroundCompaction: { job: "1" } } });
      expect(guardCalls).toBe(0);
    });

    it(`does not race a job in flight when the guard (loaded ${order}) answers: the guard's summary is the compaction`, async () => {
      process.env.PI_ED_COMPACTION_EXPERIMENTS = "1";
      guardCompact.impl = async (prep: any) => guardSummary(prep);
      const f = await setUpFixture({ waitMs: 30 }, undefined, { guard: order });
      for (let n = 1; n <= 7; n++) f.extend(n, 150);
      await f.request();
      await f.turnEnd(7000);
      await f.waitForLog(/job 1 pushing/);
      const answer = await f.piCompaction(12500);
      expect(answer?.compaction.summary).toContain("Guard.");
      expect(f.piCompacts, "no second Pi summary next to the guard's").toHaveLength(0);
      await f.waitForLog(/not racing Pi's summary: compaction-summary-guard answers this compaction/);
    });
  }
});

describe("Pi's own compaction, end to end", () => {
  /** Six exchanges and a job started; then the session grows to Pi's threshold. */
  async function toThreshold(f: Awaited<ReturnType<typeof setUpFixture>>) {
    for (let n = 1; n <= 6; n++) f.extend(n, 150);
    await f.request();
    await f.turnEnd(7000);
    f.extend(7, 150);
  }

  it("hands Pi a job that became ready after the last boundary (Pi compacting before a prompt, with no boundary first)", async () => {
    const f = await setUpFixture();
    await toThreshold(f);
    await f.waitForLog(/job 1 pushing/);
    expect(await f.turnEnd(11500)).toBeUndefined(); // not ready at the boundary
    f.releasePush();
    await f.waitForLog(/job 1 ready/);
    const answer = await f.piCompaction(12500);
    expect(answer?.compaction).toMatchObject({ summary: "## Goal\nKeep going.\n", details: { backgroundCompaction: { job: "1" } } });
    expect(answer.compaction.tokensBefore).toBeTypeOf("number");
    expect(f.piCompacts).toHaveLength(0); // ready: no Pi summary written at all
    await f.waitForLog(/job 1 swapped.*handing Pi the pre-built compaction/);
    // Pi appends it and reports it: still ours.
    await f.fire("session_compact", { reason: "threshold", compactionEntry: { id: "c1", details: answer.compaction.details } });
    expect(f.logLines().some((line) => /job 1 discarded/.test(line))).toBe(false);
  });

  it("aborts Pi's own summary and swaps the job in when the job becomes ready first", async () => {
    const f = await setUpFixture({}, undefined, {
      piCompact: (_prep, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
    });
    await toThreshold(f);
    await f.waitForLog(/job 1 pushing/);
    const answer = f.piCompaction(12500);
    await f.waitForLog(/writing Pi's summary here and racing the job/);
    expect(f.piCompacts).toHaveLength(1);
    f.releasePush();
    expect((await answer)?.compaction).toMatchObject({ details: { backgroundCompaction: { job: "1" } } });
    expect(f.piCompacts[0]!.signal.aborted).toBe(true);
    await f.waitForLog(/Pi's own summary aborted after/);
  });

  it("uses Pi's summary when it is done first, then discards the job and aborts what it has in flight", async () => {
    const f = await setUpFixture({ raceGraceMs: 0 });
    await toThreshold(f);
    await f.waitForLog(/job 1 pushing/);
    const answer = await f.piCompaction(12500);
    expect(answer?.compaction.summary).toBe("## Goal\nPi's own.\n");
    // Pi's preparation, so Pi's cut point and file lists.
    expect(answer.compaction.firstKeptEntryId).toBe(f.piCompacts[0]!.prep.firstKeptEntryId);
    await f.fire("session_compact", { reason: "threshold", compactionEntry: { id: "c1", details: answer.compaction.details } });
    await f.waitForLog(/job 1 discarded.*Pi compacted first/);
    expect(f.pushes[0]!.signal.aborted, "the push to the main box is aborted").toBe(true);
  });

  it("gives a job that is mid-push a grace when Pi's summary is done first, and hands it over if it makes it", async () => {
    const f = await setUpFixture({ raceGraceMs: 5000 });
    await toThreshold(f);
    await f.waitForLog(/job 1 pushing/); // the push hangs; Pi's summary answers at once
    const answer = f.piCompaction(12500);
    await f.waitForLog(/Pi's summary was done first, in [\d.]+s, with the job pushing; giving the job up to 5s more/);
    f.releasePush();
    expect((await answer)?.compaction).toMatchObject({ details: { backgroundCompaction: { job: "1" } } });
    await f.waitForLog(/into the grace; Pi's own summary set aside/);
  });

  it("uses Pi's summary once the grace runs out", async () => {
    const f = await setUpFixture({ raceGraceMs: 50 });
    await toThreshold(f);
    await f.waitForLog(/job 1 pushing/);
    const answer = await f.piCompaction(12500);
    expect(answer?.compaction.summary).toBe("## Goal\nPi's own.\n");
    await f.waitForLog(/giving the job up to 0s more/);
  });

  it("gives no grace to a job still summarising", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const f = await setUpFixture({ raceGraceMs: 5000 }, undefined, { server: async (url) => (url.endsWith("/v1/state/prefill") ? (await gate, undefined) : undefined) });
    await toThreshold(f);
    await f.waitForLog(/job 1 prefilling/);
    const at = Date.now();
    expect((await f.piCompaction(12500))?.compaction.summary).toBe("## Goal\nPi's own.\n");
    expect(Date.now() - at).toBeLessThan(1000);
    release();
  });

  it("leads the prefill with the branch's own system message, as Pi's compaction entry does", async () => {
    const f = await setUpFixture();
    const system = { role: "system", content: "Branch prompt.", sections: { rules: "Be brief." }, toolsAdded: TOOLS, timestamp: 1_800_000_000_000 };
    f.setBranch([{ type: "message", id: "sys0", parentId: null, timestamp: new Date(1_800_000_000_000).toISOString(), message: system }]);
    f.extend(1, 150);
    // A prompt patch early on (a tool loadout or prompt option change): the cut summarises it away, but Pi's entry
    // keeps the system message it produced.
    const patch = { role: "system", content: "", sections: { rules: "Be briefer." }, timestamp: 1_800_000_000_500 };
    f.setBranch([...f.getBranch(), { type: "message", id: "sys1", parentId: f.getBranch().at(-1)!.id, timestamp: new Date(1_800_000_000_500).toISOString(), message: patch }]);
    for (let n = 2; n <= 6; n++) f.extend(n, 150);
    // The live request as Pi renders this branch: its own system message, no other.
    let live: Record<string, any> | undefined;
    const stream = streamSimple(MODEL as never, { messages: convertToLlm(buildSessionProjection(f.getBranch() as never).messages) } as never, {
      reasoning: "high",
      apiKey: "k",
      onPayload: (built: unknown) => {
        live = JSON.parse(JSON.stringify(built));
        throw new Error("render only");
      },
    } as never);
    try {
      for await (const _ of stream) {
        // drain
      }
    } catch {
      // the render-only throw
    }
    // context_with_system hands over the transcript's first system message as it was recorded, patches after it.
    await f.fire("context_with_system", { messages: [system] });
    await f.fire("before_provider_request", { payload: live });
    await f.turnEnd(7000);
    await f.waitForLog(/job 1 pushing/);
    expect(f.prefills[0]!.messages[0]).toEqual(live!.messages[0]);
    expect(f.prefills[0]!.messages.filter((m: any) => m.role === live!.messages[0].role)).toHaveLength(1);
    expect(f.logLines().some((line) => /the rendered system message differs/.test(line))).toBe(false);
  });

  it("does not race when told not to: holds Pi for a job whose summary is written, then hands it over", async () => {
    const f = await setUpFixture({ racePiCompaction: false, waitMs: 5000 });
    await toThreshold(f);
    await f.waitForLog(/job 1 pushing/);
    const answer = f.piCompaction(12500);
    await f.waitForLog(/holding Pi's compaction up to 5s/);
    f.releasePush();
    expect((await answer)?.compaction).toMatchObject({ details: { backgroundCompaction: { job: "1" } } });
    expect(f.piCompacts).toHaveLength(0);
  });

  it("lets Pi compact once the hold runs out", async () => {
    const f = await setUpFixture({ racePiCompaction: false, waitMs: 50 });
    await toThreshold(f);
    await f.waitForLog(/job 1 pushing/);
    expect(await f.piCompaction(12500)).toBeUndefined();
    // The deadline is spent: a second compaction attempt does not wait again.
    const at = Date.now();
    expect(await f.piCompaction(12500)).toBeUndefined();
    expect(Date.now() - at).toBeLessThan(50);
  });

  it("records a handover another extension's answer replaced (pi-vcc, last handler wins) as discarded, not swapped", async () => {
    const f = await setUpFixture();
    await toThreshold(f);
    f.releasePush();
    await f.waitForLog(/job 1 ready/);
    expect((await f.piCompaction(12500))?.compaction).toBeDefined();
    await f.fire("session_compact", { reason: "threshold", compactionEntry: { id: "vcc1", details: { vcc: true } } });
    expect(await f.waitForEvent()).toMatchObject({ result: "discarded", reason: "overridden", ended_in: "swapped" });
  });

  it("does not count a later Pi compaction against a job a boundary swapped in", async () => {
    const f = await setUpFixture();
    await toThreshold(f);
    f.releasePush();
    await f.waitForLog(/job 1 ready/);
    await f.request();
    expect((await f.turnEnd(11500))?.entries?.at(-1)).toMatchObject({ type: "compaction" });
    await f.fire("session_compact", { reason: "threshold", compactionEntry: { id: "pi2", details: {} } });
    expect(f.logLines().some((line) => /job 1 discarded/.test(line))).toBe(false);
  });

  it("discards a job the session moved away from at the next boundary, aborting its requests", async () => {
    const f = await setUpFixture();
    await toThreshold(f);
    await f.waitForLog(/job 1 pushing/);
    f.setBranch(f.getBranch().slice(0, 16)); // /tree back
    f.extend(70, 150);
    await f.turnEnd(8000);
    await f.waitForLog(/job 1 discarded.*no longer usable: branch-changed/);
    expect(f.pushes[0]!.signal.aborted).toBe(true);
    expect(await f.waitForEvent()).toMatchObject({ result: "discarded", reason: "branch_changed" });
  });

  it("swaps on Pi's whole-context estimate past the window instead of calling the job too big, and logs where it came from", async () => {
    const f = await setUpFixture();
    await toThreshold(f);
    f.releasePush();
    await f.waitForLog(/job 1 ready/);
    await f.request();
    const draft = (await f.turnEnd(1_289_438))?.entries?.at(-1); // no reply on this branch carries usage
    expect(draft).toMatchObject({ type: "compaction", details: { backgroundCompaction: { job: "1" } } });
    await f.waitForLog(/Pi's context reading is 1289438 tokens, past the 20000-token window: Pi's chars\/4 estimate of the whole context, not a size; taken as Pi's threshold\. no reply with usage on the branch; .*messages since it/);
  });

  it("keeps a genuine overflow as the size: a measured reply plus what came after it", async () => {
    const f = await setUpFixture();
    await toThreshold(f);
    f.releasePush();
    await f.waitForLog(/job 1 ready/);
    const branch = f.getBranch();
    const last = branch.at(-1)!;
    f.setBranch([...branch.slice(0, -1), { ...last, message: { ...last.message, usage: { input: 19000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 19500, cost: last.message.usage.cost } } }]);
    await f.request();
    expect(await f.turnEnd(26000)).toBeUndefined();
    await f.waitForLog(/past the 20000-token window: a genuine overflow .*the last reply's provider usage is 19500 tokens/);
    await f.waitForLog(/not swapping at 26000 tokens: still-too-big/);
  });

  it("writes Pi's summary for the race the way Pi does: the session's model through the runtime's stream function, with Pi's retry on a transient drop", async () => {
    const ROOTER = { ...MODEL, provider: "rooter", id: "auto" }; // a custom provider, routed by the server
    const calls: Array<{ model: any; options: any }> = [];
    const reply = (patch: Record<string, unknown>) => ({
      role: "assistant", content: [], api: "openai-completions", provider: "rooter", model: "auto", timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      ...patch,
    });
    const f = await setUpFixture({ raceGraceMs: 0 }, undefined, {
      model: ROOTER,
      settings: { retry: { baseDelayMs: 1 } },
      piCompact: "real",
      registryStream: (model, _context, options) => {
        if (options?.onPayload) return undefined; // the extension's own render-only requests: the real provider
        calls.push({ model, options });
        const first = calls.length === 1;
        return { result: async () => (first ? reply({ stopReason: "error", errorMessage: "terminated" }) : reply({ stopReason: "stop", content: [{ type: "text", text: "## Goal\nPi via rooter." }] })) };
      },
    });
    await toThreshold(f);
    await f.waitForLog(/job 1 pushing/); // and stays there: Pi's summary wins
    const answer = await f.piCompaction(12500);
    expect(answer?.compaction.summary.startsWith("## Goal\nPi via rooter.")).toBe(true);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.model).toMatchObject({ provider: "rooter", id: "auto" });
      // Pi passes no key: the runtime resolves auth and the base URL itself (#11520).
      expect(call.options.apiKey).toBeUndefined();
      expect(call.options.signal).toBeInstanceOf(AbortSignal);
    }
    await f.waitForLog(/Pi's summary hit a transient error \(terminated\); retry 1 of 3/);
    // compact()'s arguments: no pre-resolved key or headers, the stream function, Pi's retry policy.
    const args = f.piCompacts[0]!.args;
    expect(args[1]).toBeUndefined();
    expect(args[2]).toBeUndefined();
    expect(typeof args[6]).toBe("function");
    expect(args[8]).toEqual({ enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 60_000 });
  });
});
