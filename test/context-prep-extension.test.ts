import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionManager, convertToLlm } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { createContextPrep } from "../extensions/context-prep.ts";
import { defaultConfig as backgroundDefaults } from "../lib/background-compaction.ts";
import {
  contextSize,
  defaultConfig,
  estimateRendered,
  loadConfig,
  newTriggerState,
  nextArm,
  planPrep,
  prepItems,
  shouldFire,
  worthApplying,
  type ContextPrepConfig,
} from "../lib/context-prep-live.ts";
import type { Message } from "../lib/context-prep.ts";
import { createFakePi } from "./harness.ts";

const tempDir = () => mkdtempSync(join(tmpdir(), "context-prep-"));
const big = (label: string, lines: number) => Array.from({ length: lines }, (_, i) => `${label} line ${i} with some padding text to make it longer`).join("\n");
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/**
 * A real in-memory Pi session: `turns` exchanges of a user ask, an assistant tool call (with reasoning), a big tool
 * result and an assistant answer. Every third command repeats an earlier one, and files are re-read, so all three
 * stub reasons occur. The last assistant reports `usage` total tokens.
 */
function session(turns: number, lastUsage: number): SessionManager {
  const sm = SessionManager.inMemory("/work");
  let t = 1_800_000_000_000;
  const assistant = (content: unknown[], stopReason: string, usage = ZERO) => ({ role: "assistant", content, api: "openai-completions", provider: "strata", model: "q", stopReason, usage, timestamp: ++t });
  for (let n = 0; n < turns; n++) {
    sm.appendMessage({ role: "user", content: [{ type: "text", text: `ask ${n}: please do step ${n}` }], timestamp: ++t } as never);
    const read = n % 2 === 0;
    const id = `call${n}`;
    const args = read ? { path: `src/f${n % 6}.ts` } : { command: `npm test -- ${n % 3}` };
    sm.appendMessage(assistant([{ type: "thinking", thinking: `thinking about ${n}` }, { type: "toolCall", id, name: read ? "read" : "bash", arguments: args }], "toolUse") as never);
    sm.appendMessage({ role: "toolResult", toolCallId: id, toolName: read ? "read" : "bash", content: [{ type: "text", text: `${big(`out${n}`, 80)}\nresult ${n}: ok` }], isError: false, timestamp: ++t } as never);
    const usage = n === turns - 1 ? { ...ZERO, input: lastUsage - 200, output: 200, totalTokens: lastUsage } : ZERO;
    sm.appendMessage(assistant([{ type: "text", text: `done with step ${n}` }], "stop", usage) as never);
  }
  return sm;
}

function ctxFor(sm: SessionManager, notes: string[] = []) {
  return {
    sessionManager: sm,
    model: { provider: "rooter", id: "auto", baseUrl: "http://main/v1", contextWindow: 131072 },
    cwd: "/work",
    getContextUsage: () => ({ tokens: null, contextWindow: 131072 }),
    getSystemPrompt: () => "You are a coding agent.",
    isIdle: () => true,
    ui: { notify: (text: string) => notes.push(text) },
  };
}

const boundaryEvent = (sm: SessionManager, entries: unknown[] = []) => ({ type: "turn_end", outcome: "completed", entries, context: { contextEntries: sm.buildSessionProjection().entries } });

function load(config: Partial<ContextPrepConfig> = {}, backgroundConfig?: () => any) {
  const dir = tempDir();
  const cfg = { ...defaultConfig(), logFile: join(dir, "context-prep.log"), ...config };
  const pi = createFakePi();
  createContextPrep({ config: () => cfg, backgroundConfig: backgroundConfig ?? (() => undefined) })(pi as never);
  const fire = async (sm: SessionManager, entries: unknown[] = []) => (await pi.handlersFor("turn_end")[0](boundaryEvent(sm, entries), ctxFor(sm))) as { entries: any[] } | undefined;
  return { pi, cfg, fire, log: () => (() => { try { return readFileSync(cfg.logFile, "utf8"); } catch { return ""; } })() };
}

