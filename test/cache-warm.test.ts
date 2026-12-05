import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The stall fixture below needs a FIFO. Where mkfifo does not exist the test is skipped rather than failed:
// a missing coreutil is not a defect in the ceiling it is trying to prove.
const HAVE_MKFIFO = (() => {
  try {
    execFileSync("mkfifo", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

import { createContext, createFakePi } from "./harness.ts";

import {
  armDecision,
  classifyCatalystText,
  coldSeconds,
  DEFAULT_WARM_CONFIG,
  isHumanCatalyst,
  latestHumanActivity,
  latestRequestCatalyst,
  parseCallEvents,
  postCompactionWarmDecision,
  POST_COMPACTION_HUMAN_WINDOW_MS,
  POST_COMPACTION_MAX_REFRESHES,
  rooterKey,
  sessionRhythm,
  type CallEvidence,
  type CatalystRead,
  type WarmConfig,
} from "../lib/cache-warm.ts";

const MODULE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../extensions/cache-warm-policy.ts");

const NOW = Date.parse("2026-11-27T10:00:00.000Z");

function cfg(over: Partial<WarmConfig> = {}): WarmConfig {
  return { ...DEFAULT_WARM_CONFIG, ...over };
}

function row(over: Partial<CallEvidence> = {}): CallEvidence {
  return {
    atMs: NOW - 60_000,
    backend: "strata",
    model: "qwen3.8-flash-next-iq3_xxs",
    promptTokens: 42000,
    computedTokens: 12000,
    cacheHitRate: 0.71,
    aborted: false,
    ...over,
  };
}

/** A session that comes back every six minutes. */
const BUSY = { windowMs: 60 * 60_000, arrivals: 10, humanArrivalsPerHour: 10, medianGapMs: 360_000, lastArrivalMs: NOW - 120_000, sinceLastMs: 120_000 };
/** A session that wakes once and has been quiet since. */
const WAKE_ONCE = { windowMs: 60 * 60_000, arrivals: 1, humanArrivalsPerHour: 1, medianGapMs: undefined, lastArrivalMs: NOW - 50 * 60_000, sinceLastMs: 50 * 60_000 };

/**
 * Catalysts, in the shape `armDecision` takes.
 *
 * Every other rule in the gate can pass and still not justify a warm, so the fixtures say who opened the run. The
 * default when a caller passes none is `unknown`, which vetoes: a gate that armed on an unattributed turn would be
 * spending a re-prefill because nobody could say who it was for.
 */
const cat = (catalyst: CatalystRead["catalyst"], basis: string) => ({ compacting: false, catalyst: { catalyst, basis } });
const HUMAN = cat("terminal", "no peer or chat marker on a user-role turn");
const CHAT = cat("chat", "marker [pi-chat:");
const PEER = cat("peer", "customType pi-team-room-wake");

describe("catalyst of the newest request", () => {
  it("names a peer wake, a scheduled job and an auto-resume as machine turns, from the entry type alone", () => {
    // These are the customTypes this session's own transcript actually carries, so the mapping is against live
    // shapes rather than against names this file would have invented.
    const entry = (customType: string, minutes: number): unknown => ({
      type: "custom_message",
      customType,
      content: "whatever the peer asked for",
      timestamp: new Date(NOW - minutes * 60_000).toISOString(),
    });
    expect(latestRequestCatalyst([entry("pi-team-room-wake", 40), entry("pi-team-room-wake", 5)] as never)).toMatchObject({
      catalyst: "peer",
      basis: "customType pi-team-room-wake",
    });
    expect(latestRequestCatalyst([entry("pi-team-room-wake", 40), entry("schedule-run", 5)] as never).catalyst).toBe("unknown");
    expect(latestRequestCatalyst([entry("pi-team-room-wake", 40), entry("auto-resume-prompt", 5)] as never).catalyst).toBe("unknown");
    expect(latestRequestCatalyst([entry("pi-team-room-wake", 40), entry("memory:dream", 5)] as never).catalyst).toBe("unknown");
    // A pulse is peer chatter arriving alongside a wake, and it is the newest entry more often than the wake is.
    expect(latestRequestCatalyst([entry("pi-team-room-wake", 40), entry("pi-team-room-pulse", 5)] as never).catalyst).toBe("peer");
  });

  it("reads markers off a user-role turn, because on other pods the bridge delivers text rather than typed entries", () => {
    const user = (text: string, minutes: number): unknown => ({
      type: "message",
      message: { role: "user", content: [{ type: "text", text }] },
      timestamp: new Date(NOW - minutes * 60_000).toISOString(),
    });
    expect(latestRequestCatalyst([user("carry on with the roll", 60), user("[pi-chat:c3a58f38a1f27b91] Ed: turn the warming on", 20)] as never)).toMatchObject({
      catalyst: "chat",
    });
    expect(latestRequestCatalyst([user("[pi-chat:abc] a question", 60), user("[Team inbox — steer]\n[owns: pi-bot]\ndelegation", 10)] as never)).toMatchObject({
      catalyst: "peer",
      basis: "marker [Team inbox",
    });
    expect(latestRequestCatalyst([user("[Team inbox — steer] old", 60), user("please just finish the task", 5)] as never).catalyst).toBe("terminal");
    // A harness note that lands on a user-role turn is still not a human coming back.
    expect(latestRequestCatalyst([user("[background job complete] Background job mwzxhszq-sw3wgn succeeded", 5)] as never).catalyst).toBe("unknown");
    expect(latestRequestCatalyst([user("(auto-resume) This session stopped and was resumed.", 5)] as never).catalyst).toBe("unknown");
  });

  it("prefers the newest of the two shapes, since that is the turn the prefix now ends at", () => {
    const humanAt = new Date(NOW - 60_000).toISOString();
    const peerAt = new Date(NOW - 30_000).toISOString();
    const branch = [
      { type: "message", message: { role: "user", content: [{ type: "text", text: "do the thing" }] }, timestamp: humanAt },
      { type: "custom_message", customType: "pi-team-room-wake", content: "peer asked", timestamp: peerAt },
    ];
    expect(latestRequestCatalyst(branch as never).catalyst).toBe("peer");
    // And the other way round: a person typing after the peer wake is a human turn again.
    const later = new Date(NOW - 10_000).toISOString();
    expect(latestRequestCatalyst([...branch, { type: "message", message: { role: "user", content: "thanks, now ship it" }, timestamp: later }] as never).catalyst).toBe(
      "terminal",
    );
  });

  it("resolves a same-millisecond tie to the strongest claim, not to whichever entry the branch lists last", () => {
    // Measured live, and the reason this test exists: an auto-resume prompt and the team-room pulse that arrived with
    // it are written in one pass and share a timestamp (07:18:04.878Z on this session), so the label used to be
    // decided by entry order. rooter's ring showed `peer` on 73 of this session's requests and no catalyst on 41,
    // inside one continuous prefix chain, which read like a dropped header and was not one.
    const at = new Date(NOW - 4_000).toISOString();
    const resume = { type: "custom_message", customType: "auto-resume-prompt", content: "continue where you left off", timestamp: at };
    const pulse = { type: "custom_message", customType: "pi-team-room-pulse", content: "team pulse", timestamp: at };
    const typed = { type: "message", message: { role: "user", content: "ship it" }, timestamp: at };
    const chat = { type: "message", message: { role: "user", content: "[pi-chat:abc] Ed: ship it" }, timestamp: at };
    // Machine against machine: the arrival that has been named wins over the one that has not.
    expect(latestRequestCatalyst([resume, pulse] as never).catalyst).toBe("peer");
    expect(latestRequestCatalyst([pulse, resume] as never).catalyst).toBe("peer");
    // A person against a machine: the person wins, in either order, because a human turn is never reported as a
    // machine turn just because a nudge was stamped in the same millisecond.
    expect(latestRequestCatalyst([resume, typed] as never).catalyst).toBe("terminal");
    expect(latestRequestCatalyst([typed, resume] as never).catalyst).toBe("terminal");
    expect(latestRequestCatalyst([pulse, chat] as never).catalyst).toBe("chat");
    expect(latestRequestCatalyst([typed, chat] as never).catalyst).toBe("chat");
    // The basis says a tie was broken, so a reader can tell this read from a single uncontested opener.
    expect(latestRequestCatalyst([resume, pulse] as never).basis).toContain("tied with unknown");
    // Recency still outranks claim strength: an older person does not beat a newer machine arrival.
    const older = { type: "message", message: { role: "user", content: "ship it" }, timestamp: new Date(NOW - 9_000).toISOString() };
    expect(latestRequestCatalyst([older, pulse] as never).catalyst).toBe("peer");
  });

  it("answers unknown instead of throwing when the tail is unreadable, and never carries the text", () => {
    expect(latestRequestCatalyst([] as never)).toEqual({ catalyst: "unknown", basis: "no user or custom_message entry on the branch" });
    expect(latestRequestCatalyst([null, {}, { type: "message" }] as never).catalyst).toBe("unknown");
    expect(latestRequestCatalyst([{ type: "message", message: { role: "user", content: 42 }, timestamp: NOW }] as never).catalyst).toBe("unknown");
    expect(latestRequestCatalyst(undefined as never).catalyst).toBe("unknown");
    // The basis is what lands in the log, so it must not repeat the turn: a peer question can carry anything.
    const read = latestRequestCatalyst([{ type: "custom_message", customType: "pi-team-room-wake", content: "secret-ish text", timestamp: NOW }] as never);
    expect(JSON.stringify(read)).not.toContain("secret-ish");
    expect(classifyCatalystText("   \n  ").catalyst).toBe("unknown");
    expect(isHumanCatalyst("chat")).toBe(true);
    expect(isHumanCatalyst("terminal")).toBe(true);
    expect(isHumanCatalyst("peer")).toBe(false);
    expect(isHumanCatalyst("unknown")).toBe(false);
    expect(isHumanCatalyst(undefined)).toBe(false);
  });

  it("vetoes a warm the other rules would have armed, and says so on the row", () => {
    // The rest of the fixture is a textbook arm: 22,000 median recompute on sushi, 10 arrivals/h, 93s avoided.
    const rows = [row({ computedTokens: 20000, backend: "sushi" }), row({ computedTokens: 24000, backend: "sushi", cacheHitRate: 0.43 })];
    for (const catalyst of [PEER, { compacting: false, catalyst: { catalyst: "unknown" as const, basis: "customType schedule-run" } }]) {
      const decision = armDecision(rows, BUSY, cfg({ mode: "arm" }), "stop", catalyst);
      expect(decision.action).toBe("stop");
      expect(decision.reason).toContain("not a human coming back");
      expect(decision.reason).toContain("the other rules cleared, and a refresh would have avoided (93s at sushi's measured 236 tok/s)");
      // The point of putting this last: observe can count how often the rule alone mattered.
      expect(decision.detail.catalystVetoed).toBe(true);
      expect(decision.detail.medianComputedTokens).toBe(22000);
      expect(decision.detail.coldSecondsAvoided).toBe(93);
    }
    // A human catalyst on the same evidence still arms, so the precondition is a filter and not a kill switch.
    expect(armDecision(rows, BUSY, cfg({ mode: "arm" }), "stop", HUMAN).action).toBe("warm");
    expect(armDecision(rows, BUSY, cfg({ mode: "arm" }), "stop", CHAT).action).toBe("warm");
    // Omitting the catalyst is not the same as claiming one.
    expect(armDecision(rows, BUSY, cfg({ mode: "arm" }), "stop").action).toBe("stop");
  });
});

describe("rooter key", () => {
  it("is rooter's truncation of the Pi session id, which is what live rows are keyed by", () => {
    // `h:01a1a9b1-7` is the key this session's own rows arrive under; the session id is
    // `01a1a9b1-795c-7190-862e-cde05ddd7bc0`.
    expect(rooterKey("01a1a9b1-795c-7190-862e-cde05ddd7bc0")).toBe("h:01a1a9b1-7");
    expect(rooterKey(" 01a1a9b1-795c-7190 ")).toBe("h:01a1a9b1-7");
  });
});

describe("cold seconds", () => {
  it("prices recompute from rooter's measured cold rates, which are slower than the old assumption", () => {
    // 42,000 tokens is 178s on sushi at 236.7 tok/s and 20s on strata at 2,147 tok/s (rooter
    // /rooter/backends, 2026-11-27). The earlier table said 91s for sushi.
    expect(coldSeconds(42000, "sushi")).toBe(178);
    expect(coldSeconds(42000, "strata")).toBe(20);
    expect(coldSeconds(42000, "unknown-box")).toBeUndefined();
    expect(coldSeconds(0, "sushi")).toBeUndefined();
    // A caller that has the live counters uses them instead of the shipped table.
    expect(coldSeconds(42000, "sushi", { sushi: 4000 })).toBe(11);
  });
});

describe("parseCallEvents", () => {
  const body = {
    events: [
      { ts: "2026-11-27T09:59:00Z", kind: "gen", key: "h:01a1a9b1-7", backend: "strata", prompt_tokens: 40000, prompt_tokens_computed: 15000, cache_hit_rate: 0.62, status: 200 },
      { ts: "2026-11-27T09:58:00Z", kind: "gen", key: "h:01a1a9b1-7", backend: "strata", prompt_tokens: 38000, prompt_tokens_computed: 11000, cache_hit_rate: 0.71, status: 499, aborted: true },
      // Another session's rows, a health probe, and a stale row must not enter the median.
      { ts: "2026-11-27T09:57:00Z", kind: "gen", key: "h:01a1f966-8", backend: "sushi", prompt_tokens: 90000, prompt_tokens_computed: 90000, cache_hit_rate: 0, status: 200 },
      { ts: "2026-11-27T09:56:00Z", kind: "health", key: "h:01a1a9b1-7", prompt_tokens: 0, prompt_tokens_computed: 0 },
      { ts: "2026-11-26T09:00:00Z", kind: "gen", key: "h:01a1a9b1-7", backend: "strata", prompt_tokens: 12000, prompt_tokens_computed: 12000, cache_hit_rate: 0, status: 200 },
      { ts: "2026-11-27T09:55:00Z", kind: "gen", key: "h:01a1a9b1-7", backend: "strata", prompt_tokens: 36000, cache_hit_rate: 0.9 },
    ],
  };

  it("keeps this session's generations inside the window, oldest first", () => {
    const rows = parseCallEvents(body, "h:01a1a9b1-7", NOW, cfg());
    expect(rows.map((r) => r.computedTokens)).toEqual([11000, 15000]);
    expect(rows[0]?.aborted).toBe(true);
    expect(rows[1]?.backend).toBe("strata");
  });

  it("accepts a bare list too, and rejects a body that is neither", () => {
    expect(parseCallEvents(body.events, "h:01a1a9b1-7", NOW, cfg()).length).toBe(2);
    expect(parseCallEvents(null, "h:01a1a9b1-7", NOW, cfg())).toEqual([]);
    expect(parseCallEvents({ events: "nope" }, "h:01a1a9b1-7", NOW, cfg())).toEqual([]);
  });
});

describe("sessionRhythm", () => {
  const branch = [
    { type: "message", message: { role: "user" }, timestamp: "2026-11-27T09:00:00Z" },
    { type: "message", message: { role: "assistant" }, timestamp: "2026-11-27T09:01:00Z" },
    { type: "message", message: { role: "toolResult" }, timestamp: "2026-11-27T09:02:00Z" },
    { type: "message", message: { role: "user" }, timestamp: "2026-11-27T09:30:00Z" },
    { type: "custom", customType: "turn-stats", timestamp: "2026-11-27T09:31:00Z" },
    // A peer wake inside the window, which is exactly the entry that must not move the rate: machine catalysts
    // persist as custom_message, and a bar that counted them would warm prefixes nobody is coming back to read.
    { type: "custom_message", customType: "pi-team-room-wake", timestamp: "2026-11-27T09:35:00Z" },
    { type: "message", message: { role: "user" }, timestamp: "2026-11-26T09:30:00Z" },
    { type: "compaction", timestamp: "2026-11-27T09:40:00Z", tokensBefore: 100000 },
  ];

  it("counts human turns, not traffic: only user messages are arrivals", () => {
    const rhythm = sessionRhythm(branch, NOW, 60 * 60_000);
    expect(rhythm.arrivals).toBe(2);
    expect(rhythm.humanArrivalsPerHour).toBe(2);
    expect(rhythm.medianGapMs).toBe(1_800_000);
    expect(rhythm.sinceLastMs).toBe(30 * 60_000);
  });

  it("reports an empty rhythm honestly rather than as a busy session", () => {
    const rhythm = sessionRhythm([], NOW, 60 * 60_000);
    expect(rhythm.arrivals).toBe(0);
    expect(rhythm.humanArrivalsPerHour).toBe(0);
    expect(rhythm.medianGapMs).toBeUndefined();
    expect(rhythm.lastArrivalMs).toBeUndefined();
    expect(rhythm.sinceLastMs).toBeUndefined();
  });
});

describe("postCompactionWarmDecision", () => {
  const human = (ageMs: number | undefined) => ({
    atMs: ageMs === undefined ? undefined : NOW - ageMs,
    catalyst: "terminal" as const,
    basis: "terminal input",
    newest: { catalyst: "terminal" as const, basis: "terminal input" },
  });

  it("arms for a literal human interaction inside the window", () => {
    const decision = postCompactionWarmDecision(human(5 * 60_000), NOW);
    expect(decision.action).toBe("warm");
    expect(decision.refreshCount).toBe(0);
    expect(decision.humanRecent).toBe(true);
  });

  it("stops for a human interaction older than the window, for an undated entry and for no human at all", () => {
    expect(postCompactionWarmDecision(human(POST_COMPACTION_HUMAN_WINDOW_MS + 1), NOW).action).toBe("stop");
    expect(postCompactionWarmDecision(human(undefined), NOW).action).toBe("stop");
    expect(postCompactionWarmDecision(undefined, NOW).action).toBe("stop");
  });

  it("stops when the bounded refresh ceiling is reached", () => {
    const decision = postCompactionWarmDecision(human(5 * 60_000), NOW, POST_COMPACTION_MAX_REFRESHES);
    expect(decision.action).toBe("stop");
    expect(decision.reason).toContain("cap reached");
    // The human was recent; the cap is the reason for the stop, not the recency.
    expect(decision.humanRecent).toBe(true);
  });

  it("honours a caller-supplied window instead of the default", () => {
    const decision = postCompactionWarmDecision(human(2 * 60_000), NOW, 0, 60_000);
    expect(decision.action).toBe("stop");
  });
});

describe("armDecision", () => {
  it("observe mode stops everything and says that is why", () => {
    const decision = armDecision([row(), row()], BUSY, cfg(), "warm", HUMAN);
    expect(decision.action).toBe("stop");
    expect(decision.reason).toContain("pi said warm");
    expect(decision.reason).toContain("observe mode");
    expect(decision.detail.mode).toBe("observe");
  });

  it("vetoes a session already reading its prompt from cache, because a warm there saves nothing", () => {
    const decision = armDecision([row({ computedTokens: 12000 }), row({ cacheHitRate: 0.998, computedTokens: 219 })], BUSY, cfg({ mode: "arm" }), "stop", HUMAN);
    expect(decision.action).toBe("stop");
    expect(decision.reason).toContain("99% cache read");
    expect(decision.reason).toContain("saves nothing");
  });

  it("stops when the median recompute is under the floor, and prices what it would have saved", () => {
    // This session's real numbers: 219-924 tokens recomputed on a 91k prompt. Nothing to warm.
    const rows = [row({ computedTokens: 329 }), row({ computedTokens: 646 }), row({ computedTokens: 504 })];
    const decision = armDecision(rows, BUSY, cfg({ mode: "arm" }), "stop", HUMAN);
    expect(decision.action).toBe("stop");
    expect(decision.detail.medianComputedTokens).toBe(504);
    expect(decision.reason).toContain("under the 10000 floor");
    expect(decision.reason).toContain("(0s at strata's measured 2147 tok/s)");
  });

  it("refuses a session that has already been silent longer than a refresh would have to cover", () => {
    // The sharpest bar, checked first: a warm protects the entry until the next call, and this session has gone
    // 50 minutes without one against the 22-minute bar (the top of rooter's measured-resident side: resident at
    // 18.7 and 22.3 minutes, gone by 30.9).
    const decision = armDecision([row({ computedTokens: 40000 })], WAKE_ONCE, cfg({ mode: "arm" }), "stop", HUMAN);
    expect(decision.action).toBe("stop");
    expect(decision.reason).toContain("nothing has arrived for 50m, longer than the 22m a refresh would have to cover");
    expect(decision.detail.sinceLastMs).toBe(3_000_000);
  });

  it("refuses a warm whose saving is noise, because a refresh replays the whole prompt", () => {
    // ~29,000 recomputed tokens on strata is 14 seconds at its measured 2,147 tok/s: real recompute, over the
    // token floor, on a session that keeps arriving - and not worth a replay of a 42,000-token prompt.
    const rows = [row({ computedTokens: 30000, backend: "strata" }), row({ computedTokens: 28000, backend: "strata", cacheHitRate: 0.3 })];
    const decision = armDecision(rows, BUSY, cfg({ mode: "arm" }), "stop", HUMAN);
    expect(decision.action).toBe("stop");
    expect(decision.reason).toContain("a refresh avoids only (14s at strata's measured 2147 tok/s), under the 30s a replay of 42000 prompt tokens is worth");
    expect(decision.detail.coldSecondsAvoided).toBe(14);
  });

  it("does not let an unpriced box pass as a cheap one", () => {
    // An unknown backend has no rate, so there is no seconds figure to trip the bar on: the gate cannot claim a
    // saving it never priced, and it must not veto for a reason it does not have.
    const rows = [row({ computedTokens: 24000, backend: "unheardof", cacheHitRate: 0.4 })];
    const decision = armDecision(rows, BUSY, cfg({ mode: "arm" }), "stop", HUMAN);
    expect(decision.action).toBe("warm");
    expect(decision.reason).not.toContain("avoids");
    expect(decision.detail.coldSecondsAvoided).toBeUndefined();
  });

  it("refuses a session nobody has written to in the last hour, even one still arriving", () => {
    // 1 human turn spread over a two-hour window, and fresh enough that the idle bar is not what stops it.
    const slow = { ...WAKE_ONCE, windowMs: 2 * 60 * 60_000, arrivals: 1, humanArrivalsPerHour: 0.5, sinceLastMs: 60_000, lastArrivalMs: NOW - 60_000 };
    const decision = armDecision([row({ computedTokens: 40000 })], slow, cfg({ mode: "arm" }), "stop", HUMAN);
    expect(decision.action).toBe("stop");
    expect(decision.reason).toContain("0.50 human arrivals/h is under the 1/h bar");
  });

  it("arms on the case the bar exists for: one human message in the last hour, then idle", () => {
    // Ed's pattern, stated in Chat: he sits down, sends something, idle compaction makes headroom, and warming
    // should follow it. One arrival in an hour is 1/h, and at the old floor of 2 that exact case was refused by
    // the bar whose job was to permit it.
    const justBack = {
      ...WAKE_ONCE,
      arrivals: 1,
      humanArrivalsPerHour: 1,
      lastArrivalMs: NOW - 10 * 60_000,
      sinceLastMs: 10 * 60_000,
    };
    const decision = armDecision([row({ computedTokens: 40000, backend: "sushi" })], justBack, cfg({ mode: "arm" }), "stop", HUMAN);
    expect(decision.action).toBe("warm");
    expect(decision.reason).toContain("1.00 human arrivals/h");
    expect(decision.detail.humanArrivalsPerHour).toBe(1);
  });

  it("arms when a busy session is doing the cold work a warm would have avoided", () => {
    const rows = [row({ computedTokens: 20000, backend: "sushi" }), row({ computedTokens: 24000, backend: "sushi", cacheHitRate: 0.43 })];
    const decision = armDecision(rows, BUSY, cfg({ mode: "arm" }), "stop", HUMAN);
    expect(decision.action).toBe("warm");
    expect(decision.reason).toContain("median recompute 22000 tokens over 2 calls");
    expect(decision.reason).toContain("a refresh avoids (93s at sushi's measured 236 tok/s)");
    expect(decision.detail.coldSecondsAvoided).toBe(93);
    expect(decision.detail.coldSource).toBe("rate table");
    expect(decision.detail.humanArrivalsPerHour).toBe(10);
  });

  it("prices a warm from what the session's own calls actually cost, when rooter timed them", () => {
    // prefill_ms is measured per call, so a session that already paid for a cold recompute in this window
    // states its own price: 61s observed beats any table.
    const rows = [row({ computedTokens: 20000, backend: "sushi", prefillMs: 61_000 }), row({ computedTokens: 24000, backend: "sushi", prefillMs: 84_000 })];
    const decision = armDecision(rows, BUSY, cfg({ mode: "arm" }), "stop", HUMAN);
    expect(decision.action).toBe("warm");
    expect(decision.detail.coldSecondsAvoided).toBe(73);
    expect(decision.detail.coldSource).toBe("observed");
    expect(decision.reason).toContain("a refresh avoids (73s of sushi prefill this session already paid in this window)");
  });

  it("ignores a cache reload's prefill time when pricing a cold refresh", () => {
    // A 300-token recompute at 2,000ms of prefill is a prefix reload, not a re-prefill. Pricing a 22,000-token
    // warm from it would claim a warm is free.
    const rows = [row({ computedTokens: 300, backend: "sushi", prefillMs: 2000, cacheHitRate: 0.999 }), row({ computedTokens: 24000, backend: "sushi", cacheHitRate: 0.45 })];
    const decision = armDecision(rows, BUSY, cfg({ mode: "arm" }), "stop", HUMAN);
    // 12,150 is the median recompute of the two calls, priced from the table because the only measured prefill
    // in the window was a reload, not a re-prefill.
    expect(decision.detail.medianComputedTokens).toBe(12150);
    expect(decision.detail.coldSecondsAvoided).toBe(51);
    expect(decision.detail.coldSource).toBe("rate table");
  });

  it("stops with no evidence rather than arming on an empty median", () => {
    const decision = armDecision([], BUSY, cfg({ mode: "arm" }), "warm", HUMAN);
    expect(decision.action).toBe("stop");
    expect(decision.reason).toContain("no rooter call rows for this session");
    expect(decision.detail.evidenceCalls).toBe(0);
  });
});

describe("cache-warm-policy extension", () => {
  let cwd = "";

  beforeEach(async () => {
    // A fresh cwd per test: the decision log is append-only, so a second test reading it would otherwise
    // read the first test's decision and pass on someone else's evidence.
    cwd = await mkdtemp(path.join(os.tmpdir(), "cache-warm-"));
    // The suite promises "everything here runs without infrastructure" (.woodpecker/ci.yaml), and this file
    // broke that promise twice over. (a) A test that took no position on fetch reached the real rooter, which
    // resolved in a dev pod and hung in a CI step pod for ~30s (the OS resolver's own timeout, which a fetch
    // abort does not interrupt), failing pipelines 167-170 as a timeout rather than an assertion. (b) The mode
    // came from the ambient environment, and the shared `config` ConfigMap briefly set CACHE_WARM_MODE=arm
    // (home-ops 0cbefe7, 28 Nov 11:58 AWST) before it was reverted to observe (home-ops 9eac941, 28 Nov 13:41
    // AWST), so a suite run inside a pod during that 90-minute window inherited "arm" and a test named "in
    // observe mode" asserted against a mode it never chose. The fleet runs observe today. Every test starts
    // from observe and no network.
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("CACHE_WARM_")) delete process.env[key];
    }
    // The post-compaction warm arms a real settle timer (1.5s by default). Left at its default it would fire in the
    // middle of whichever test happened to be running, writing a row nobody asserted on: park it out of reach here,
    // and let the tests that are about the sender set a 1ms delay and wait for it.
    process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS = "600000";
    stubFetch(() => ({ ok: true, status: 200, body: { events: [] } }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function load(): Promise<any> {
    vi.resetModules();
    return await import(MODULE);
  }

  function stubFetch(handler: (url: string) => { ok: boolean; status?: number; body?: unknown }) {
    vi.stubGlobal(
      "fetch",
      async (url: string) => {
        const result = handler(String(url));
        return {
          ok: result.ok,
          status: result.status ?? 200,
          json: async () => result.body,
        };
      },
    );
  }

  async function readLog(): Promise<any[]> {
    const text = await readFile(path.join(cwd, ".pi", "cache-warm", "log.jsonl"), "utf8");
    return text.trim().split("\n").map((line) => JSON.parse(line));
  }

  // `promptCache` is the fleet catalogue's own declaration (`rooter/auto`, models.json). It is here because the
  // post-compaction warm refuses a model that declares no cache lifetime, and every other test should be able to
  // reach that path without inventing a model.
  const rooterModel = {
    provider: "rooter",
    id: "auto",
    baseUrl: "https://rooter.dev.initialed85.cc/v1",
    apiKey: "sk-test",
    promptCache: { short: 1800 },
  };

  // Rooter rows and branch entries are stamped relative to the real clock: the extension judges evidence
  // against Date.now(), and absolute timestamps would age out of its window whenever the suite runs later
  // in the day than the fixtures assume.
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  /**
   * A branch whose arrivals are a person typing, at `minutes` ago.
   *
   * The gate will not arm on a turn it cannot attribute to a human, so a fixture that wants a warm has to say who
   * asked for it. Entries carry text the way Pi persists them - a user-role message with a content block - which is
   * also what `latestRequestCatalyst` reads on a pod.
   */
  function humanBranch(...minutesAgo: number[]): unknown[] {
    return minutesAgo.map((minutes) => ({
      type: "message",
      message: { role: "user", content: [{ type: "text", text: `what I wanted next (${minutes}m ago)` }] },
      timestamp: ago(minutes),
    }));
  }

  it("answers every decision explicitly, in observe mode, and logs both sides of it", async () => {
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);
    expect(pi.lifecycleEvents).toContain("cache_warming_decision");

    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.0219,
      continuationProbability: 0.15,
      action: "stop",
    }, ctx.context);

    // A handler that returned nothing would make Pi fall back to its own answer, which on this fleet is
    // always "stop" - so the gate would silently never exist. The answer has to be explicit.
    expect(result).toEqual({ action: "stop" });

    const [record] = await readLog();
    expect(record.mode).toBe("observe");
    expect(record.actionFromPi).toBe("stop");
    expect(record.action).toBe("stop");
    expect(record.warmCost).toBe(0.0041);
    expect(record.continuationProbability).toBe(0.15);
    expect(record.phase).toBe("idle");
    expect(record.rooterKey).toBe("h:01a1a9b1-7");
    // Observe mode still runs the gate, because the point of shipping dark is to see what the gate would have
    // armed. `action` is what happened; `gateVerdict` is what the policy thought.
    expect(record.reason).toContain("observe mode sends nothing; the gate would have said stop:");
    expect(record.gateVerdict).toBe("stop");
  });

  it("records a would-warm verdict while shipping dark, so observe mode can prove the gate arms something", async () => {
    stubFetch(() => ({
      ok: true,
      body: {
        events: [
          { ts: ago(8), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 44000, prompt_tokens_computed: 24000, prefill_ms: 101000, cache_hit_rate: 0.45, status: 200 },
        ],
      },
    }));
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);
    const branch = humanBranch(30, 12, 9);
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model: rooterModel, branch });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.09,
      continuationProbability: 0.15,
      action: "warm",
    }, ctx.context);
    expect(result).toEqual({ action: "stop" });
    const [record] = await readLog();
    expect(record.gateVerdict).toBe("warm");
    expect(record.reason).toContain("the gate would have said warm");
    // 101s of prefill was measured on this session's own call, so no rate table was needed.
    expect(record.evidence.coldSource).toBe("observed");
    expect(record.evidence.coldSecondsAvoided).toBe(101);
  });

  it("answers stop when the gate itself cannot finish, so Pi's economics never decide a warm", async () => {
    // Pi falls back to its own decision when a handler throws (`cache-warmer.js:220`). Today rooter declares no
    // cost so that fallback stops; the moment it prices a model, a gate that threw mid-thought would be both
    // invisible and armed. This is the arm-mode version of that hole.
    process.env.CACHE_WARM_MODE = "arm";
    stubFetch(() => ({ ok: true, body: { events: [] } }));
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel });
    // `sessionRhythm` reads the branch directly, which is the un-caught path in the decision.
    ctx.context.sessionManager.getBranch = () => {
      throw new Error("session store unavailable");
    };
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.09,
      continuationProbability: 0.15,
      action: "warm",
    }, ctx.context);

    expect(result).toEqual({ action: "stop" });
    const [record] = await readLog();
    expect(record.mode).toBe("arm");
    expect(record.actionFromPi).toBe("warm");
    expect(record.action).toBe("stop");
    expect(record.reason).toContain("gate failed: Error: session store unavailable");
    delete process.env.CACHE_WARM_MODE;
  });

  it("reads this session's evidence from rooter keyed by the session id, and arms when it clears the bars", async () => {
    process.env.CACHE_WARM_MODE = "arm";
    stubFetch((url) => {
      expect(url).toContain("/rooter/events?limit=64&key=h%3A01a1a9b1-7");
      expect(url.startsWith("https://rooter.dev.initialed85.cc")).toBe(true);
      return {
        ok: true,
        body: {
          events: [
            { ts: ago(10), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.52, status: 200 },
            { ts: ago(5), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 44000, prompt_tokens_computed: 24000, cache_hit_rate: 0.45, status: 200 },
          ],
        },
      };
    });

    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);

    const branch = humanBranch(50, 30, 10);
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.0219,
      continuationProbability: 0.15,
      action: "stop",
    }, ctx.context);

    expect(result).toEqual({ action: "warm" });
    const [record] = await readLog();
    expect(record.evidence.medianComputedTokens).toBe(22000);
    expect(record.evidence.coldSecondsAvoided).toBe(93);
    expect(record.rhythm.humanArrivalsPerHour).toBe(3);
    // The name is the point: the old key read like all traffic, and it never was.
    expect(record.rhythm).not.toHaveProperty("arrivalsPerHour");
    expect(record.evidenceSource.ok).toBe(true);
    delete process.env.CACHE_WARM_MODE;
  });

  it("refuses to warm while this session's own request is still generating", async () => {
    // Pi's default mode asks for a refresh mid-turn only. A warm sent then is a second request on the box that
    // is already generating this session's turn, and the turn's own call rewrites the prefix it would protect.
    process.env.CACHE_WARM_MODE = "arm";
    stubFetch(() => ({
      ok: true,
      body: {
        events: [
          { ts: ago(10), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.52, status: 200 },
          { ts: ago(5), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 44000, prompt_tokens_computed: 24000, cache_hit_rate: 0.45, status: 200 },
        ],
      },
    }));
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);
    const ctx = createContext({
      cwd,
      sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0",
      model: rooterModel,
      branch: humanBranch(50, 30, 10),
      idle: false,
    });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.0219,
      continuationProbability: 0.15,
      action: "warm",
    }, ctx.context);

    expect(result).toEqual({ action: "stop" });
    const [record] = await readLog();
    expect(record.reason).toContain("the agent is mid-turn");
    expect(record.evidence.agentActive).toBe(true);
    delete process.env.CACHE_WARM_MODE;
  });

  it("reads Pi's own streaming phase as mid-turn as well, so the default mode arms nothing", async () => {
    // `continuationProbability` is 1 exactly when the warmer is in its streaming phase, which is all `cacheWarming:
    // "streaming"` ever produces. A session that happens to report idle must not arm on that either.
    process.env.CACHE_WARM_MODE = "arm";
    stubFetch(() => ({
      ok: true,
      body: {
        events: [
          { ts: ago(10), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.52, status: 200 },
          { ts: ago(5), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 44000, prompt_tokens_computed: 24000, cache_hit_rate: 0.45, status: 200 },
        ],
      },
    }));
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch: humanBranch(50, 30, 10) });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.0219,
      continuationProbability: 1,
      action: "warm",
    }, ctx.context);

    expect(result).toEqual({ action: "stop" });
    const [record] = await readLog();
    expect(record.reason).toContain("the agent is mid-turn");
    expect(record.phase).toBe("streaming");
    delete process.env.CACHE_WARM_MODE;
  });

  it("derives the recompute from cached_tokens when a backend publishes no accounting", async () => {
    // Measured on the fleet harvest 2026-11-29: 208 of 217 sushi rows carry prompt_tokens_computed, prefill_ms and
    // cache_hit_rate; no strata row carries any of them, but 507 of 509 carry cached_tokens. Before this rule a
    // session that had made 509 strata calls read to the gate as a session that had made none.
    process.env.CACHE_WARM_MODE = "arm";
    stubFetch(() => ({
      ok: true,
      body: {
        events: [
          { ts: ago(12), kind: "gen", key: "h:01a1a9b1-7", backend: "strata", prompt_tokens: 120000, cached_tokens: 20000, status: 200 },
          { ts: ago(6), kind: "gen", key: "h:01a1a9b1-7", backend: "strata", prompt_tokens: 110000, cached_tokens: 15000, status: 200 },
        ],
      },
    }));
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch: humanBranch(50, 30, 10) });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.0219,
      continuationProbability: 0.15,
      action: "warm",
    }, ctx.context);

    expect(result).toEqual({ action: "warm" });
    const [record] = await readLog();
    expect(record.evidence.evidenceAccounting).toBe("derived");
    expect(record.evidence.medianComputedTokens).toBe(97500);
    expect(record.evidence.lastCacheHitRate).toBeCloseTo(15000 / 110000, 4);
    // No strata row carries prefill_ms, so the cost avoided is priced from the rate table, not measured, and the
    // decision row has to say which one it is.
    expect(record.evidence.coldSource).toBe("rate table");
    expect(record.reason).toContain("strata's measured 2147 tok/s");
    delete process.env.CACHE_WARM_MODE;
  });

  it("refuses to arm a warm when the turn that opened the run came from a peer, and still writes the row", async () => {
    // Ed's case, in arm mode, on evidence that clears every other bar: the prefix at the end of this run is the
    // one a peer's one-off question was built on, and the session goes back to dormant after it answers.
    process.env.CACHE_WARM_MODE = "arm";
    stubFetch(() => ({
      ok: true,
      body: {
        events: [
          { ts: ago(10), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.52, status: 200 },
          { ts: ago(5), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 44000, prompt_tokens_computed: 24000, cache_hit_rate: 0.45, status: 200 },
        ],
      },
    }));
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);

    const branch = [
      ...humanBranch(50, 30, 10),
      // The newest thing on the session is a team-room delegation, which is what the run replays.
      { type: "custom_message", customType: "pi-team-room-wake", content: "[Team inbox - steer] implement the catalyst rule", timestamp: ago(2) },
    ];
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.0219,
      continuationProbability: 0.15,
      action: "stop",
    }, ctx.context);

    expect(result).toEqual({ action: "stop" });
    const [record] = await readLog();
    expect(record.catalyst).toBe("peer");
    expect(record.catalystBasis).toBe("customType pi-team-room-wake");
    expect(record.reason).toContain("not a human coming back");
    expect(record.reason).toContain("left to expire");
    // The row says the rule was the only thing that stopped a spend, which is the number observe mode collects.
    expect(record.evidence.catalystVetoed).toBe(true);
    expect(record.evidence.medianComputedTokens).toBe(22000);
    expect(record.evidence.coldSecondsAvoided).toBe(93);
    expect(record.rhythm.humanArrivalsPerHour).toBe(3);
    // And no text from the turn reached the log.
    expect(JSON.stringify(record)).not.toContain("implement the catalyst rule");
    delete process.env.CACHE_WARM_MODE;
  });

  it("leaves a chat-catalysed run to the existing rules, and names the catalyst on the row either way", async () => {
    // The other half of the acceptance check: a `[pi-chat:...]` turn behaves exactly as it did before this rule
    // existed, so the recompute / savedSeconds / arrivals bars are what decide it.
    process.env.CACHE_WARM_MODE = "arm";
    stubFetch(() => ({
      ok: true,
      body: {
        events: [
          { ts: ago(10), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.52, status: 200 },
          { ts: ago(5), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 44000, prompt_tokens_computed: 24000, cache_hit_rate: 0.45, status: 200 },
        ],
      },
    }));
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);

    const branch = [
      { type: "message", message: { role: "user", content: [{ type: "text", text: "old turn" }] }, timestamp: ago(50) },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "previous turn" }] }, timestamp: ago(30) },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "[pi-chat:c3a58f38a1f27b91] Ed: is the warming thing on?" }] }, timestamp: ago(10) },
    ];
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.0219,
      continuationProbability: 0.15,
      action: "stop",
    }, ctx.context);

    expect(result).toEqual({ action: "warm" });
    const [record] = await readLog();
    expect(record.catalyst).toBe("chat");
    expect(record.catalystBasis).toBe("marker [pi-chat:");
    expect(record.action).toBe("warm");
    expect(record.reason).toContain("catalyst chat");
    expect(record.evidence.catalystVetoed).toBeUndefined();
    delete process.env.CACHE_WARM_MODE;
  });

  it("keeps the row and Pi's stop in observe mode when the catalyst vetoes", async () => {
    stubFetch(() => ({
      ok: true,
      body: {
        events: [{ ts: ago(6), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 44000, prompt_tokens_computed: 24000, prefill_ms: 101000, cache_hit_rate: 0.45, status: 200 }],
      },
    }));
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);
    const branch = [
      // Quiet enough to stay under the 22-minute idle bar, so the catalyst veto is what this test observes.
      ...humanBranch(40, 12),
      { type: "custom_message", customType: "pi-team-room-wake", content: "a peer asked", timestamp: ago(4) },
    ];
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190", model: rooterModel, branch });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.09,
      continuationProbability: 0.15,
      action: "stop",
    }, ctx.context);

    expect(result).toEqual({ action: "stop" });
    const [record] = await readLog();
    expect(record.mode).toBe("observe");
    expect(record.action).toBe("stop");
    expect(record.catalyst).toBe("peer");
    expect(record.reason).toContain("observe mode sends nothing; the gate would have said stop:");
    expect(record.reason).toContain("not a human coming back");
    expect(record.evidence.catalystVetoed).toBe(true);
  });

  it("fails closed when rooter is unreadable, and records why rather than guessing", async () => {
    process.env.CACHE_WARM_MODE = "arm";
    stubFetch(() => ({ ok: false, status: 503 }));

    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);

    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.0219,
      continuationProbability: 0.15,
      action: "warm",
    }, ctx.context);

    expect(result).toEqual({ action: "stop" });
    const [record] = await readLog();
    expect(record.evidenceSource.error).toBe("rooter events HTTP 503");
    expect(record.reason).toContain("no rooter call rows for this session");
    delete process.env.CACHE_WARM_MODE;
  });

  it("stops when the provider is not rooter, since there is no per-call evidence to judge from", async () => {
    process.env.CACHE_WARM_MODE = "arm";
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);

    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model: { provider: "retainer", id: "auto", baseUrl: "https://retainer.dev.initialed85.cc/v1" } });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0,
      missCost: 0,
      continuationProbability: 0.15,
      action: "stop",
    }, ctx.context);

    expect(result).toEqual({ action: "stop" });
    const [record] = await readLog();
    expect(record.evidenceSource.error).toBe("current provider is not rooter, so there is no per-call evidence");
    delete process.env.CACHE_WARM_MODE;
  });

  it("/cache-warm reports the mode, the last decision and the rhythm it came from", async () => {
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model: rooterModel });

    await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.0219,
      continuationProbability: 1,
      action: "warm",
    }, ctx.context);

    await pi.commands.get("cache-warm")?.handler?.("", ctx.context);
    const notice = ctx.ui.notifications.at(-1)?.message ?? "";
    expect(notice).toContain("cache warm policy: observe");
    expect(notice).toContain("pi warm -> us stop");
    expect(notice).toContain("median recompute n/a");
    // continuationProbability 1 is Pi's streaming phase, which the log has to show rather than assume idle.
    expect(notice).toContain("last decision");
    expect(notice).toContain(".pi/cache-warm/log.jsonl");
  });

  it("vetoes a warm while a summarisation is in flight, whichever extension noticed first", async () => {
    process.env.CACHE_WARM_MODE = "arm";
    stubFetch(() => ({
      ok: true,
      body: {
        events: [
          { ts: ago(6), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 60000, prompt_tokens_computed: 40000, cache_hit_rate: 0.3, status: 200 },
        ],
      },
    }));
    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);

    const branch = humanBranch(20, 10, 3);
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model: rooterModel, branch });

    await pi.emit("session_before_compact", { type: "session_before_compact" }, ctx.context);
    const [during] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.09,
      continuationProbability: 0.15,
      action: "warm",
    }, ctx.context);
    expect(during).toEqual({ action: "stop" });

    await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
    const [after] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.09,
      continuationProbability: 0.15,
      action: "warm",
    }, ctx.context);
    expect(after).toEqual({ action: "warm" });

    const records = await readLog();
    expect(records[0]?.compacting).toBe(true);
    expect(records[0]?.reason).toContain("a summarisation is in flight");
    expect(records[1]?.compacting).toBe(false);
    delete process.env.CACHE_WARM_MODE;
  });

  it("keeps a log it cannot write from changing the decision", async () => {
    // Not "/proc/something", which asserted nothing on a privileged runner: a CI container running as root
    // reaches paths a dev pod does not, so the write never failed there and the test waited 30s for an error
    // that never arrived. A directory sitting where the log file should be fails for any uid, always EISDIR.
    const logDir = path.join(cwd, ".pi", "cache-warm");
    await mkdir(logDir, { recursive: true });
    await mkdir(path.join(logDir, "log.jsonl"));

    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model: rooterModel });
    const [result] = await pi.emit("cache_warming_decision", {
      type: "cache_warming_decision",
      warmCost: 0.0041,
      missCost: 0.0219,
      continuationProbability: 0.15,
      action: "warm",
    }, ctx.context);
    expect(result).toEqual({ action: "stop" });

    // The failure has to be visible somewhere, because an unwritable log is exactly the state in which a tool
    // that says nothing looks healthy.
    await pi.commands.get("cache-warm")?.handler?.("", ctx.context);
    const notice = ctx.ui.notifications.at(-1)?.message ?? "";
    expect(notice).toContain("log problem: 1 write(s) failed");
    // EISDIR, not a permission error: the point of the fixture is that it fails for any uid.
    expect(notice).toContain("EISDIR");
  });

  it.skipIf(!HAVE_MKFIFO)("returns the decision inside the ceiling when the log write never comes back", async () => {
    // A FIFO with no reader blocks on open, which is the shape that would actually hurt: a wedged volume
    // turning a dark build into a turn-end stall. appendFile cannot be cancelled, so what is being asserted is
    // the race - the decision lands on time and the wedged write is not re-bought on the next decision.
    const logDir = path.join(cwd, ".pi", "cache-warm");
    await mkdir(logDir, { recursive: true });
    execFileSync("mkfifo", [path.join(logDir, "log.jsonl")]);

    const mod = await load();
    const pi = createFakePi();
    mod.default(pi as any);
    const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model: rooterModel });
    const decide = () =>
      pi.emit("cache_warming_decision", {
        type: "cache_warming_decision",
        warmCost: 0.0041,
        missCost: 0.0219,
        continuationProbability: 0.15,
        action: "warm",
      }, ctx.context);

    const firstStart = Date.now();
    const [first] = await decide();
    const firstMs = Date.now() - firstStart;
    expect(first).toEqual({ action: "stop" });
    // At or above the ceiling (that is the race firing) and far below a 30s stall.
    expect(firstMs).toBeGreaterThanOrEqual(1900);
    expect(firstMs).toBeLessThan(6000);

    const secondStart = Date.now();
    const [second] = await decide();
    const secondMs = Date.now() - secondStart;
    expect(second).toEqual({ action: "stop" });
    // The stall latch: the second decision does not queue a second wedged write and pay the ceiling again.
    expect(secondMs).toBeLessThan(500);

    await pi.commands.get("cache-warm")?.handler?.("", ctx.context);
    const notice = ctx.ui.notifications.at(-1)?.message ?? "";
    expect(notice).toContain("log problem: 1 write(s) failed (no write inside 2000ms) and 1 decision(s) were not written while a wedged write was outstanding");
  });

  describe("the post-compaction warm", () => {
    // A compaction leaves a cold prefix and nobody mid-turn. The warm is bounded and owed to a person who was
    // here recently, not to a session that merely compacted - the two are not the same thing.
    it("arms for a session with a literal human interaction inside the window", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      stubFetch(() => ({
        ok: true,
        body: {
          events: [
            { ts: ago(8), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.45, status: 200 },
            { ts: ago(3), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 44000, prompt_tokens_computed: 24000, cache_hit_rate: 0.42, status: 200 },
          ],
        },
      }));
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch: humanBranch(10) });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      const [decision] = await pi.emit("cache_warming_decision", {
        type: "cache_warming_decision",
        warmCost: 0.0041,
        missCost: 0.0219,
        continuationProbability: 0.15,
        action: "warm",
      }, ctx.context);
      expect(decision).toEqual({ action: "warm" });

      const records = await readLog();
      expect(records[0]?.postCompaction?.humanRecent).toBe(true);
      expect(records[0]?.postCompaction?.refreshCount).toBe(0);
      expect(records[0]?.reason).toContain("post-compaction warm");
      delete process.env.CACHE_WARM_MODE;
    });

    it("refuses when the human was active longer than the window", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      stubFetch(() => ({
        ok: true,
        body: {
          events: [
            { ts: ago(70), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.45, status: 200 },
          ],
        },
      }));
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch: humanBranch(120) });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      const [decision] = await pi.emit("cache_warming_decision", {
        type: "cache_warming_decision",
        warmCost: 0.0041,
        missCost: 0.0219,
        continuationProbability: 0.15,
        action: "warm",
      }, ctx.context);
      expect(decision).toEqual({ action: "stop" });

      const records = await readLog();
      expect(records[0]?.postCompaction?.humanRecent).toBe(false);
      delete process.env.CACHE_WARM_MODE;
    });

    it("refuses once the bounded refresh ceiling is reached", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      stubFetch(() => ({
        ok: true,
        body: {
          events: [
            { ts: ago(8), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.45, status: 200 },
          ],
        },
      }));
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch: humanBranch(10) });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      const event = {
        type: "cache_warming_decision" as const,
        warmCost: 0.0041,
        missCost: 0.0219,
        continuationProbability: 0.15,
        action: "warm" as const,
      };
      const [first] = await pi.emit("cache_warming_decision", event, ctx.context);
      const [second] = await pi.emit("cache_warming_decision", event, ctx.context);
      const [third] = await pi.emit("cache_warming_decision", event, ctx.context);
      expect(first).toEqual({ action: "warm" });
      expect(second).toEqual({ action: "warm" });
      expect(third).toEqual({ action: "stop" });

      const records = await readLog();
      expect(records.map((record) => record.postCompaction?.refreshCount)).toEqual([0, 1, 2]);
      expect(records[2]?.reason).toContain("cap reached");
      delete process.env.CACHE_WARM_MODE;
    });

    it("relaxes the idle bar for a session that just compacted and went quiet", async () => {
      // 30 minutes quiet, with the human's arrival inside the 60-minute window: the regular bar would veto on
      // the silence alone, which is precisely the case a post-compaction warm exists for.
      process.env.CACHE_WARM_MODE = "arm";
      stubFetch(() => ({
        ok: true,
        body: {
          events: [
            { ts: ago(35), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.45, status: 200 },
          ],
        },
      }));
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch: humanBranch(30) });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      const [decision] = await pi.emit("cache_warming_decision", {
        type: "cache_warming_decision",
        warmCost: 0.0041,
        missCost: 0.0219,
        continuationProbability: 0.15,
        action: "warm",
      }, ctx.context);
      expect(decision).toEqual({ action: "warm" });
      expect((await readLog())[0]?.postCompaction?.humanRecent).toBe(true);
      delete process.env.CACHE_WARM_MODE;
    });

    it("does not relax the compacting veto", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      stubFetch(() => ({
        ok: true,
        body: {
          events: [
            { ts: ago(8), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.45, status: 200 },
          ],
        },
      }));
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch: humanBranch(10) });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      // A new summarisation starts: the warm must not land on a box already writing one.
      await pi.emit("session_before_compact", { type: "session_before_compact" }, ctx.context);
      const [decision] = await pi.emit("cache_warming_decision", {
        type: "cache_warming_decision",
        warmCost: 0.0041,
        missCost: 0.0219,
        continuationProbability: 0.15,
        action: "warm",
      }, ctx.context);
      expect(decision).toEqual({ action: "stop" });
      delete process.env.CACHE_WARM_MODE;
    });
  });


  describe("the post-compaction warm's own sender", () => {
    // Pi's refresh timer cannot cover the case the post-compaction warm exists for: it arms from the request that
    // opened an agent run, and an idle compaction has none after it, so the first post-compaction call is the first
    // call and it pays 0-7% cached. The extension therefore sends the refresh itself, immediately after the
    // compaction, with the transcript rebuilt by Pi's own projection helpers so the prefix is the one the person's
    // next turn will extend. These tests pin the mechanism, the gate and the two ways it must not spend.

    const projection = [
      { role: "system", content: "", sections: { preamble: "you are pi" }, toolsAdded: [{ name: "read" }], timestamp: 0 },
      { role: "user", content: [{ type: "text", text: "## Goal\nsummarised" }], timestamp: 1 },
    ];

    /** Wait for the settle timer to fire and the row it writes to land. The sender is fire-and-forget by design. */
    async function rowAfterSend(count = 1): Promise<any[]> {
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          const rows = await readLog();
          if (rows.length >= count) return rows;
        } catch {
          // no log yet
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`expected ${count} log row(s) and got none`);
    }

    it("sends its own one-token refresh against the projection, right after the compaction", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS = "1";
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({
        cwd,
        sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0",
        model: rooterModel,
        branch: humanBranch(10),
        projectionMessages: projection,
      });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      const [record] = await rowAfterSend();

      // The request: a refresh, not a turn. One output token, short retention, no provider-side continuation state,
      // and the label rooter asked for - a warm that does not say it is a warm is indistinguishable on the wire.
      expect(ctx.streams).toHaveLength(1);
      const sent = ctx.streams[0];
      expect(sent.options.maxTokens).toBe(1);
      expect(sent.options.cacheRetention).toBe("short");
      expect(sent.options.disableContinuation).toBe(true);
      expect(sent.options.headers["X-Turn-Catalyst"]).toBe("warm");
      // The prefix: built from the compaction-aware projection, not from the raw branch, so it is the transcript the
      // next real request will extend.
      expect(sent.context.messages[1]).toMatchObject({ role: "user" });

      expect(record.kind).toBe("post-compaction-warm");
      expect(record.mode).toBe("arm");
      expect(record.action).toBe("warm");
      expect(record.gateVerdict).toBe("warm");
      expect(record.sent).toBe(true);
      expect(record.humanRecent).toBe(true);
      expect(record.catalyst).toBe("terminal");
      expect(record.usage).toMatchObject({ input: 29000, output: 1 });
      expect(record.refreshCount).toBe(1);
      expect(record.reason).toContain("warm sent");

      delete process.env.CACHE_WARM_MODE;
      delete process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS;
    });

    it("spends nothing in observe mode but records the verdict it would have acted on", async () => {
      process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS = "1";
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model: rooterModel, branch: humanBranch(10), projectionMessages: projection });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      const [record] = await rowAfterSend();

      // Nothing left the pod. This is the whole reason observe is the shipped default: the verdict is free.
      expect(ctx.streams).toHaveLength(0);
      expect(record.mode).toBe("observe");
      expect(record.gateVerdict).toBe("warm");
      expect(record.action).toBe("warm");
      expect(record.sent).toBe(false);
      expect(record.reason).toContain("observe mode sends nothing");
      delete process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS;
    });

    it("refuses a session whose newest human interaction is older than the window", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS = "1";
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      // Two hours: a compaction happened and then nobody came back, so there is no next turn to make warm. This is
      // the peer-driven and scheduled session, which is exactly the spend this gate exists to refuse.
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model: rooterModel, branch: humanBranch(120), projectionMessages: projection });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      const [record] = await rowAfterSend();

      expect(ctx.streams).toHaveLength(0);
      expect(record.action).toBe("stop");
      expect(record.sent).toBe(false);
      expect(record.humanRecent).toBe(false);
      expect(record.reason).toContain("no literal human interaction in the last 60 min");
      delete process.env.CACHE_WARM_MODE;
      delete process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS;
    });

    it("cancels the queued warm when a real turn starts first", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS = "60";
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model: rooterModel, branch: humanBranch(2), projectionMessages: projection });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      // The person typed: the request that is starting re-sends the compacted prefix itself, so a queued warm would
      // be a second full prefill of the same tokens on the same box, in front of the person waiting for it.
      await pi.emit("agent_start", { type: "agent_start" }, ctx.context);
      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(ctx.streams).toHaveLength(0);
      await expect(readLog()).rejects.toThrow();
      delete process.env.CACHE_WARM_MODE;
      delete process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS;
    });

    it("refuses a model that declares no prompt-cache lifetime", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS = "1";
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({
        cwd,
        sessionId: "01a1a9b1-795c",
        // No `promptCache`: Pi's own rule says there is no entry for a warm to refresh, so there is nothing to send.
        model: { provider: "rooter", id: "auto", baseUrl: "https://rooter.dev.initialed85.cc/v1" },
        branch: humanBranch(5),
        projectionMessages: projection,
      });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      const [record] = await rowAfterSend();

      expect(ctx.streams).toHaveLength(0);
      expect(record.action).toBe("warm");
      expect(record.sent).toBe(false);
      expect(record.reason).toContain("declares no prompt-cache lifetime");
      delete process.env.CACHE_WARM_MODE;
      delete process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS;
    });

    it("refuses while the session is mid-run, because that request re-sends the prefix itself", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS = "1";
      process.env.CACHE_WARM_POST_COMPACTION_IDLE_WAIT_MS = "1";
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      // A `pi:threshold` compaction: Pi compacts inside `prepareNextTurn`, mid-run, and then re-issues the request it
      // compacted for. That request writes the cache itself, so warming beside it is a second prefill of the same
      // tokens on the same box, in front of the person waiting on the first one.
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model: rooterModel, branch: humanBranch(3), projectionMessages: projection, idle: false });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      const [record] = await rowAfterSend();

      expect(ctx.streams).toHaveLength(0);
      expect(record.sent).toBe(false);
      expect(record.reason).toContain("the session is mid-run");
      delete process.env.CACHE_WARM_MODE;
      delete process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS;
      delete process.env.CACHE_WARM_POST_COMPACTION_IDLE_WAIT_MS;
    });

    it("drops the queued warm when the compaction is reported failed", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS = "60";
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model: rooterModel, branch: humanBranch(2), projectionMessages: projection });

      await pi.emit("session_compact", { type: "session_compact" }, ctx.context);
      await pi.emit("session_compact_failed", { type: "session_compact_failed" }, ctx.context);
      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(ctx.streams).toHaveLength(0);
      delete process.env.CACHE_WARM_MODE;
      delete process.env.CACHE_WARM_POST_COMPACTION_DELAY_MS;
    });
  });

  describe("the catalyst label stamped on the way out", () => {
    // Rooter cannot tell a human turn from a scheduled job or a cache refresh by looking at the request, and it
    // asked callers to say (`docs/usage-attribution.md`, rooter `d0cd9ce`). This extension is the only one that can
    // answer both halves of the question, so it writes `X-Turn-Catalyst` and nobody else does.
    const openedBy = (text: string): unknown[] => [
      { type: "message", message: { role: "user", content: [{ type: "text", text }] }, timestamp: ago(1) },
    ];

    async function stampFor(branch: unknown[], model: unknown = rooterModel): Promise<string | null> {
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c", model, branch });
      const headers: Record<string, string | null> = { authorization: "Bearer kept-by-pi" };
      await pi.emit("before_provider_headers", { type: "before_provider_headers", headers }, ctx.context);
      // An extension that clobbers a provider's own headers is the failure mode worth asserting against.
      expect(headers.authorization).toBe("Bearer kept-by-pi");
      return headers["X-Turn-Catalyst"] ?? null;
    }

    it("names a terminal turn, a chat turn and a peer turn, and says nothing about one it cannot attribute", async () => {
      expect(await stampFor(openedBy("ship it"))).toBe("terminal");
      expect(await stampFor(openedBy("[pi-chat:ab12cd] hello"))).toBe("chat");
      expect(await stampFor([{ type: "custom_message", customType: "pi-team-room-wake", timestamp: ago(1), content: "ask" }])).toBe("peer");
      expect(await stampFor(openedBy("(auto-resume) This session stopped and was resumed."))).toBeNull();
      expect(await stampFor([])).toBeNull();
    });

    it("leaves a request that is not bound for rooter exactly as it found it", async () => {
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({
        cwd,
        sessionId: "01a1a9b1-795c",
        model: { provider: "openai", id: "gpt-5.6-luna", maxTokens: 32000 },
        branch: openedBy("ship it"),
      });
      const headers: Record<string, string | null> = { "X-Turn-Catalyst": "pre-set" };
      await pi.emit("before_provider_headers", { type: "before_provider_headers", headers }, ctx.context);
      expect(headers).toEqual({ "X-Turn-Catalyst": "pre-set" });
    });

    it("labels the request a warm approval produced as a warm, and the request after it as the turn again", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      stubFetch(() => ({
        ok: true,
        body: {
          events: [
            { ts: ago(10), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.52, status: 200 },
            { ts: ago(5), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 44000, prompt_tokens_computed: 24000, cache_hit_rate: 0.45, status: 200 },
          ],
        },
      }));
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch: humanBranch(50, 30, 10) });
      const [decision] = await pi.emit("cache_warming_decision", {
        type: "cache_warming_decision",
        warmCost: 0.0041,
        missCost: 0.0219,
        continuationProbability: 0.15,
        action: "stop",
      }, ctx.context);
      expect(decision).toEqual({ action: "warm" });

      // Pi dispatches the warm it was just approved for before anything else asks, so the first request out after
      // an approval is the warm and the second one is a turn.
      const warm: Record<string, string | null> = {};
      await pi.emit("before_provider_headers", { type: "before_provider_headers", headers: warm }, ctx.context);
      expect(warm["X-Turn-Catalyst"]).toBe("warm");

      const turn: Record<string, string | null> = {};
      await pi.emit("before_provider_headers", { type: "before_provider_headers", headers: turn }, ctx.context);
      expect(turn["X-Turn-Catalyst"]).toBe("terminal");
      delete process.env.CACHE_WARM_MODE;
    });

    it("drops the warm label when a real turn starts, so an approval that never dispatched cannot follow it", async () => {
      process.env.CACHE_WARM_MODE = "arm";
      stubFetch(() => ({
        ok: true,
        body: {
          events: [
            { ts: ago(10), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 42000, prompt_tokens_computed: 20000, cache_hit_rate: 0.52, status: 200 },
            { ts: ago(5), kind: "gen", key: "h:01a1a9b1-7", backend: "sushi", prompt_tokens: 44000, prompt_tokens_computed: 24000, cache_hit_rate: 0.45, status: 200 },
          ],
        },
      }));
      const mod = await load();
      const pi = createFakePi();
      mod.default(pi as any);
      const ctx = createContext({ cwd, sessionId: "01a1a9b1-795c-7190-862e-cde05ddd7bc0", model: rooterModel, branch: humanBranch(50, 30, 10) });
      const [decision] = await pi.emit("cache_warming_decision", {
        type: "cache_warming_decision",
        warmCost: 0.0041,
        missCost: 0.0219,
        continuationProbability: 0.15,
        action: "stop",
      }, ctx.context);
      expect(decision).toEqual({ action: "warm" });

      // Pi can approve a warm and then not send it (its own deadline), and the next thing to send is a person.
      await pi.emit("agent_start", { type: "agent_start" }, ctx.context);
      const headers: Record<string, string | null> = {};
      await pi.emit("before_provider_headers", { type: "before_provider_headers", headers }, ctx.context);
      expect(headers["X-Turn-Catalyst"]).toBe("terminal");
      delete process.env.CACHE_WARM_MODE;
    });
  });
});

