/**
 * Background compaction is only worth anything if two things hold, and these tests pin both:
 *
 *   - the policy never makes a session worse: every case it cannot vouch for (not ready, another branch, a compaction
 *     since, another model, too big) returns nothing and leaves Pi to compact as it always did;
 *   - what was prefilled is what Pi sends after the swap, message for message. The fixture below renders both sides
 *     through the real openai-completions provider and Pi's real projection: the prefill from the job, and the first
 *     request after the compaction entry the swap appended. A cache hit needs the second to start with the first.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildSessionProjection, convertToLlm } from "@earendil-works/pi-coding-agent";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { createFakePi } from "./harness.ts";
import { createBackgroundCompaction } from "../extensions/background-compaction.ts";
import {
  acquireSlot,
  cutAtLastUserTurn,
  defaultConfig,
  describeDifference,
  firstDifference,
  hasImage,
  loadConfig,
  newJob,
  prefillBody,
  releaseSlot,
  resolveCompactionSettings,
  shouldStart,
  swapDecision,
  thresholds,
  transition,
  withLiveSystemMessage,
  type BackgroundCompactionConfig,
  type Job,
} from "../lib/background-compaction.ts";

let dirs: string[] = [];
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
  provider: "strata",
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
    { role: "assistant", api: "openai-completions", provider: "strata", model: MODEL.id, stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, content: [{ type: "thinking", thinking: `thinking about ${n}` }, { type: "toolCall", id: `call${n}`, name: "read", arguments: { path: `f${n}.ts` } }] },
    user.id,
  );
  const result = entry({ role: "toolResult", toolCallId: `call${n}`, toolName: "read", isError: false, content: [{ type: "text", text: `contents of f${n}: ${text}` }] }, call.id);
  const answer = entry(
    { role: "assistant", api: "openai-completions", provider: "strata", model: MODEL.id, stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, content: [{ type: "thinking", thinking: `done ${n}` }, { type: "text", text: `answer ${n}` }] },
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
async function setUpFixture(overrides: Partial<BackgroundCompactionConfig> = {}, forcedSystem?: string) {
  const home = tempDir();
  process.env.PI_CODING_AGENT_DIR = home;
  mkdirSync(path.join(home, ".pi"), { recursive: true });
  // Pi compacts at 20000 - 8000 = 12000 tokens and keeps ~1500 recent ones.
  writeFileSync(path.join(home, "settings.json"), JSON.stringify({ compaction: { reserveTokens: 8000, keepRecentTokens: 1500 } }));
  const cfg = config({ startTokens: 6000, swapMarginTokens: 1000, logFile: path.join(home, "bgc.log"), ...overrides });

  const prefills: Array<Record<string, any>> = [];
  const pushes: Array<Record<string, any>> = [];
  const compacts: unknown[] = [];
  const parked = { id: "st1", tokens: 4321 };
  let releasePush: () => void = () => {};
  const pushGate = new Promise<void>((resolve) => (releasePush = resolve));
  const pi = createFakePi();
  createBackgroundCompaction({
    config: cfg,
    prepareCompaction: await loadRealPrepare(),
    compact: (async (prep: any) => (compacts.push(prep), { summary: "## Goal\nKeep going.\n", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore, details: { readFiles: [], modifiedFiles: [] } })) as never,
    postJson: async (url, _key, body) => {
      if (url.endsWith("/v1/state/prefill")) {
        prefills.push(body as Record<string, any>);
        return parked;
      }
      pushes.push({ url, body });
      await pushGate;
      return { imported: true };
    },
    getJson: async (url) => (url.endsWith("/v1/models") ? { data: [{ id: MODEL.id }] } : { states: [parked] }),
    slotDir: path.join(home, "slots"),
    slotPollMs: 5,
  })(pi as never);

  let branch: Array<Record<string, any>> = [];
  let tokens = 0;
  const ctx: Record<string, any> = {
    cwd: home,
    model: MODEL,
    thinkingLevel: "high",
    ui: { notify: () => {} },
    getContextUsage: () => ({ tokens, contextWindow: MODEL.contextWindow, percent: (tokens / MODEL.contextWindow) * 100 }),
    sessionManager: { getBranch: () => branch, getSessionId: () => "sess-1234" },
    modelRegistry: { streamSimple: (model: unknown, context: unknown, options: unknown) => streamSimple(model as never, context as never, options as never) },
  };
  const fire = async (event: string, payload: Record<string, any>) => {
    const results = [];
    for (const handler of pi.handlersFor(event)) results.push(await handler(payload, ctx));
    return results.find((r) => r !== undefined);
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
  const extend = (n: number, words: number) => {
    branch = [...branch, ...exchange(branch.at(-1)?.id ?? null, n, words)];
  };
  return { fire, request, turnEnd, waitForLog, logLines, extend, prefills, pushes, compacts, releasePush, getBranch: () => branch, setBranch: (b: typeof branch) => (branch = b) };
}

describe("background compaction, end to end against Pi's own projection and provider", () => {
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