/** What the provider is handed: Pi's projection, converted. */
const llm = (sm: SessionManager) => convertToLlm(sm.buildSessionProjection().messages as never) as any[];
const applyDrafts = (sm: SessionManager, drafts: any[]) => drafts.forEach((d) => sm.appendContextEdit(d.targetId, d.replacement));

describe("context-prep config", () => {
  it("defaults to the bench's settings, enabled, when the file is missing", () => {
    const config = loadConfig({ PI_CODING_AGENT_DIR: "/nonexistent/x" }, () => undefined);
    expect(config).toMatchObject({ enabled: true, triggerTokens: 64_000, budgetTokens: 40_000, recencyTokens: 20_000, collapseRepeats: true });
    expect(config.logFile).toBe("/nonexistent/x/context-prep.log");
  });

  it("reads overrides, ignores wrong types and a broken file", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "context-prep.json"), JSON.stringify({ enabled: false, triggerTokens: 50000, budgetTokens: "x", collapseRepeats: false }));
    expect(loadConfig({ PI_CODING_AGENT_DIR: dir })).toMatchObject({ enabled: false, triggerTokens: 50000, budgetTokens: 40000, collapseRepeats: false });
    writeFileSync(join(dir, "context-prep.json"), "{nope");
    expect(loadConfig({ PI_CODING_AGENT_DIR: dir }).enabled).toBe(true);
  });
});

describe("context size", () => {
  it("uses the last response's usage plus the estimate of what followed, and the scaled estimate once an edit makes it stale", () => {
    const sm = session(4, 50_000);
    const size = contextSize(sm.buildSessionProjection().entries as never);
    expect(size).toMatchObject({ tokens: 50_000, source: "usage" });
    const target = sm.getBranch().find((e: any) => e.type === "message" && e.message.role === "toolResult")!;
    sm.appendContextEdit(target.id, { content: [{ type: "text", text: "stub" }] });
    const stale = contextSize(sm.buildSessionProjection().entries as never);
    expect(stale.source).toBe("estimate");
    expect(stale.staleAfter).toBe("context_edit");
    expect(stale.tokens).toBe(Math.ceil(stale.estimate * 1.3));
  });
});

describe("trigger and hysteresis", () => {
  const cfg = { enabled: true, triggerTokens: 64_000 };
  const size = (tokens: number, extra = {}) => ({ tokens, source: "usage" as const, estimate: tokens, ...extra });

  it("fires only above the trigger", () => {
    expect(shouldFire(cfg, newTriggerState(), size(64_000)).fire).toBe(false);
    expect(shouldFire(cfg, newTriggerState(), size(64_001)).fire).toBe(true);
  });

  it("waits for a response that counts the last edit, so it fires once per growth step", () => {
    expect(shouldFire(cfg, newTriggerState(), size(90_000, { source: "estimate", staleAfter: "context_edit" })).fire).toBe(false);
  });

  it("after a prep that fell short, waits for real growth instead of retrying every turn", () => {
    const short = { tokensBefore: 70_000, tokensAfter: 66_000 } as any;
    const arm = nextArm(short, true, 64_000);
    expect(arm).toBe(74_000);
    const state = { ...newTriggerState(), armAbove: arm };
    expect(shouldFire(cfg, state, size(70_000)).fire).toBe(false);
    expect(shouldFire(cfg, state, size(74_001)).fire).toBe(true);
    // Landing well under the trigger re-arms at the trigger itself.
    expect(nextArm({ tokensBefore: 70_000, tokensAfter: 40_000 } as any, true, 64_000)).toBe(0);
  });

  it("honours /prep off over everything, and /prep now over the trigger and the disabled flag", () => {
    expect(shouldFire(cfg, { ...newTriggerState(), off: true, force: true }, size(100_000)).fire).toBe(false);
    expect(shouldFire({ ...cfg, enabled: false }, { ...newTriggerState(), force: true }, size(1_000)).fire).toBe(true);
  });

  it("does not apply a plan that saves too little unless forced", () => {
    const plan = { edits: [{}], tokensBefore: 70_000, tokensAfter: 68_000 } as any;
    expect(worthApplying(plan, false)).toBe(false);
    expect(worthApplying(plan, true)).toBe(true);
    expect(worthApplying({ ...plan, edits: [] }, true)).toBe(false);
  });
});