describe("who opened a turn, measured against the eight hours nobody was here", () => {
  /**
   * 2026-11-29, 15:00-23:58Z: Ed touched no agent. This session still ran 15 turns - 10 `pi-team-room-wake` relays,
   * 11 `pi-team-room-pulse` messages, 2 `schedule-run` injections - and wrote 10 compaction entries into its own
   * history. Every one of those shapes used to classify as `terminal`, which is the answer "a person arrived".
   * These are the texts taken from this session's log, not stand-ins.
   */
  const RELAY_BRIDGE = "⚠️ INCOMING MESSAGE FROM AGENT rooter\n\nFrom: rooter [01a1b9ad-6]\n\nmerge the warm-policy branch when you have a moment";
  const RELAY_QUEUED = "⚠️ queued behind 13 earlier message(s)\n\n⚠️ INCOMING MESSAGE FROM AGENT rooter\n\nFrom: rooter [01a1b9ad-6] (owns: routing, model attribution)\n\nwhat are you doing at the moment?";
  const PI_QUEUE_NUDGE = "(queued message: follow-up waiting)";

  it("calls a peer relay a peer, in both shapes the bridge and the fleet use", () => {
    expect(classifyCatalystText(RELAY_BRIDGE)).toEqual({ catalyst: "peer", basis: "relay header INCOMING MESSAGE FROM AGENT" });
    expect(classifyCatalystText(RELAY_QUEUED).catalyst).toBe("peer");
    expect(classifyCatalystText("From: rooter [01a1b9ad-6] (owns: routing)\n\nreply to my checkpoint").catalyst).toBe("peer");
    expect(isHumanCatalyst(classifyCatalystText(RELAY_BRIDGE).catalyst)).toBe(false);
  });

  it("calls Pi's own queued-message nudge what it is, not a person", () => {
    expect(classifyCatalystText(PI_QUEUE_NUDGE).catalyst).toBe("unknown");
    expect(classifyCatalystText(PI_QUEUE_NUDGE).basis).toBe("Pi's queued-message nudge");
  });

  it("stops stamping a relay-driven turn as a person where Rooter records the catalyst", () => {
    // What this defect cost in attribution: every one of those 15 turns went up to Rooter stamped `terminal`,
    // the stamp for a person at a keyboard, which is why the sleep window read as human activity.
    const branch = [{ type: "message", timestamp: NOW - 1000, message: { role: "user", content: [{ type: "text", text: RELAY_QUEUED }] } }];
    expect(latestRequestCatalyst(branch)).toMatchObject({ catalyst: "peer", basis: "relay header INCOMING MESSAGE FROM AGENT" });
  });

  it("still calls an unmarked user turn a person at a terminal", () => {
    expect(classifyCatalystText("fix the retention crossover report").catalyst).toBe("terminal");
  });

  it("finds no human activity on a branch only peers and schedules opened", () => {
    const now = Date.now();
    const branch = [
      { type: "message", id: "r1", timestamp: now - 9 * 60_000, message: { role: "user", content: [{ type: "text", text: RELAY_QUEUED }] } },
      { type: "message", id: "a1", timestamp: now - 8 * 60_000, message: { role: "assistant", content: "worked on it" } },
      { type: "custom_message", customType: "pi-team-room-pulse", timestamp: now - 7 * 60_000 },
      { type: "custom_message", customType: "schedule-run", timestamp: now - 5 * 60_000 },
      { type: "custom_message", customType: "auto-resume-prompt", timestamp: now - 4 * 60_000 },
    ];
    expect(latestHumanActivity(branch)).toBeUndefined();
    // And the newest entry on the same branch is still readable as what it was: a scheduled injection.
    expect(latestRequestCatalyst(branch).catalyst).toBe("unknown");
  });

  it("finds the person behind peer traffic that arrived later", () => {
    const now = Date.now();
    const branch = [
      { type: "message", id: "h1", timestamp: now - 31 * 60_000, message: { role: "user", content: [{ type: "text", text: "carry on with the retention report" }] } },
      { type: "message", id: "r1", timestamp: now - 4 * 60_000, message: { role: "user", content: [{ type: "text", text: RELAY_BRIDGE }] } },
    ];
    const human = latestHumanActivity(branch);
    expect(human?.atMs).toBe(now - 31 * 60_000);
    expect(human?.catalyst).toBe("terminal");
    // The refusal a gate would log names the newest thing on the branch, not the human it is measuring.
    expect(human?.newest.catalyst).toBe("peer");
  });

  it("abstains rather than refusing when the entries carry no clock", () => {
    const human = latestHumanActivity([{ type: "message", id: "h1", message: { role: "user", content: [{ type: "text", text: "carry on" }] } }]);
    expect(human?.atMs).toBeUndefined();
    expect(human?.catalyst).toBe("terminal");
  });

  it("counts a relay as a turn, but never as a human arrival", () => {
    const now = Date.parse("2026-11-27T10:00:00.000Z");
    const branch = [
      { type: "message", id: "h1", timestamp: "2026-11-27T09:10:00.000Z", message: { role: "user", content: [{ type: "text", text: "one real task" }] } },
      { type: "message", id: "r1", timestamp: "2026-11-27T09:30:00.000Z", message: { role: "user", content: [{ type: "text", text: RELAY_BRIDGE }] } },
      { type: "message", id: "r2", timestamp: "2026-11-27T09:50:00.000Z", message: { role: "user", content: [{ type: "text", text: PI_QUEUE_NUDGE }] } },
    ];
    const rhythm = sessionRhythm(branch, now, 60 * 60_000);
    expect(rhythm.arrivals).toBe(3);
    expect(rhythm.humanArrivals).toBe(1);
    expect(rhythm.machineArrivals).toBe(2);
    expect(rhythm.humanArrivalsPerHour).toBe(1);
    // The cadence precondition and the idle gap are both read off the human arrival, so a busy peer session cannot
    // warm a prefix nobody is coming back to read.
    expect(rhythm.lastArrivalMs).toBe(Date.parse("2026-11-27T09:10:00.000Z"));
  });
});
