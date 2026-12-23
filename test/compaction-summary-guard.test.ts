import { beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { createFakePi, createContext } from "./harness.ts";
import { idleCompactionInstructions } from "../lib/compaction.ts";
import {
  applyRetractions,
  claimedValues,
  collectRetractions,
  findUncitedNumbers,
} from "../lib/retractions.ts";

const MODULE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../extensions/compaction-summary-guard.ts",
);

// The guard's whole job is to call Pi's own compaction with different request parameters, so the
// summarisation call itself is the one thing this suite has to stand in for. Everything else in the
// module (including the CompactionResult type it returns) is the real package.
const mockCompact = vi.fn();

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, compact: mockCompact };
});

const SUMMARY_TARGET_TOKENS = 4000;
const SUMMARY_OUTPUT_TOKENS = 8192;
// Mirrors the extension's own derivation, so a test that measures the trim boundary in characters is
// using the same number the guard is.
const SUMMARY_MAX_CHARS = SUMMARY_TARGET_TOKENS * 4;

function makeCompaction(
  summary: string,
  usage: Record<string, number> = { output: 900 },
) {
  return {
    summary,
    firstKeptEntryId: "entry-7",
    tokensBefore: 120000,
    usage,
    details: { readFiles: ["/work/old.ts"], modifiedFiles: [] },
  };
}

function makePreparation() {
  return {
    firstKeptEntryId: "entry-7",
    messagesToSummarize: [
      {
        role: "user",
        // Real pi messages carry a millisecond timestamp, and a retraction record needs it: a claim is dated by
        // the message that made it.
        timestamp: Date.parse("2026-11-30T11:00:00Z"),
        content: [{ type: "text", text: "do the thing" }],
      },
    ],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 120000,
    previousSummary: "earlier summary of the same task",
    fileOps: {
      read: new Set<string>(["/work/kept.ts"]),
      written: new Set<string>(),
      edited: new Set<string>(),
    },
    // The session's real settings: a threshold of 16384 reserve tokens, which is what makes the
    // default 13107-token cap too small for a reasoning model.
    settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 12000 },
  };
}

function makeEvent(
  options: {
    aborted?: boolean;
    customInstructions?: string;
    branchEntries?: unknown[];
  } = {},
) {
  const controller = new AbortController();
  if (options.aborted) controller.abort();
  return {
    type: "session_before_compact",
    preparation: makePreparation(),
    branchEntries: options.branchEntries ?? [],
    customInstructions: options.customInstructions,
    reason: "threshold",
    willRetry: false,
    signal: controller.signal,
  };
}

async function load() {
  vi.resetModules();
  const mod = await import(MODULE);
  const pi = createFakePi();
  mod.default(pi as any);
  return pi;
}

/** Run the guard, returning the result it handed Pi plus the context it ran in. */
async function run(
  event: ReturnType<typeof makeEvent>,
  options: Parameters<typeof createContext>[0] = {},
) {
  const pi = await load();
  const { context, ui, calls } = createContext({
    model: { provider: "sushi", id: "qwen3.8-flash-next", maxTokens: 32000 },
    // A cwd of its own: every ladder run now writes a phase row, and a shared `/work` would leave rows behind for
    // the next file to read.
    cwd: mkdtempSync(path.join(tmpdir(), "pi-ed-ladder-")),
    ...options,
  });
  const [result] = await pi.emit("session_before_compact", event, context);
  return { result, ui, context, event, calls };
}

const GOOD = "goal: ship it; state: tests green; next: push";

beforeEach(() => {
  mockCompact.mockReset();
  mockCompact.mockResolvedValue(makeCompaction(GOOD));
});