describe("planPrep", () => {
  const cfg = { budgetTokens: 40_000, recencyTokens: 20_000, collapseRepeats: true };

  it("targets only tool results, never the protected tail, and meets the budget when it can", () => {
    const sm = session(40, 80_000);
    const entries = sm.buildSessionProjection().entries as never;
    const items = prepItems(entries);
    const plan = planPrep(items, contextSize(entries), cfg);
    const byId = new Map(sm.getBranch().map((e: any) => [e.id, e]));
    expect(plan.edits.length).toBeGreaterThan(0);
    for (const edit of plan.edits) {
      expect((byId.get(edit.targetId) as any).message.role).toBe("toolResult");
      expect(edit.replacement).not.toBeNull();
    }
    // The protected tail: no target among the items whose start is within the last 20k estimated tokens.
    let acc = 0;
    const protectedIds = new Set<string>();
    for (let i = items.length - 1; i >= 0; i--) {
      if (acc < cfg.recencyTokens && items[i].id) protectedIds.add(items[i].id!);
      acc += estimateRendered(items[i].message as Message);
    }
    for (const edit of plan.edits) expect(protectedIds.has(edit.targetId)).toBe(false);
    expect(plan.tokensAfter).toBeLessThan(plan.tokensBefore);
    expect(plan.reasons.repeated + plan.reasons.superseded + plan.reasons.elided).toBe(plan.edits.length);
    expect(plan.reasons.repeated).toBeGreaterThan(0);
    expect(plan.reasons.superseded).toBeGreaterThan(0);
  });

  it("is idempotent: once its edits are applied, the next plan stubs nothing new", () => {
    const sm = session(40, 80_000);
    const first = planPrep(prepItems(sm.buildSessionProjection().entries as never), contextSize(sm.buildSessionProjection().entries as never), cfg);
    applyDrafts(sm, first.edits);
    const entries = sm.buildSessionProjection().entries as never;
    const again = planPrep(prepItems(entries), contextSize(entries), cfg);
    const firstTargets = new Set(first.edits.map((e) => e.targetId));
    for (const edit of again.edits) expect(firstTargets.has(edit.targetId)).toBe(false);
  });
});

