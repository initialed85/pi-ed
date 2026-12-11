import { beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { visibleWidth } from "@earendil-works/pi-tui";

import { createContext, createFakePi, fakeTheme, type FakePi } from "./harness.ts";

const MODULE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../extensions/turn-stats.ts");
const ENTRY_TYPE = "turn-stats";

/** Load the extension against a fresh module registry, so its module-level state starts empty. */
async function load(): Promise<FakePi> {
  // Same-file reloads need the module registry cleared, and turn-stats keeps its per-turn state at
  // module scope exactly as Pi would load it once per process.
  vi.resetModules();
  const mod = await import(MODULE);
  const pi = createFakePi();
  mod.default(pi as any);
  return pi;
}

const WIDTH = 100;

/** The headers rooter actually sends, spelled the way Go spells them on the wire. */
function rooterHeaders(over: Record<string, string> = {}): Record<string, string> {
  return {
    "x-rooter-request-id": "1ab2cbe1ffc2/37",
    "x-rooter-backend": "strata",
    "x-rooter-model": "qwen3.8-flash-next-iq3_xxs",
    "x-rooter-route": "gen",
    "x-rooter-wait-ms": "0.004",
    "x-rooter-ttft-ms": "181.5",
    "x-rooter-completion-tokens": "8",
    "x-rooter-prefill-tok-s": "27",
    "x-rooter-decode-tok-s": "48.2",
    "x-rooter-cache-hit-rate": "0.9074074074074074",
    ...over,
  };
}

/**
 * Drop the measurement headers the way rooter does on a stream.
 *
 * Rooter cannot publish a time-to-first-byte it did not observe, and a stream's headers and its first
 * byte are the same instant, so the wire genuinely carries only the routing headers. Deleting them
 * here is what the proxy sends, not a test shortcut.
 */
function streamHeaders(over: Record<string, string> = {}): Record<string, string> {
  const headers = rooterHeaders({ "x-rooter-streamed": "1", ...over });
  for (const key of ["x-rooter-ttft-ms", "x-rooter-decode-tok-s", "x-rooter-prefill-tok-s", "x-rooter-completion-tokens", "x-rooter-cache-hit-rate"]) {
    delete headers[key];
  }
  return headers;
}

interface DriveOptions {
  headers?: Record<string, string>;
  streamEvents?: Array<{ data: Record<string, unknown>; advanceMs?: number }>;
  /** Wall clock from the request to the response headers arriving. */
  requestStartToHeadersMs?: number;
  headersToMessageEndMs?: number;
  assistant?: { model?: string; responseModel?: string; output?: number; stopReason?: string };
  hasUI?: boolean;
  mode?: "tui" | "rpc" | "print" | "json";
}

/**
 * Drive the extension the way Pi does, and return the rows it wrote to the transcript.
 *
 * The extension times a call with `Date.now()`, so this owns the clock: a virtual one that starts at
 * a fixed instant and steps by whatever the test says. Without it, every measured duration in every
 * test would be "however long vitest took to run four lines".
 */
async function drive(pi: FakePi, options: DriveOptions = {}): Promise<any[]> {
  const session = createContext({
    hasUI: options.hasUI ?? true,
    mode: options.mode,
    cwd: "/home/edward/Projects/Home/rooter",
  });
  await pi.emit("session_start", { type: "session_start" }, session.context);

  await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() }, session.context);

  const real = Date.now;
  let virtual = 1_730_000_000_000;
  const step = (ms: number) => {
    virtual += ms;
  };
  Date.now = () => virtual;
  try {
    await pi.emit("before_provider_request", { type: "before_provider_request", payload: {} }, session.context);
    step(options.requestStartToHeadersMs ?? 0);
    await pi.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: options.headers ?? rooterHeaders() },
      session.context,
    );
    for (const event of options.streamEvents ?? []) {
      step(event.advanceMs ?? 0);
      await pi.emit(
        "provider_stream_event",
        { type: "provider_stream_event", provider: "openai", api: "openai-completions", model: "auto", data: event.data },
        session.context,
      );
    }
    step(options.headersToMessageEndMs ?? 0);
    const assistantMessage = {
      role: "assistant",
      model: options.assistant?.model ?? "auto",
      responseModel: options.assistant?.responseModel,
      stopReason: options.assistant?.stopReason,
      usage: { output: options.assistant?.output ?? 8, input: 54, totalTokens: 62 },
    };
    await pi.emit("message_end", { type: "message_end", message: assistantMessage }, session.context);
    // Pi persists the assistant message, then fires turn_end. The row has to come after that.
    await pi.emit(
      "turn_end",
      { type: "turn_end", turnIndex: 0, message: assistantMessage, toolResults: [], messageEntryId: "m1", toolResultEntryIds: [] },
      session.context,
    );
    await pi.emit("agent_end", { type: "agent_end", messages: [] }, session.context);
  } finally {
    Date.now = real;
  }

  return pi.appendedEntries.filter((entry) => entry.type === ENTRY_TYPE);
}