describe("compaction summary guard", () => {
  it("summarises with a bounded response and no thinking", async () => {
    const { calls, event, result } = await run(makeEvent());
    expect(result).toEqual({
      compaction: expect.objectContaining({ summary: GOOD }),
    });
    expect(mockCompact).toHaveBeenCalledTimes(1);

    const args = mockCompact.mock.calls[0]!;
    expect(args[1]).toMatchObject({ id: "qwen3.8-flash-next" });
    expect(args[2]).toBe("test-api-key");
    // reserveTokens is kept on the copy so the session's real trigger threshold stays untouched; the
    // response cap is sent explicitly on the summary request because Pi core does not pass it.
    expect(args[0].settings.reserveTokens).toBe(
      Math.ceil(SUMMARY_OUTPUT_TOKENS / 0.8),
    );
    expect(event.preparation.settings.reserveTokens).toBe(16384);
    // The preparation handed to Pi is a copy, so the session's settings are untouched.
    expect(args[0]).not.toBe(event.preparation);
    expect(args[5]).toBe(event.signal);
    expect(args[6]).toBe("off");
    expect(args[7]).toBeTypeOf("function");
    // Invoke the wrapped stream function compact() will use and verify the wire request carries maxTokens.
    args[7](
      { provider: "openrouter", id: "deepseek-v4.1-flash-1214" },
      { messages: [] },
      { sessionId: "sess-1", maxTokens: 999_999, signal: event.signal },
    );
    const streamCall = calls.find((c: any) => c.name === "modelRegistry.streamSimple");
    expect(streamCall?.args[2]).toMatchObject({
      maxTokens: SUMMARY_OUTPUT_TOKENS,
      sessionId: "sess-1",
      signal: event.signal,
    });
  });

  it("keeps the caller's focus and adds the length budget", async () => {
    await run(makeEvent({ customInstructions: "focus on the deploy" }));
    const instructions = mockCompact.mock.calls[0]![4] as string;
    expect(instructions.startsWith("focus on the deploy\n\n")).toBe(true);
    expect(instructions).toContain(
      `Length budget (hard requirement): keep the whole summary under ${SUMMARY_TARGET_TOKENS} tokens`,
    );
    expect(instructions).toContain(
      "never let it grow just because the conversation or a previous summary is long",
    );
  });

  it("passes the model's auth, headers and env through", async () => {
    const { result } = await run(makeEvent(), {
      apiKeyResult: {
        ok: true,
        apiKey: "sk-from-registry",
        headers: {
          "x-provider": "laya",
          "x-numeric": 7 as unknown as string,
          "x-null": null as unknown as string,
        },
        env: { LAYA_KEY: "sk-from-registry" },
      },
    });
    const args = mockCompact.mock.calls[0]!;
    // Only string header values survive: the rest would be rejected by the provider anyway.
    expect(args[3]).toEqual({ "x-provider": "laya" });
    expect(args[8]).toEqual({ LAYA_KEY: "sk-from-registry" });
    expect(result).toBeDefined();
  });

  it("leaves the headers argument undefined when the registry returned none", async () => {
    await run(makeEvent());
    expect(mockCompact.mock.calls[0]![3]).toBeUndefined();
  });

  it("falls back to Pi's default compaction when the model has no auth", async () => {
    const { result, ui } = await run(makeEvent(), {
      apiKeyResult: { ok: false, error: "no key" },
    });
    expect(mockCompact).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
    expect(ui.notifications.map((n) => n.message)).toEqual([
      "Compaction summary guard: no auth for sushi/qwen3.8-flash-next, using default compaction",
    ]);
    expect(ui.notifications[0]!.level).toBe("warning");
  });

  it("does nothing without a model, or when the run is already aborted", async () => {
    const noModel = await run(makeEvent(), { model: undefined });
    expect(noModel.result).toBeUndefined();
    expect(mockCompact).not.toHaveBeenCalled();

    const aborted = await run(makeEvent({ aborted: true }));
    expect(aborted.result).toBeUndefined();
    expect(mockCompact).not.toHaveBeenCalled();
    expect(aborted.ui.notifications).toHaveLength(0);
  });

  it("compresses an oversized summary instead of failing compaction", async () => {
    mockCompact
      .mockResolvedValueOnce(makeCompaction(GOOD, { output: 9000 }))
      .mockResolvedValueOnce(makeCompaction("shorter", { output: 1800 }));

    const { result, ui } = await run(makeEvent());

    expect(result).toEqual({
      compaction: expect.objectContaining({ summary: "shorter" }),
    });
    expect(mockCompact).toHaveBeenCalledTimes(2);
    expect(mockCompact.mock.calls[1]![4]).toContain(
      "Rewrite it from scratch, targeting under 2000 tokens",
    );
    expect(ui.notifications.map((n) => n.message)).toEqual([
      "Compaction summary compressed to budget after 1 retries in threshold compaction",
    ]);
  });

  // The case that kept firing in practice: ~5000 against a 4000 budget. The old code retried twice and
  // then fell back to the default path, which is the thing this extension exists to avoid.
  it("accepts a slightly over-budget summary instead of spending two more calls", async () => {
    mockCompact.mockResolvedValue(
      makeCompaction(GOOD, {
        output: Math.round(SUMMARY_TARGET_TOKENS * 1.25),
      }),
    );
    const { result, ui } = await run(makeEvent());

    expect(result).toEqual({
      compaction: expect.objectContaining({ summary: GOOD }),
    });
    expect(mockCompact).toHaveBeenCalledTimes(1);
    expect(ui.notifications.map((n) => n.message)).toEqual([
      "Compaction summary guard: summary used 5000 output tokens (limit 4000); accepted rather than spending two more summarisation calls",
    ]);
    expect(ui.notifications.at(-1)!.level).toBe("info");
  });

  it("applies the same tolerance to the length estimate when there is no usage", async () => {
    const slightlyOver = "y".repeat(
      Math.round(SUMMARY_TARGET_TOKENS * 1.25) * 4,
    );
    mockCompact.mockResolvedValue(makeCompaction(slightlyOver, {}));
    const { result } = await run(makeEvent());
    expect(result).toEqual({
      compaction: expect.objectContaining({ summary: slightlyOver }),
    });
    expect(mockCompact).toHaveBeenCalledTimes(1);
  });

  it("takes the second, harder compression when the first is still too long", async () => {
    mockCompact
      .mockResolvedValueOnce(makeCompaction(GOOD, { output: 9000 }))
      .mockResolvedValueOnce(makeCompaction(GOOD, { output: 8000 }))
      .mockResolvedValueOnce(makeCompaction("tiny", { output: 400 }));

    const { result } = await run(makeEvent());
    expect(result).toEqual({
      compaction: expect.objectContaining({ summary: "tiny" }),
    });
    expect(mockCompact).toHaveBeenCalledTimes(3);
    expect(mockCompact.mock.calls[2]![4]).toContain("at most 1000 tokens");
  });

  it("judges oversize by length when the provider reports no usage", async () => {
    const oversized = "y".repeat(SUMMARY_TARGET_TOKENS * 4 * 3);
    mockCompact
      .mockResolvedValueOnce(makeCompaction(oversized, {}))
      .mockResolvedValueOnce(makeCompaction(GOOD, {}));
    const { result } = await run(makeEvent());
    expect(result).toEqual({
      compaction: expect.objectContaining({ summary: GOOD }),
    });
    expect(mockCompact).toHaveBeenCalledTimes(2);
  });

  // The behaviour change. An over-budget summary is still a summary, and the alternative is Pi's
  // default compaction, which is the path that was failing on the token cap.
  it("keeps the over-budget summary rather than falling back to default compaction", async () => {
    mockCompact.mockResolvedValue(makeCompaction(GOOD, { output: 9999 }));
    const { result, ui } = await run(makeEvent());

    expect(result).toEqual({
      compaction: expect.objectContaining({ summary: GOOD }),
    });
    expect(mockCompact).toHaveBeenCalledTimes(3);
    expect(ui.notifications.at(-1)?.message).toBe(
      `Compaction summary guard: summary used 9999 output tokens (limit 4000); using the ${Math.ceil(GOOD.length / 4)}-token summary rather than default compaction`,
    );
    expect(ui.notifications.at(-1)!.level).toBe("warning");
  });

  it("keeps the smallest summary it managed, not the last one", async () => {
    mockCompact
      .mockResolvedValueOnce(makeCompaction("x".repeat(9000), { output: 9000 }))
      .mockResolvedValueOnce(makeCompaction("y".repeat(6000), { output: 6000 }))
      .mockResolvedValueOnce(
        makeCompaction("z".repeat(30000), { output: 30000 }),
      );
    const { result } = await run(makeEvent());

    expect(result).toEqual({
      compaction: expect.objectContaining({
        summary: expect.stringContaining("y".repeat(500)),
      }),
    });
    expect((result as any).compaction.summary).not.toContain("z".repeat(500));
  });

  it("trims a summary that is silly rather than passing it through whole", async () => {
    const huge = Array.from(
      { length: 500 },
      (_, i) => `line ${i}: ${"x".repeat(80)}`,
    ).join("\n");
    expect(huge.length).toBeGreaterThan(SUMMARY_MAX_CHARS * 2);
    mockCompact.mockResolvedValue(makeCompaction(huge, { output: 60000 }));
    const { result, ui } = await run(makeEvent());

    const summary = (result as any).compaction.summary as string;
    expect(summary.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    expect(summary).toContain(
      "truncated by compaction-summary-guard to fit the 4000-token budget",
    );
    // A line boundary, not a character count: the tail of the last kept line is intact.
    expect(
      summary
        .split("\n")
        .every(
          (line) =>
            /^line \d+: x{80}$/.test(line) ||
            line === "" ||
            line.startsWith("(truncated"),
        ),
    ).toBe(true);
    expect(ui.notifications.at(-1)?.message).toContain("trimmed to budget");
  });

  it("still falls back when there is no summary to keep", async () => {
    mockCompact.mockRejectedValue(new Error("429 rate limited"));
    const { result, ui } = await run(makeEvent());
    expect(result).toBeUndefined();
    expect(ui.notifications.at(-1)?.message).toContain(
      "falling back to default compaction",
    );
  });

  it("does not retry an empty summary", async () => {
    mockCompact.mockResolvedValue(makeCompaction("   ", { output: 10 }));
    const { result, ui } = await run(makeEvent());
    expect(result).toBeUndefined();
    expect(mockCompact).toHaveBeenCalledTimes(1);
    expect(ui.notifications.at(-1)?.message).toContain(
      "summary was empty; falling back to default compaction",
    );
  });

  it("retries the token-cap failure that started all of this", async () => {
    mockCompact
      .mockRejectedValueOnce(
        new Error(
          "Summarization failed: generation hit the token cap and the summary is incomplete",
        ),
      )
      .mockResolvedValueOnce(makeCompaction(GOOD));

    const { result, ui } = await run(makeEvent());
    expect(result).toEqual({
      compaction: expect.objectContaining({ summary: GOOD }),
    });
    expect(mockCompact).toHaveBeenCalledTimes(2);
    // The second attempt is the COMPRESS_HARDER one, and the success is reported.
    expect(mockCompact.mock.calls[1]![4]).toContain(
      "Rewrite it from scratch, targeting under 2000 tokens",
    );
    expect(ui.notifications.map((n) => n.message)).toEqual([
      "Compaction summary compressed to budget after 1 retries in threshold compaction",
    ]);
  });

  it("does not retry an unrelated failure", async () => {
    mockCompact.mockRejectedValue(new Error("429 rate limited"));
    const { result, ui } = await run(makeEvent());
    expect(result).toBeUndefined();
    expect(mockCompact).toHaveBeenCalledTimes(1);
    expect(ui.notifications.at(-1)?.message).toContain(
      "429 rate limited; falling back to default compaction",
    );
  });

  it("stops retrying when the run is aborted mid-flight", async () => {
    const controller = new AbortController();
    mockCompact.mockImplementation(async () => {
      controller.abort();
      throw new Error("generation hit the token cap");
    });
    const event = makeEvent();
    event.signal = controller.signal;

    const { result, ui } = await run(event);
    expect(result).toBeUndefined();
    expect(mockCompact).toHaveBeenCalledTimes(1);
    // Aborted means the user moved on, not that the guard failed: stay quiet.
    expect(ui.notifications).toHaveLength(0);
  });

  it("uses Pi's own request retry policy for the summarisation call", async () => {
    await run(makeEvent());
    expect(mockCompact.mock.calls[0]![9]).toEqual({
      enabled: true,
      maxRetries: 2,
      baseDelayMs: 2000,
      maxAgentDelayMs: 15000,
    });
  });

  it("carries the previous compaction's file lists forward", async () => {
    const branchEntries = [
      { type: "message", message: { role: "user" } },
      {
        type: "compaction",
        summary: "older",
        details: {
          readFiles: ["/work/older.ts"],
          modifiedFiles: ["/work/older-edit.ts"],
        },
      },
      {
        type: "compaction",
        summary: "newest",
        details: {
          readFiles: ["/work/newest.ts", 42],
          modifiedFiles: "not an array",
        },
      },
    ];
    const { result } = await run(makeEvent({ branchEntries }));

    const prepared = mockCompact.mock.calls[0]![0];
    expect([...prepared.fileOps.read]).toEqual([
      "/work/kept.ts",
      "/work/newest.ts",
    ]);
    expect([...prepared.fileOps.edited]).toEqual([]);
    // Only the newest previous compaction is merged; Pi already carries anything older than that.
    expect(prepared.fileOps.read).not.toContain("/work/older.ts");
    expect(result).toBeDefined();
  });

  it("tolerates a compaction entry with no details at all", async () => {
    const { result } = await run(
      makeEvent({ branchEntries: [{ type: "compaction" }] }),
    );
    expect(result).toBeDefined();
    expect([...mockCompact.mock.calls[0]![0].fileOps.read]).toEqual([
      "/work/kept.ts",
    ]);
  });

  it("merges the file lists even when it cannot summarise", async () => {
    // The merge happens before the auth check, and it mutates the preparation in place, so a
    // fallback compaction still carries the files forward.
    const event = makeEvent({
      branchEntries: [
        { type: "compaction", details: { readFiles: ["/x.ts"] } },
      ],
    });
    const { result } = await run(event, {
      apiKeyResult: { ok: false, error: "no key" },
    });
    expect(result).toBeUndefined();
    expect(mockCompact).not.toHaveBeenCalled();
    expect([...event.preparation.fileOps.read]).toEqual([
      "/work/kept.ts",
      "/x.ts",
    ]);
  });

  describe("one attempt, when the request asks for one", () => {
    it("spends a single summarisation call on the idle scheduler's request", async () => {
      // Over budget on purpose. The ladder exists to fix that, and declining it is the whole point: the
      // single-attempt path has to land on the budget handling rather than on a second call.
      const long = makeCompaction("line: ".repeat(1500), { output: 9000 });
      mockCompact.mockResolvedValue(long);
      const { result, ui } = await run(
        makeEvent({ customInstructions: idleCompactionInstructions() }),
      );

      expect(mockCompact).toHaveBeenCalledTimes(1);
      expect(result?.compaction.summary).toBe(long.summary);
      const last = ui.notifications.at(-1);
      expect(last?.level).toBe("warning");
      expect(last?.message).toContain("using the");
    });

    it("trims a single attempt that came back silly", async () => {
      const huge = makeCompaction("x".repeat(40000), { output: 11000 });
      mockCompact.mockResolvedValue(huge);
      const { result } = await run(
        makeEvent({ customInstructions: idleCompactionInstructions() }),
      );

      expect(mockCompact).toHaveBeenCalledTimes(1);
      const summary = result?.compaction.summary ?? "";
      expect(summary).toContain("truncated by compaction-summary-guard");
      expect(summary.length).toBeLessThan(SUMMARY_MAX_CHARS + 200);
    });

    it("accepts a slightly over-budget single attempt exactly as it accepts a slightly over-budget ladder run", async () => {
      // 5000 output tokens is inside the 1.3x tolerance, so this is the same decision the ladder makes after its
      // first run - which is the only reason declining the ladder is safe.
      const soft = makeCompaction("y".repeat(5000), { output: 5000 });
      mockCompact.mockResolvedValue(soft);
      const { result, ui } = await run(
        makeEvent({ customInstructions: idleCompactionInstructions() }),
      );

      expect(mockCompact).toHaveBeenCalledTimes(1);
      expect(result?.compaction.summary).toBe(soft.summary);
      expect(ui.notifications.at(-1)?.message).toContain(
        "accepted rather than spending two more summarisation calls",
      );
    });

    it("honours the plain-English request too", async () => {
      mockCompact.mockResolvedValue(
        makeCompaction("z".repeat(9000), { output: 9000 }),
      );
      await run(
        makeEvent({
          customInstructions: "keep it short: single summarisation attempt",
        }),
      );
      expect(mockCompact).toHaveBeenCalledTimes(1);
    });

    it("keeps the ladder for a compaction nobody asked to shortcut", async () => {
      mockCompact.mockResolvedValue(
        makeCompaction("w".repeat(9000), { output: 9000 }),
      );
      await run(makeEvent({ customInstructions: "focus on the deployment" }));
      expect(mockCompact).toHaveBeenCalledTimes(3);
    });

    it("does not shortcut an aborted run into a call it will not use", async () => {
      const event = makeEvent({
        aborted: true,
        customInstructions: idleCompactionInstructions(),
      });
      const { result } = await run(event);
      expect(result).toBeUndefined();
      expect(mockCompact).not.toHaveBeenCalled();
    });
  });
});

/**
 * The failure this guard exists to stop: a retracted number coming back as a summary assertion.
 *
 * Counted, not imagined, in pi-bot's 2026-11-30 transcript (15,315 entries): 23 of 32 chat posts in 24 h opened
 * as a correction, and the 12:29:55Z compaction of a window that had corrected a prompt-size figure eight minutes
 * earlier asserted "Fleet prompts (92k-271k) straddle this line" with no retraction anywhere in it. Fifteen
 * minutes later a post corrected the figure again, starting from the number the summary had revived. These
 * fixtures are that shape on purpose.
 */
const CORRECTION =
  "Correction 12:21:49Z: the 92k-225k band came from a different log than live per-call prompt sizes; the live band is 68k-75k measured in .pi/telemetry/events.jsonl";

/** A window that claims a figure at T1 and retracts it at T2, which is then compacted at T3. */
function claimThenRetract(event: ReturnType<typeof makeEvent>) {
  event.preparation.messagesToSummarize = [
    {
      role: "user",
      timestamp: Date.parse("2026-11-30T11:49:40Z"),
      content: [{ type: "text", text: "do our prompts clear the cache bar?" }],
    },
    {
      role: "assistant",
      timestamp: Date.parse("2026-11-30T11:50:01Z"),
      content: [
        {
          type: "text",
          text: "Fleet prompts are 92k-225k, so about half clear it.",
        },
      ],
    },
    {
      role: "assistant",
      timestamp: Date.parse("2026-11-30T12:21:49Z"),
      content: [{ type: "text", text: CORRECTION }],
    },
  ];
  return event;
}

describe("retractions surviving compaction", () => {
  it("keeps the retraction and drops the assertion it killed", async () => {
    // The summary the model really wrote in that session, in the same shape: the dead band asserted flat out.
    mockCompact.mockResolvedValue(
      makeCompaction(
        [
          "Goal: work out whether fleet prompts clear the cache bar.",
          "- Fleet prompts (92k-271k) straddle this line.",
          "- Next: decide whether warming is worth the GPU.",
        ].join("\n"),
      ),
    );

    const { result, ui } = await run(claimThenRetract(makeEvent()));
    const summary = (result as any).compaction.summary as string;

    expect(summary).toContain("## Retracted — do not use");
    // Both ends, because the withdrawal alone cannot answer the two questions the next turn asks: which post to
    // correct, and how long the figure stood. There is no message id available to a compaction handler
    // (`CompactionPreparation` hands over bodies and timestamps, not session entry ids), so the locator is the
    // claim's own sentence, which is greppable in the session log.
    expect(summary).toContain(
      '- 92k-225k -> 68k-75k; wrong: band came from a different log than live per-call prompt sizes; claimed 11:50:01Z "Fleet prompts are 92k-225k, so about half clear it."; retracted 12:21:49Z',
    );
    // Matched as numbers, not as strings: the summary wrote 92k-271k, the retraction was 92k-225k, and the 92000
    // they share is what makes the figure illegal. One summarisation call, no retry needed.
    expect(summary).not.toContain("92k-271k");
    expect(summary).toContain("[retracted]-271k");
    expect(summary.split("## Retracted")[0]).not.toContain("92k");
    expect(mockCompact).toHaveBeenCalledTimes(1);
    expect(ui.notifications.map((n) => n.message)).toEqual([
      expect.stringContaining(
        "struck 1 value(s) this window retracted (92k, 225k)",
      ),
    ]);
  });

  it("survives the 4000 to 2000 to 1000 ladder, which is the path that used to lose it", async () => {
    const event = makeEvent();
    event.preparation.previousSummary = [
      "Goal: cache economics.",
      "- Bar formula measured in hack/cache-warm-trace/UPSTREAM.md:563",
      "",
      "## Retracted — do not use",
      "- 92k-225k -> 68k-75k; wrong: came from a different log than live per-call prompt sizes; retracted 12:21:49Z",
      "- 1.2M -> 50.2M; wrong because the 1% figure came from a dead model; retracted 03:24Z",
    ].join("\n");

    // Three attempts, all over budget, none of them carrying the section, each still restating a dead value.
    const rambling = (tag: string) =>
      [
        `- 1.2M tokens were cached and ${tag} shows 92k of it`,
        ...Array.from(
          { length: 260 },
          (_, i) => `line ${i}: ${"x".repeat(60)}`,
        ),
      ].join("\n");
    mockCompact
      .mockResolvedValueOnce(
        makeCompaction(rambling("first"), { output: 60000 }),
      )
      .mockResolvedValueOnce(
        makeCompaction(rambling("second"), { output: 52000 }),
      )
      .mockResolvedValueOnce(
        makeCompaction(rambling("third"), { output: 44000 }),
      );

    const { result } = await run(event);
    const summary = (result as any).compaction.summary as string;

    expect(mockCompact).toHaveBeenCalledTimes(3);
    // Told which values are dead, on every rung, including the 1000-token one.
    expect(mockCompact.mock.calls[0]![4]).toContain(
      "forbidden anywhere outside the ## Retracted — do not use section: 92k, 225k, 1.2M",
    );
    // The 1000-token rung is the one that used to drop the section, and it is still told the section is
    // mandatory: the retraction rule and the dead-value list are on every attempt, not only the first.
    expect(mockCompact.mock.calls[2]![4]).toContain(
      "mandatory section, carried forward, never compressed away",
    );
    expect(mockCompact.mock.calls[2]![4]).toContain(
      "forbidden anywhere outside the ## Retracted — do not use section: 92k, 225k, 1.2M",
    );

    // Both carried entries are present verbatim, the trim kept them inside the budget, and the line that stated
    // them as fact is gone.
    expect(summary).toContain("## Retracted — do not use");
    expect(summary).toContain(
      "- 92k-225k -> 68k-75k; wrong: came from a different log than live per-call prompt sizes; retracted 12:21:49Z",
    );
    expect(summary).toContain(
      "- 1.2M -> 50.2M; wrong because the 1% figure came from a dead model; retracted 03:24Z",
    );
    expect(summary).not.toContain("1.2M tokens were cached");
    expect(summary.split("## Retracted")[0]).not.toContain("1.2M");
    expect(summary.split("## Retracted")[0]).not.toContain("92k");
    expect(summary).toContain("[retracted] tokens were cached");
    expect(summary.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
  });

  it("retries once to cite a figure stated out of nowhere", async () => {
    mockCompact
      .mockResolvedValueOnce(
        makeCompaction(
          "Goal: economics.\n- The reachable bar is 137,931 tokens.",
        ),
      )
      .mockResolvedValueOnce(
        makeCompaction(
          "Goal: economics.\n- The reachable bar is 137,931 tokens, measured in hack/cache-warm-trace/UPSTREAM.md:563.",
        ),
      );

    const { result, ui } = await run(makeEvent());
    expect(mockCompact).toHaveBeenCalledTimes(2);
    expect(mockCompact.mock.calls[1]![4]).toContain(
      "Validation failure: the summary stated 137,931 with no provenance",
    );
    expect((result as any).compaction.summary).toContain(
      "measured in hack/cache-warm-trace/UPSTREAM.md:563",
    );
    expect(ui.notifications.map((n) => n.message)).toEqual([
      "Compaction summary rewritten to cite its figures after 1 retries in threshold compaction",
    ]);
  });

  it("stops chasing after one citation retry and says which figures are unsourced", async () => {
    mockCompact.mockResolvedValue(
      makeCompaction("- The reachable bar is 137,931 tokens."),
    );

    const { result, ui } = await run(makeEvent());
    expect(mockCompact).toHaveBeenCalledTimes(2);
    expect(ui.notifications.map((n) => n.message)).toEqual([
      "Compaction summary rewritten to cite its figures after 1 retries in threshold compaction",
      "Compaction summary guard: 1 figure(s) stated with no provenance (137,931); accepted rather than spending another summarisation call",
    ]);
    expect((result as any).compaction.summary).toContain("137,931");
  });
});

describe("retraction matching", () => {
  const retractions = collectRetractions({ messages: [CORRECTION] });

  it("matches a retracted value as a number, not as the string it was written in", () => {
    expect(retractions.deadLabels).toEqual(["92k", "225k"]);
    expect(
      claimedValues("Fleet prompts (92k-271k) straddle this line"),
    ).toEqual([92000, 271000]);
    const applied = applyRetractions(
      "- Fleet prompts (92k-271k) straddle this line.",
      retractions,
      8000,
    );
    expect(applied.struck).toBe(1);
    expect(applied.summary).toContain(
      "- Fleet prompts ([retracted]-271k) straddle this line.",
    );
  });

  it("strikes the number and keeps the sentence, because the sentence is the record", () => {
    // The shape of the real 12:29:55Z bullet: the dead 92k shares a line with the ratio and the corrected figure.
    const bullet =
      "- Verified the ratio `cacheWrite/cacheRead > 7.667`. Re-calculated the idle warm bar: **138k tokens** (vs previous 46k estimate). Fleet prompts (92k-271k) straddle this line.";
    const applied = applyRetractions(bullet, retractions, 8000);
    expect(applied.summary).toContain("7.667");
    expect(applied.summary).toContain("138k");
    expect(applied.summary).toContain("46k");
    expect(applied.summary.split("## Retracted")[0]).not.toContain("92k");
    expect(applied.dropped).toBe(0);
  });

  it("leaves small integers alone", () => {
    expect(
      findUncitedNumbers(
        "- 3 pods, 100 lines, 2 retries",
        collectRetractions({}),
      ),
    ).toEqual([]);
  });

  it("takes a path, a commit, a quoted command or a dated window as provenance", () => {
    const sourced = [
      "- bar 137,931 in hack/cache-warm-trace/UPSTREAM.md:563",
      "- 50,176,999 cached tokens as of 2026-11-30",
      "- 1.2M measured by `awk` over events.jsonl",
      "- 137,931 from a4ecbb0",
    ].join("\n");
    expect(findUncitedNumbers(sourced, collectRetractions({}))).toEqual([]);
    expect(
      findUncitedNumbers("- the bar is 137,931 tokens", collectRetractions({})),
    ).toEqual(["137,931"]);
  });
});

/**
 * Where cue adjacency stops, measured in the same session. Evidence quoted from
 * `/workspace/woolworths-online-scraper/INVESTIGATION-2026-11-30-claim-churn.md`: six figures were published in one
 * sentence at 11:50:01Z and the 12:23:34Z retraction named two of them. The defect belonged to the sentence — a
 * whole-session number read as a per-call one — so 97k, 140k and 176k stood after the claim that measured them was
 * withdrawn, and 12:41:30Z showed three of them were impossible anyway (`auto`, 31,646 turns, max 120,706).
 */
describe("a retraction reaching the rest of the list it was stated in", () => {
  // `{ time, text }` rather than a timestamp written into the text: the guard gets the message's own time as a
  // field, and a time baked into the body ends up quoted back as part of the claim it is meant to locate.
  const published = {
    time: "11:50:01Z",
    text: "Against today's measured sizes — 92k, 97k, 140k, 176k, 225k, 271k — we straddle the line: about half of turns clear pi's idle bar on price alone.",
  };
  const retracted = {
    time: "12:23:34Z",
    text: "My 92k–225k figures came from the idle-compaction log's `tokens=` field, which is `contextTokensBefore` — whole-session context. I compared a session number against a per-call threshold.",
  };
  const window = collectRetractions({ messages: [published, retracted] });

  it("kills the four figures the retraction never named", () => {
    expect(window.deadLabels).toEqual([
      "92k",
      "225k",
      "97k",
      "140k",
      "176k",
      "271k",
    ]);
    expect(
      window.lines.find((line) =>
        line.startsWith("- 97k, 140k, 176k, 271k ->"),
      ),
    ).toContain("whose retraction covers the list");
  });

  it("dates a sibling's death by the withdrawal that reached it, not by the claim", () => {
    expect(
      window.lines.find((line) =>
        line.startsWith("- 97k, 140k, 176k, 271k ->"),
      ),
    ).toContain("retracted 12:23:34Z");
  });

  it("strikes them out of a summary that states them flat out", () => {
    const applied = applyRetractions(
      "- Fleet prompt sizes today: 140k, 176k, 271k, so half clear the bar.",
      window,
      8000,
    );
    expect(applied.struck).toBe(3);
    expect(applied.summary.split("## Retracted")[0]).not.toMatch(
      /140k|176k|271k/,
    );
  });

  it("does not reach a list that stands on a source", () => {
    // The same six numbers, this time sourced. "measured" is not enough to protect them and is not enough to indict
    // them either: the retracted sentence called itself measured.
    const sourced = collectRetractions({
      messages: [
        {
          time: "11:50:01Z",
          text: "Per-call sizes 92k, 97k, 140k, 176k, 225k, 271k measured in hack/cache-warm-trace/UPSTREAM.md:563.",
        },
        retracted,
      ],
    });
    expect(sourced.deadLabels).toEqual(["92k", "225k"]);
  });

  it("runs one round, so a struck number cannot indict the figures listed beside it elsewhere", () => {
    const cascaded = collectRetractions({
      messages: [
        { time: "11:50:01Z", text: "Sizes 92k, 97k, 140k straddle the bar." },
        retracted,
        {
          time: "11:55:00Z",
          text: "A different measurement entirely: 140k, 900k, 1.2M in a4ecbb0.",
        },
      ],
    });
    expect(cascaded.deadLabels).toEqual(["92k", "225k", "97k", "140k"]);
  });

  it("dates both ends of a claim so the gap between them is a grep, not a transcript read", () => {
    // 33h 33m minus 11h 50m: the claim stood 33 minutes 33 seconds in the real window, which is the number the
    // retraction-rate baseline is computed from.
    expect(
      window.lines.find((line) =>
        line.startsWith("- 92k–225k ->"),
      ),
    ).toMatch(/claimed 11:50:01Z "Against today's measured sizes.*retracted 12:23:34Z$/);
  });

  it("does not let a retraction become its own claim", () => {
    // `18.75` appears in this window only inside the sentence that withdraws it, so the honest record is that its
    // claim time is outside the window, not that it was claimed at the moment it died.
    const only = collectRetractions({
      messages: [
        {
          time: "12:23:34Z",
          text: "Retract the 18.75 figure: it was the old $/M rate.",
        },
      ],
    });
    expect(only.lines[0]).not.toContain("claimed");
    expect(only.deadLabels).toEqual(["18.75"]);
  });

  it("leaves a two-member comparison alone: withdrawing one side says nothing about the other", () => {
    const pair = collectRetractions({
      messages: [
        { time: "11:50:01Z", text: "The bar is 138k against our 120,706 max." },
        {
          time: "12:23:34Z",
          text: "Retract the 138k bar: it used retired prices.",
        },
      ],
    });
    expect(pair.deadLabels).toEqual(["138k"]);
  });
});

// The reverse path has one cost-sensitive contract that the messages cannot express: the summary request has to be
// sent at the thinking level the live turn was sent at, because the provider renders the transcript through the chat
// template from it (`chat_template_kwargs.enable_thinking = !!reasoningEffort`). Measured on the box, one
// conversation, identical messages, only that flag different: 99.6% reuse against 0% with the parked match stopping
// at token 9. So the level is asserted here rather than discovered in a production row.
describe("reverse compaction request", () => {
  const CAPTURE = [
    { role: "system", content: [{ type: "text", text: "you are the session" }] },
    { role: "user", content: [{ type: "text", text: "keep me: the table of contents" }] },
  ];
  const BRANCH = [
    {
      id: "entry-7",
      type: "message",
      timestamp: "2026-11-30T10:00:00Z",
      message: { role: "user", content: [{ type: "text", text: "keep me: the table of contents" }] },
    },
  ];
  const LIVE_KWARGS = { chat_template_kwargs: { enable_thinking: true, preserve_thinking: true }, tools: [{}] };

  async function runReverse(options: { thinkingLevel?: string; livePayload?: unknown } = {}) {
    const pi = await load();
    const { context, ui, streams, calls } = createContext({
      // A cwd of its own: `/reverse-compact on` is remembered in the project now, and a shared `/work` here would
      // leave "on" on disk for every later test in the file to inherit.
      cwd: mkdtempSync(path.join(tmpdir(), "pi-ed-reverse-")),
      model: { provider: "sushi", id: "qwen3.8-flash-next", maxTokens: 32000 },
      streamResult: {
        provider: "sushi",
        model: "qwen3.8-flash-next",
        stopReason: "stop",
        content: [{ type: "text", text: GOOD }],
        usage: { input: 5000, cacheRead: 4900, cacheWrite: 0, output: 200 },
      },
    });
    context.thinkingLevel = options.thinkingLevel;
    await pi.emit("context_with_system", { type: "context_with_system", messages: CAPTURE }, context);
    if (options.livePayload) {
      await pi.emit("before_provider_request", { type: "before_provider_request", payload: options.livePayload }, context);
    }
    await pi.commands.get("reverse-compact")!.handler!("on", context);
    const [result] = await pi.emit("session_before_compact", makeEvent({ branchEntries: BRANCH }), context);
    return { ui, streams, result, calls };
  }

  it("sends the summary at the live turn's thinking level", async () => {
    const { streams, result, ui } = await runReverse({ thinkingLevel: "high", livePayload: LIVE_KWARGS });
    expect(result.compaction.summary).toContain(GOOD);
    expect(result.compaction.details).toMatchObject({ reverseCompaction: true });
    expect(streams[0]!.options).toMatchObject({ reasoning: "high" });
    expect(ui.notifications.map((n) => n.message).join("\n")).not.toContain("sent at thinking");
  });

  it("says so when the level it sends disagrees with the flag the live turn carried", async () => {
    const { streams, ui } = await runReverse({ thinkingLevel: "off", livePayload: LIVE_KWARGS });
    // `off` is sent as nothing, exactly as the agent does it: a level the provider cannot map back is worse than an
    // absent one, and Pi's own call at `off` omits the field too.
    expect(streams[0]!.options.reasoning).toBeUndefined();
    expect(ui.notifications.map((n) => n.message).join("\n")).toContain("the live turn was sent with thinking true");
  });

  // Two properties a router in front of the box sees before the box does anything, and that no message diff can show:
  // the request carries the live turn's session identity, and it can give up. pi-bot sat in "Compacting context..."
  // for minutes on 2026-12-10 on a request its own box never received at all.
  it("carries the live session's identity, and is bounded", async () => {
    const { streams, calls } = await runReverse({ thinkingLevel: "high" });
    expect(streams[0]!.options.sessionId).toBe("11111111-1111-1111-1111-111111111111");
    expect(streams[0]!.options.signal).toBeDefined();
    // The whole-session conversion is gone: it existed only to compute `projectionIsPrefix`, which was false on every
    // row ever written, and on a 21,545-entry session it made the reverse path pay for the entire file first.
    expect(calls.some((call) => call.name === "sessionManager.buildSessionProjection")).toBe(false);
  });
});

// A command is dispatched by the TUI and by nothing else reachable from outside an extension, so the only way to ask
// for a reverse compaction without a keyboard is a file the guard itself reads. These tests pin the contract: the
// trigger fires exactly once, it is consumed before anything can fail, and both refusals are written down.
describe("trigger file", () => {
  const CAPTURE = [
    { role: "system", content: [{ type: "text", text: "you are the session" }] },
    { role: "user", content: [{ type: "text", text: "keep me: the table of contents" }] },
  ];

  function triggerDir(): string {
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-ed-reverse-trigger-"));
    mkdirSync(path.join(cwd, ".pi", "reverse-compaction"), { recursive: true });
    return cwd;
  }

  function touch(cwd: string) {
    writeFileSync(path.join(cwd, ".pi", "reverse-compaction", "trigger-now"), "");
  }

  function rows(cwd: string): Array<Record<string, any>> {
    const file = path.join(cwd, ".pi", "reverse-compaction", "log.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }

  it("compacts once and consumes the file", async () => {
    const cwd = triggerDir();
    const pi = await load();
    const { context, compacts, ui } = createContext({ cwd, model: { provider: "sushi", id: "qwen3.8-flash-next", maxTokens: 32000 } });
    await pi.emit("context_with_system", { type: "context_with_system", messages: CAPTURE }, context);
    touch(cwd);
    await pi.emit("agent_settled", { type: "agent_settled" } as any, context);
    expect(compacts).toHaveLength(1);
    expect(existsSync(path.join(cwd, ".pi", "reverse-compaction", "trigger-now"))).toBe(false);
    expect(ui.notifications.map((n) => n.message).join("\n")).toContain("2 messages captured");
    // A second settled tick must not fire again.
    await pi.emit("agent_settled", { type: "agent_settled" } as any, context);
    expect(compacts).toHaveLength(1);
  });

  it("does nothing when no file is there", async () => {
    const cwd = triggerDir();
    const pi = await load();
    const { context, compacts } = createContext({ cwd, model: { provider: "sushi", id: "qwen3.8-flash-next", maxTokens: 32000 } });
    await pi.emit("context_with_system", { type: "context_with_system", messages: CAPTURE }, context);
    await pi.emit("agent_settled", { type: "agent_settled" } as any, context);
    expect(compacts).toHaveLength(0);
    expect(rows(cwd)).toHaveLength(0);
  });

  it("consumes the file and says why when nothing is captured yet", async () => {
    const cwd = triggerDir();
    const pi = await load();
    const { context, compacts, ui } = createContext({ cwd, model: { provider: "sushi", id: "qwen3.8-flash-next", maxTokens: 32000 } });
    touch(cwd);
    await pi.emit("agent_settled", { type: "agent_settled" } as any, context);
    expect(compacts).toHaveLength(0);
    expect(existsSync(path.join(cwd, ".pi", "reverse-compaction", "trigger-now"))).toBe(false);
    expect(ui.notifications.map((n) => n.message).join("\n")).toContain("nothing is captured yet");
    expect(rows(cwd)[0]).toMatchObject({ reason: "manual", skipped: "trigger-no-capture" });
  });
});

// The anchor is looked up in what the messages *say*, not in what they serialise to. The two are not the same
// string: `messageText` collapses whitespace while `JSON.stringify` escapes it, so an anchor from a multi-line
// tool result could never be found in the request it was copied out of - which is what home-ops' `capture-behind`
// rows were reporting on 2026-12-10 (anchor from a schedule_jobs result, capture 27 s old, one message appended).
describe("anchor lookup", () => {
  const TOOL_OUTPUT = [
    "job added: id sched-1",
    "prompt: \"/reverse-compact now\"",
    "\tat 2026-12-10T03:22:34Z",
    "note: reversed the docstring's \"quotes\"",
  ].join("\n");

  async function runWithToolResult(options: { captureHasIt: boolean }) {
    const module = await import("@earendil-works/pi-coding-agent");
    vi.resetModules();
    const mod = await import(MODULE);
    const pi = createFakePi();
    mod.default(pi as any);

    const entry = {
      id: "entry-7",
      type: "message",
      timestamp: "2026-12-10T03:28:00Z",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "schedule_jobs",
        content: [{ type: "text", text: TOOL_OUTPUT }],
      },
    };
    // The capture is built by Pi's own conversion, so the only difference under test is the *comparison*, not a
    // hand-written message shape that might accidentally agree with the anchor.
    const converted = await (module as any).sessionEntryToContextMessages(entry);
    const capture = options.captureHasIt
      ? converted
      : [{ role: "user", content: [{ type: "text", text: "something else entirely" }] }];

    const { context, ui, streams } = createContext({
      cwd: mkdtempSync(path.join(tmpdir(), "pi-ed-anchor-")),
      branch: [entry],
      projectionMessages: converted,
      model: { provider: "sushi", id: "qwen3.8-flash-next", maxTokens: 32000 },
      streamResult: {
        provider: "sushi",
        model: "qwen3.8-flash-next",
        stopReason: "stop",
        content: [{ type: "text", text: GOOD }],
        usage: { input: 5000, cacheRead: 4900, cacheWrite: 0, output: 200 },
      },
    });
    await pi.emit("context_with_system", { type: "context_with_system", messages: capture }, context);
    await pi.commands.get("reverse-compact")!.handler!("on", context);
    // `makePreparation` already cuts at entry-7, which is the tool result above.
    const event = makeEvent({ branchEntries: [entry] });
    const [result] = await pi.emit("session_before_compact", event, context);
    return { result, ui, streams, capture };
  }

  it("finds a multi-line tool result that is in the capture", async () => {
    const { ui, streams, capture } = await runWithToolResult({ captureHasIt: true });
    // The old comparison, kept here as the reason this test exists.
    const anchor = TOOL_OUTPUT.replace(/\s+/g, " ").trim().slice(0, 200);
    expect(JSON.stringify(capture).includes(anchor)).toBe(false);
    // The new one: the reverse path runs instead of falling back.
    expect(streams).toHaveLength(1);
    expect(ui.notifications.map((n) => n.message).join("\n")).not.toContain("cut point is not in what this session can send");
  });

  it("still skips when the captured request really does not carry the cut", async () => {
    const { ui, streams } = await runWithToolResult({ captureHasIt: false });
    expect(streams).toHaveLength(0);
    expect(ui.notifications.map((n) => n.message).join("\n")).toContain("cut point is not in what this session can send");
  });
});

// `/reverse-compact on` used to live in a module-level flag, so every pi-ed reinstall - which reloads extensions -
// quietly turned the mechanism off again across the whole fleet. The choice belongs to the project, not the process.
describe("mode persistence", () => {
  const CAPTURE = [{ role: "user", content: [{ type: "text", text: "keep me: the table of contents" }] }];
  const ENTRY = {
    id: "entry-7",
    type: "message",
    timestamp: "2026-12-10T03:00:00Z",
    message: { role: "user", content: [{ type: "text", text: "keep me: the table of contents" }] },
  };

  /** A "reload": a brand new module instance, as Pi builds each time extensions are reloaded. */
  async function fresh(cwd: string) {
    const pi = await load();
    const record = createContext({
      cwd,
      branch: [ENTRY],
      model: { provider: "sushi", id: "qwen3.8-flash-next", maxTokens: 32000 },
      streamResult: {
        provider: "sushi",
        model: "qwen3.8-flash-next",
        stopReason: "stop",
        content: [{ type: "text", text: GOOD }],
        usage: { input: 5000, cacheRead: 4900, cacheWrite: 0, output: 200 },
      },
    });
    return { pi, ...record };
  }

  async function compactOnce(cwd: string) {
    const { pi, context, streams } = await fresh(cwd);
    await pi.emit("context_with_system", { type: "context_with_system", messages: CAPTURE }, context);
    const [result] = await pi.emit("session_before_compact", makeEvent({ branchEntries: [ENTRY] }), context);
    return { reverse: Boolean(result?.compaction?.details?.reverseCompaction), streams: streams.length };
  }

  it("remembers \"on\" across a reload", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-ed-mode-"));
    const first = await fresh(cwd);
    await first.pi.commands.get("reverse-compact")!.handler!("on", first.context);
    expect(readFileSync(path.join(cwd, ".pi", "reverse-compaction", "mode"), "utf8").trim()).toBe("on");
    // Nothing was asked in this run; the answer has to come from the file.
    expect(await compactOnce(cwd)).toMatchObject({ reverse: true, streams: 1 });
  });

  it("remembers \"off\", and off is what an unasked project gets", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-ed-mode-"));
    const first = await fresh(cwd);
    await first.pi.commands.get("reverse-compact")!.handler!("on", first.context);
    await first.pi.commands.get("reverse-compact")!.handler!("off", first.context);
    expect(await compactOnce(cwd)).toMatchObject({ reverse: false, streams: 0 });

    const never = mkdtempSync(path.join(tmpdir(), "pi-ed-mode-"));
    expect(await compactOnce(never)).toMatchObject({ reverse: false, streams: 0 });
  });

  it("does not remember a one-shot", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-ed-mode-"));
    const first = await fresh(cwd);
    await first.pi.commands.get("reverse-compact")!.handler!("now", first.context);
    expect(existsSync(path.join(cwd, ".pi", "reverse-compaction", "mode"))).toBe(false);
  });
});

// What a compaction costs is only answerable where the cost is written down. The provider's share is logged by the box;
// Pi core's share is the gap between those and this row, and before it existed the gap was invisible (pi-bot
// 2026-12-10: 40 s on the box inside a 120 s compaction, 79 s with nothing on the wire at all).
describe("ladder timing", () => {
  it("writes the phases of an ordinary compaction", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-ed-ladder-row-"));
    mockCompact.mockResolvedValue(makeCompaction(GOOD));
    const { result } = await run(makeEvent({}), { cwd });
    expect(result.compaction.summary).toContain(GOOD);
    const row = JSON.parse(readFileSync(path.join(cwd, ".pi", "reverse-compaction", "log.jsonl"), "utf8").trim().split("\n").pop()!);
    expect(row).toMatchObject({ kind: "ladder", how: "accepted", attempts: 1 });
    expect(typeof row.requestMs).toBe("number");
    expect(row.handlerMs).toBeGreaterThanOrEqual(row.requestMs);
  });
});