describe("context-prep extension, end to end through Pi's own projection", () => {
  it("shrinks the projected context, keeps every call paired with its result, and leaves the recent tail byte-identical", async () => {
    const sm = session(60, 90_000);
    const before = llm(sm);
    const { fire, log } = load();
    const result = await fire(sm);
    expect(result?.entries.length).toBeGreaterThan(0);
    applyDrafts(sm, result!.entries);
    const after = llm(sm);

    // Same messages, same roles, same order: only tool result content changed.
    expect(after.map((m) => m.role)).toEqual(before.map((m) => m.role));
    const size = (list: any[]) => list.reduce((s, m) => s + estimateRendered(m), 0);
    expect(size(after)).toBeLessThan(size(before) * 0.75);
    after.forEach((m, i) => {
      if (m.role !== "toolResult") expect(JSON.stringify(m)).toBe(JSON.stringify(before[i]));
      else expect(m.toolCallId).toBe(before[i].toolCallId);
    });
    // Every tool call has its result, right after it.
    after.forEach((m, i) => {
      if (m.role !== "assistant") return;
      for (const block of m.content.filter((b: any) => b.type === "toolCall")) expect(after[i + 1]).toMatchObject({ role: "toolResult", toolCallId: block.id });
    });
    // The last 20k estimated tokens, byte for byte.
    let acc = 0;
    let k = before.length;
    while (k > 0 && acc < 20_000) acc += estimateRendered(before[--k]);
    expect(JSON.stringify(after.slice(k))).toBe(JSON.stringify(before.slice(k)));

    // The log: sizes and counts, no transcript content.
    const text = log();
    expect(text).toMatch(/applied \(auto\); session \S+; tokens 90000 -> ~\d+ \(usage\); estimate \d+ -> \d+; stubbed \d+: superseded \d+, repeated \d+, elided \d+/);
    expect(text).not.toMatch(/padding|ask \d|step \d/);
  });

  it("fires once per growth step: not again at the next boundary, nor until the context passes the trigger again", async () => {
    const sm = session(60, 90_000);
    const { fire } = load();
    applyDrafts(sm, (await fire(sm))!.entries);
    expect(await fire(sm)).toBeUndefined(); // usage is stale: no response has counted the edits yet
    // A response that counts the edited context, under the trigger.
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "next" }], timestamp: 1 } as never);
    sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }], api: "openai-completions", provider: "strata", model: "q", stopReason: "stop", usage: { ...ZERO, input: 45_000, totalTokens: 45_000 }, timestamp: 2 } as never);
    expect(await fire(sm)).toBeUndefined();
  });

  it("does nothing below the trigger, when disabled, or when a compaction is pending at the boundary", async () => {
    expect(await load().fire(session(60, 50_000))).toBeUndefined();
    expect(await load({ enabled: false }).fire(session(60, 90_000))).toBeUndefined();
    expect(await load().fire(session(60, 90_000), [{ type: "compaction", summary: "s", firstKeptEntryId: null }])).toBeUndefined();
  });

  it("keeps drafts other extensions returned at the same boundary", async () => {
    const custom = { type: "custom", customType: "x", data: 1 };
    const result = await load().fire(session(60, 90_000), [custom]);
    expect(result?.entries[0]).toBe(custom);
  });

  it("yields to background-compaction past its start threshold, but only on a rooter model", async () => {
    const bg = () => ({ ...backgroundDefaults({ PI_CODING_AGENT_DIR: "/nonexistent/x" }), enabled: true, modelBaseUrls: ["http://main/v1"] });
    const { fire, log } = load({}, bg);
    // 70% of 131072 is 91750: 95k is past it, 90k is not.
    expect(await fire(session(60, 95_000))).toBeUndefined();
    expect(log()).toMatch(/yielding to background-compaction/);
    expect((await fire(session(60, 90_000)))?.entries.length).toBeGreaterThan(0);

    // A direct provider (deepseek via OpenRouter) with the same baseUrl is not background-compaction's session.
    const { pi, fire: fire2, log: log2 } = load({}, bg);
    const sm = session(60, 95_000);
    const direct = ctxFor(sm);
    direct.model = { ...direct.model, provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214" };
    const result = await pi.handlersFor("turn_end")[0](boundaryEvent(sm), direct);
    expect(result?.entries.length).toBeGreaterThan(0);
    expect(log2()).not.toContain("yielding to background-compaction");
  });

  it("/prep shows a dry run, /prep off stops it for the session, /prep now forces it under the trigger", async () => {
    const sm = session(60, 30_000);
    const { pi, fire } = load();
    const notes: string[] = [];
    const prep = pi.commands.get("prep")!;
    await prep.handler!("", ctxFor(sm, notes) as never);
    expect(notes.at(-1)).toMatch(/next prep would stub \d+ tool outputs/);
    expect(await fire(sm)).toBeUndefined();
    await prep.handler!("now", ctxFor(sm, notes) as never);
    expect(notes.at(-1)).toMatch(/end of the next turn/);
    const forced = await fire(sm);
    expect(forced?.entries.length).toBeGreaterThan(0);
    await prep.handler!("off", ctxFor(sm, notes) as never);
    await prep.handler!("now", ctxFor(sm, notes) as never);
    expect(notes.at(-1)).toMatch(/off for this session/);
    expect(await load().fire(session(60, 90_000))).toBeDefined();
  });

  it("stands down on a Pi that hands no boundary entries", async () => {
    const sm = session(60, 90_000);
    const { pi, log } = load();
    expect(await pi.handlersFor("turn_end")[0]({ type: "turn_end" }, ctxFor(sm))).toBeUndefined();
    expect(log()).toMatch(/standing down/);
  });
});