/** Draw one appended row the way Pi would, and return the plain text it painted. */
function paint(pi: FakePi, entry: any, width = WIDTH, expanded = false): string {
  const renderer = pi.entryRenderers.get(ENTRY_TYPE);
  if (!renderer) throw new Error("test: extension registered no entry renderer");
  const component = renderer({ type: "custom", customType: ENTRY_TYPE, data: entry.data }, { expanded }, fakeTheme);
  expect(component).toBeDefined();
  const lines = component.render(width);
  expect(lines.length).toBeGreaterThanOrEqual(1);
  // The fake theme tags every fragment with a bracketed colour name and pi-tui's own
  // truncateToWidth can emit an SGR reset. Neither is content a reader sees.
  return lines
    .join("\n")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\[[a-zA-Z]+\]|\[\/[a-zA-Z]+\]/g, "")
    .trimEnd();
}

/** The single row a drive produced, painted. Fails loudly if the turn produced more than one. */
function one(pi: FakePi, entries: any[], width = WIDTH, expanded = false): string {
  expect(entries).toHaveLength(1);
  return paint(pi, entries[0], width, expanded);
}

describe("turn-stats", () => {
  let pi: FakePi;

  beforeEach(async () => {
    pi = await load();
  });

  it("registers only the lifecycle events it needs, and no commands or tools", () => {
    expect(pi.commands.size).toBe(0);
    expect(pi.tools.size).toBe(0);
    expect(pi.flags.size).toBe(0);
    expect(pi.entryRenderers.has(ENTRY_TYPE)).toBe(true);
  });

  it("writes the row as a session entry, so the model never sees it", async () => {
    const entries = await drive(pi);
    expect(entries).toHaveLength(1);
    // The alternative API renders identically and then hands the whole thing to the model as a user
    // turn. A stats line that costs context tokens is a stats line that gets you fired.
    expect(pi.sentUserMessages).toHaveLength(0);
    expect(pi.messageRenderers.size).toBe(0);
  });

  it("draws nothing where there is no transcript to draw into", async () => {
    const entries = await drive(pi, { hasUI: false, mode: "print" });
    expect(entries).toHaveLength(0);
  });

  it("shows the time, the wait, the rate, the model and the box", async () => {
    const text = one(pi, await drive(pi));
    // Rooter said 48.2 tok/s and 8 tokens out; both are the runner's numbers, not this extension's.
    expect(text).toContain("48.2 tok/s");
    expect(text).toContain("qwen3.8-flash-next-iq3_xxs");
    expect(text).toContain("→ strata");
    // The calendar date in front of the clock, in the reader's own timezone. Ed's sessions run for days and
    // a row reading `12:07:15` in a long transcript is a row that could be any day in it.
    expect(text).toMatch(/\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\b/);
    // The extras that live on /rooter/metrics and in Grafana are deliberately not here: the line is
    // five fields wide so the model name does not have to share it with a cache ratio.
    expect(text).not.toContain("cache");
    expect(text).not.toContain("prefill");
    expect(text).not.toContain("8 tok");
  });

  it("pushes the row to the right edge of the transcript", async () => {
    const text = one(pi, await drive(pi), 120);
    expect(visibleWidth(text)).toBe(120);
    expect(text.endsWith("→ strata")).toBe(true);
    // Narrower than the row: the padding goes first, then `truncateToWidth` keeps the HEAD and eats the
    // tail, so the casualties are the right-hand end - the model name and the box - and this fixture row
    // (81 columns dated, 70 without the date) loses them at any phone width. What survives at 40 is the
    // part a reader actually needs: when the turn happened, and the head of the numbers.
    const second = await load();
    const cut = one(second, await drive(second), 40);
    // Asserted as a shape, not as `2024-10-27 11:33:20`. The formatter renders the reader's own local time
    // (`getFullYear`/`getHours`), and the fixture instant is 2024-10-27T03:33:20Z, so an exact clock here is a
    // statement about the machine: it passed on a UTC+8 pod and failed on the CI runner in UTC
    // (`expected '2024-10-27 03:33:20 ttft 182ms 48.2…' to contain '2024-10-27 11:33:20'`). The value of the
    // timestamp is not what this test is about - it is about what survives truncation - so the date/time is
    // matched by pattern and the whole suite passes at any TZ.
    expect(cut).toMatch(/^\s*\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}  ttft \d+ms/);
    expect(cut).not.toContain("qwen3.8-flash-next-iq3_xxs");
    expect(visibleWidth(cut)).toBeLessThanOrEqual(40);
  });

  it("dates every row, not only the one where the day changed", async () => {
    // The alternative - printing a date only when it differs from the row above - saves eleven columns and
    // leaves the first row of a session undatable from itself, which is the row a reader is most likely to
    // be trying to place.
    const fresh = await load();
    await drive(fresh);
    const rows = await drive(fresh);
    expect(rows).toHaveLength(2);
    for (const entry of rows) expect(paint(fresh, entry, 120)).toMatch(/\b2024-10-27 \d{2}:\d{2}:\d{2}\b/);
  });

  it("is dim, because it is a margin note and not an answer", async () => {
    const entries = await drive(pi);
    const renderer = pi.entryRenderers.get(ENTRY_TYPE)!;
    const component = renderer({ type: "custom", customType: ENTRY_TYPE, data: entries[0].data }, { expanded: false }, fakeTheme);
    const raw = component.render(100)[0];
    expect(raw).toContain("[dim]");
  });

  it("names the model that answered rather than the alias that was requested", async () => {
    // Rooter cannot know at header time which model `auto` will land on, and says so by sending
    // `auto` back. The runner's own chunk is the answer.
    const entries = await drive(pi, {
      headers: rooterHeaders({ "x-rooter-model": "auto", "x-rooter-streamed": "1" }),
      streamEvents: [{ data: { model: "beamster/Qwen3.8-Flash-Next-Sushi-2.6bpw" } }],
      assistant: { model: "auto", output: 8 },
    });
    const text = one(pi, entries);
    expect(text).toContain("beamster/Qwen3.8-Flash-Next-Sushi-2.6bpw");
    expect(text).not.toContain(" auto ");
  });

  it("marks a locally measured number so it is not read as the server's", async () => {
    // Twelve tokens arriving two hundred milliseconds apart is a decoding window the extension can
    // actually measure; twelve tokens and no timestamps would be a number out of nothing.
    const entries = await drive(pi, {
      headers: streamHeaders(),
      assistant: { model: "auto", output: 12 },
      requestStartToHeadersMs: 400,
      streamEvents: [
        { data: { model: "qwen-model" }, advanceMs: 100 },
        ...Array.from({ length: 11 }, () => ({ data: { choices: [{ delta: { content: "x" } }] }, advanceMs: 200 })),
      ],
    });
    const text = one(pi, entries);
    expect(text).toMatch(/ttft ~700ms/);
    // 12 tokens over the 2.0s they actually arrived in: not the 2.7s the call existed for, and not
    // the 2.2s from the empty opening chunk either.
    expect(text).toMatch(/~6\.0 tok\/s/);
  });

  it("does not call an empty opening chunk a first token", async () => {
    // llama.cpp opens every stream with content:"". Timing to it reports 99ms for a response nobody
    // has read yet, when the first word was six seconds away.
    const entries = await drive(pi, {
      headers: streamHeaders(),
      assistant: { model: "auto", output: 4 },
      streamEvents: [
        { data: { choices: [{ delta: { role: "assistant", content: "" } }] }, advanceMs: 60 },
        { data: { choices: [{ delta: { content: "" } }] }, advanceMs: 40 },
        // What a thinking model actually says first, from a live sushi response.
        { data: { choices: [{ delta: { reasoning_content: "The" } }] }, advanceMs: 6_000 },
        { data: { choices: [{ delta: { content: "one" } }] }, advanceMs: 3_000 },
        { data: { choices: [{ delta: { content: "two" } }] }, advanceMs: 300 },
        { data: { choices: [{ delta: { content: "three" } }] }, advanceMs: 300 },
        { data: { choices: [{ delta: { content: "four" } }] }, advanceMs: 300 },
      ],
    });
    const text = one(pi, entries);
    expect(text).toMatch(/ttft ~6\.10s/);
    expect(text).not.toMatch(/ttft ~\d\dms/);
    // Not the first content delta either: the thinking arrived nine seconds before it,
    // and thinking is something the reader watches.
    expect(text).not.toMatch(/ttft ~9/);
    // 4 tokens over the 3.9s between the first word and the last.
    expect(text).toMatch(/~1\.0 tok\/s/);
  });

  it("publishes no measured rate for a held body it cannot time", async () => {
    // No runner rate and no arrival window is not license to divide tokens by wall clock. That
    // number has queueing and prefill in it and would be a decode rate in name only.
    const headers = rooterHeaders();
    delete headers["x-rooter-decode-tok-s"];
    const entries = await drive(pi, {
      headers,
      assistant: { model: "auto", output: 8 },
      requestStartToHeadersMs: 300,
      headersToMessageEndMs: 9_000,
    });
    const text = one(pi, entries);
    expect(text).not.toContain("tok/s");
    expect(text).toContain("182ms");
  });

  it("trusts the runner's rate over its own arithmetic", async () => {
    const text = one(pi, await drive(pi, { headers: rooterHeaders({ "x-rooter-decode-tok-s": "12.5" }) }));
    expect(text).toContain("12.5 tok/s");
    expect(text).not.toContain("~12.5");
  });

  it("keeps working against a backend that publishes nothing", async () => {
    // Not every model is behind rooter, and a line that only works when a proxy cooperates is a
    // line that breaks when one is removed.
    const text = one(pi, await drive(pi, { headers: {}, assistant: { model: "some-model", responseModel: "some-model", output: 12 } }));
    expect(text).toContain("some-model");
    expect(text).not.toContain("→");
  });

  it("adds the numbers worth having occasionally to the expanded view", async () => {
    const entries = await drive(pi);
    const compact = one(pi, entries, 200, false);
    const expanded = one(pi, entries, 200, true);
    expect(compact).not.toContain("cache");
    expect(expanded).toContain("out 8");
    expect(expanded).toContain("cache 91%");
    expect(expanded).toContain("pre 27.0 tok/s");
    // rooter said 0.004ms, which is four microseconds and is not the same claim as "no wait".
    expect(expanded).toContain("queued <1ms");
  });

  it("writes one row per answer, so scrollback keeps the pairing", async () => {
    const session = createContext();
    await pi.emit("session_start", { type: "session_start" }, session.context);
    await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() }, session.context);
    for (const tokens of [8, 12]) {
      await pi.emit("before_provider_request", { type: "before_provider_request", payload: {} }, session.context);
      await pi.emit(
        "after_provider_response",
        { type: "after_provider_response", status: 200, headers: rooterHeaders({ "x-rooter-completion-tokens": String(tokens) }) },
        session.context,
      );
      const message = { role: "assistant", model: "auto", usage: { output: tokens } };
      await pi.emit("message_end", { type: "message_end", message }, session.context);
      await pi.emit(
        "turn_end",
        { type: "turn_end", turnIndex: tokens, message, toolResults: [], messageEntryId: `m${tokens}`, toolResultEntryIds: [] },
        session.context,
      );
    }
    const entries = pi.appendedEntries.filter((entry) => entry.type === ENTRY_TYPE);
    expect(entries).toHaveLength(2);
    // Each row describes the call that produced it, so neither is an average of the other.
    expect(paint(pi, entries[0], 200, true)).toContain("out 8");
    expect(paint(pi, entries[1], 200, true)).toContain("out 12");
    expect(paint(pi, entries[0], 200, true)).not.toContain("out 12");
  });

  it("reports a turn that ended without an answer, rather than nothing", async () => {
    const session = createContext();
    await pi.emit("session_start", { type: "session_start" }, session.context);
    await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() }, session.context);
    await pi.emit("before_provider_request", { type: "before_provider_request", payload: {} }, session.context);
    // Aborted before a message ever landed. The wait was real and it is the interesting one.
    await pi.emit("agent_end", { type: "agent_end", messages: [] }, session.context);
    const entries = pi.appendedEntries.filter((entry) => entry.type === ENTRY_TYPE);
    expect(entries).toHaveLength(1);
    expect((entries[0].data as { aborted?: boolean }).aborted).toBe(true);
  });

  it("waits for the message to be persisted before writing its row", async () => {
    // The whole point of the row is that it sits under the answer. message_end is a handler that can
    // still replace the message, so it runs before the message reaches the session log, and a row
    // appended from it lands above the thing it describes. This is the regression.
    const session = createContext();
    await pi.emit("session_start", { type: "session_start" }, session.context);
    await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() }, session.context);
    await pi.emit("before_provider_request", { type: "before_provider_request", payload: {} }, session.context);
    await pi.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: rooterHeaders() },
      session.context,
    );
    const message = { role: "assistant", model: "auto", usage: { output: 8 } };
    await pi.emit("message_end", { type: "message_end", message }, session.context);
    expect(pi.appendedEntries).toHaveLength(0);
    await pi.emit(
      "turn_end",
      { type: "turn_end", turnIndex: 0, message, toolResults: [], messageEntryId: "m1", toolResultEntryIds: [] },
      session.context,
    );
    expect(pi.appendedEntries).toHaveLength(1);
  });

  it("does not invent a row for a turn that made no provider call", async () => {
    const session = createContext();
    await pi.emit("session_start", { type: "session_start" }, session.context);
    await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() }, session.context);
    await pi.emit("agent_end", { type: "agent_end", messages: [] }, session.context);
    expect(pi.appendedEntries.filter((entry) => entry.type === ENTRY_TYPE)).toHaveLength(0);
  });

  it("starts a fresh turn instead of carrying the previous one's numbers", async () => {
    const first = await drive(pi, { headers: rooterHeaders({ "x-rooter-completion-tokens": "8" }) });
    expect(one(pi, first)).toContain("48.2 tok/s");

    const session = createContext();
    await pi.emit("session_start", { type: "session_start" }, session.context);
    await pi.emit("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() }, session.context);
    await pi.emit("agent_end", { type: "agent_end", messages: [] }, session.context);
    // A second turn with no provider call has nothing to report, and repeating the last turn's
    // numbers would be the worst thing a stats line could do.
    expect(pi.appendedEntries.filter((entry) => entry.type === ENTRY_TYPE)).toHaveLength(1);
  });

  /**
   * The tail of a stream carries what a header cannot.
   *
   * On a stream rooter sends only the routing headers, because the headers and the first byte are the
   * same instant and the tokens do not exist yet. The runner's own `usage` and `timings` arrive in the
   * last chunk instead - which is exactly where rooter reads them from for its event ring, and Pi
   * hands the same parsed object to an extension. These payloads are copied out of live responses on
   * strata and on sushi rather than composed here.
   */
  const strataWarmTail = {
    id: "chatcmpl-48c1f88ef05c4b4fa0d67a36",
    model: "qwen3.8-flash-next-iq3_xxs",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: {
      prompt_tokens: 95589,
      completion_tokens: 810,
      total_tokens: 96399,
      prompt_tokens_details: { cached_tokens: 95545 },
    },
    timings: {
      cache_n: 95545,
      prompt_n: 44,
      prompt_ms: 560.5,
      prompt_per_second: 78.5,
      predicted_n: 810,
      predicted_ms: 12101.4,
      predicted_per_second: 66.9,
    },
  };

  const sushiWarmTail = {
    id: "chatcmpl-1793773452936",
    model: "beamster/Qwen3.8-Flash-Next-Sushi-2.6bpw",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 72292,
      completion_tokens: 866,
      total_tokens: 73158,
      prompt_tokens_details: { cached_tokens: 71550 },
    },
    timings: {
      prompt_n: 72292,
      cached_n: 71550,
      prompt_ms: 2711.65,
      prompt_per_second: 273.634,
      predicted_n: 866,
      predicted_ms: 10886.543,
      predicted_per_second: 42.805,
      tokenize_ms: 71.136,
    },
  };

  it("reads the shape of the prompt out of the final chunk of the stream", async () => {
    const entries = await drive(pi, {
      headers: streamHeaders(),
      streamEvents: [
        { data: { choices: [{ delta: { content: "here" } }] }, advanceMs: 2000 },
        { data: strataWarmTail, advanceMs: 11000 },
      ],
      assistant: { model: "auto", responseModel: "qwen3.8-flash-next-iq3_xxs", output: 810 },
    });
    const expanded = one(pi, entries, 200, true);
    expect(expanded).toContain("prompt 95589 (95545 cached)");
    // 95589 - 95545, the tokens this call actually had to evaluate.
    expect(expanded).toContain("read 44");
    expect(expanded).toContain("cache 100%");
    expect(expanded).toContain("pre 561ms @ 78.5 tok/s");
    expect(expanded).toContain("gen 12.1s @ 66.9 tok/s");
  });

  it("keeps a warm prompt off the scan line and puts a cold one on it", async () => {
    const warm = await drive(pi, {
      headers: streamHeaders(),
      streamEvents: [
        { data: { choices: [{ delta: { content: "here" } }] }, advanceMs: 2000 },
        { data: strataWarmTail, advanceMs: 11000 },
      ],
    });
    // 561ms of prefill in a 13s turn is not what made this slow, and the line should not advertise it.
    expect(one(pi, warm, 200, false)).not.toContain("pre ");

    // `drive` reports everything appended so far, and one() insists a row describes exactly one call.
    pi.appendedEntries.length = 0;

    const loaded = await drive(pi, {
      headers: streamHeaders(),
      streamEvents: [
        { data: { choices: [{ delta: { content: "here" } }] }, advanceMs: 2000 },
        { data: sushiWarmTail, advanceMs: 11550 },
      ],
    });
    // 2.71s of a 13.6s turn spent reading the prompt: that is the fact a reader needs next to the speed.
    expect(one(pi, loaded, 200, false)).toContain("pre 2.71s");
  });

  it("works out the size of the job where the two runners agree, not where they do not", async () => {
    // Live sushi payload. Its `timings.prompt_n` is 72292 - the whole prompt, with the 71550 cached
    // tokens still counted inside it - while strata's `prompt_n` means the work done. Taking
    // `prompt_n` at face value here is the arithmetic that put a 166,000 tok/s prefill into the
    // telemetry store, so the extension never reads that field for this number and subtracts the
    // cache from the usage block instead, which both runners spell the same way.
    const entries = await drive(pi, {
      headers: streamHeaders(),
      streamEvents: [
        { data: { choices: [{ delta: { content: "here" } }] }, advanceMs: 2000 },
        { data: sushiWarmTail, advanceMs: 11550 },
      ],
    });
    const expanded = one(pi, entries, 200, true);
    expect(expanded).toContain("read 742");
    expect(expanded).not.toContain("read 72292");
    expect(expanded).toContain("pre 2.71s @ 274 tok/s");
    expect(expanded).toContain("gen 10.9s @ 42.8 tok/s");
  });

  it("refuses to divide a token burst by a window too short to have measured it", async () => {
    // rooter traced a footer reading "127615 tok/s" to this file, not to itself (2026-12-11): a completion Pi
    // parsed inside a couple of milliseconds, divided by that window. 200 tokens in 1.6ms is 125,000 tok/s and
    // no box here decodes above ~400, so the denominator - not the token count - is the thing that is wrong.
    const entries = await drive(pi, {
      headers: streamHeaders(),
      streamEvents: [
        { data: { choices: [{ delta: { content: "here" } }] }, advanceMs: 1 },
        { data: { choices: [{ delta: { content: " and here" } }] }, advanceMs: 1 },
      ],
      headersToMessageEndMs: 30,
      assistant: { model: "auto", output: 200 },
    });
    const text = one(pi, entries, 200, false);
    expect(text).not.toContain("tok/s");
    // The row still says what happened, which is what makes suppressing the rate the honest option.
    expect(one(pi, entries, 200, true)).toContain("out 200");
  });

  it("suppresses a rate a runner published that no box could have produced", async () => {
    // A runner's own number is somebody else's division and is not exempt from arithmetic. 127615 is the figure
    // that was actually rendered; it is refused rather than clamped, because a clamped 2,000 tok/s is still a
    // number nobody measured.
    const text = one(pi, await drive(pi, { headers: rooterHeaders({ "x-rooter-decode-tok-s": "127615" }) }));
    expect(text).not.toContain("tok/s");

    // The same call with a rate the hardware can do keeps it, so the bound is not simply "never show a rate".
    pi.appendedEntries.length = 0;
    const plausible = one(pi, await drive(pi, { headers: rooterHeaders({ "x-rooter-decode-tok-s": "48.2" }) }));
    expect(plausible).toContain("48.2 tok/s");
  });

  it("reads the rates omlx publishes in usage, on a box that sends no timings block", async () => {
    // Live sushi payload (192.168.137.111:8088, streaming, include_usage): omlx sends no top-level `timings` at all
    // and puts the same facts in `usage`, in different spellings and in seconds. Without this arm a session talking
    // straight to sushi had no published rate, and a body that arrives in one burst has no local window either, so
    // the footer showed no speed on the one box that had measured it.
    const omlxUsage = {
      choices: [],
      usage: {
        prompt_tokens: 24,
        completion_tokens: 16,
        total_tokens: 40,
        prompt_tokens_details: { cached_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 16 },
        time_to_first_token: 2.66,
        prompt_eval_duration: 2.66,
        generation_duration: 1.15,
        prompt_tokens_per_second: 9.01,
        generation_tokens_per_second: 13.93,
      },
    };
    const entries = await drive(pi, {
      headers: streamHeaders(),
      streamEvents: [
        { data: { choices: [{ delta: { content: "here" } }] }, advanceMs: 100 },
        { data: omlxUsage },
      ],
      assistant: { model: "mtplx-inkling-2-mini-optimized-quality-fp16", output: 16 },
    });
    const text = one(pi, entries, 200, false);
    // 13.93 is the runner's own number, so it is not this extension's estimate and carries no tilde.
    expect(text).toContain("13.9 tok/s");
    expect(text).not.toContain("~13.9");
    const expanded = one(pi, entries, 200, true);
    expect(expanded).toContain("pre 2.66s @ 9.0 tok/s");
    // The published ttft is the runner's, not a client measurement, so it carries no tilde either.
    expect(expanded).toContain("ttft 2.66s");
  });

  it("bounds the aggregate, which divides the turn's tokens by the turn's own span", async () => {
    // Two calls in one turn is the one path that computes its own rate by division at fold time, and it is a
    // division this file performs, so it is one this file has to judge. 2,400 tokens over ~44ms is 54,000 tok/s;
    // the same tokens over a real span keep a rate, which is the control that stops this being a test of "never".
    const real = Date.now;
    const turnWithTwoCalls = async (perCallMs: number): Promise<string> => {
      let now = 1_000_000;
      Date.now = () => now;
      pi.appendedEntries.length = 0;
      const session = createContext();
      await pi.emit("session_start", { type: "session_start" }, session.context);
      await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: now }, session.context);
      for (const output of [1200, 1200]) {
        await pi.emit("before_provider_request", { type: "before_provider_request", payload: {} }, session.context);
        now += 1;
        await pi.emit(
          "after_provider_response",
          { type: "after_provider_response", status: 200, headers: streamHeaders() },
          session.context,
        );
        now += perCallMs;
        await pi.emit("message_end", { type: "message_end", message: { role: "assistant", model: "auto", usage: { output } } }, session.context);
        now += 1;
      }
      const message = { role: "assistant", model: "auto", usage: { output: 1200 } };
      await pi.emit(
        "turn_end",
        { type: "turn_end", turnIndex: 0, message, toolResults: [], messageEntryId: "m1", toolResultEntryIds: [] },
        session.context,
      );
      return one(pi, pi.appendedEntries.filter((entry) => entry.type === ENTRY_TYPE), 200);
    };
    try {
      expect(await turnWithTwoCalls(20)).not.toContain("tok/s");
      expect(await turnWithTwoCalls(6000)).toContain("tok/s");
    } finally {
      Date.now = real;
    }
  });
});
