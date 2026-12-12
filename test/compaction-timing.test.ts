/**
 * The one thing worth pinning here is the clock's honesty.
 *
 * The extension exists because two earlier clocks could not answer "how long did that compaction
 * take", and the failure mode of a wrong duration is silent: a number appears, and nobody can tell
 * it was measured from the wrong end. So these tests assert the three cases that differ in meaning:
 *
 *   - a before-hook stamp exists          -> a real wall time
 *   - only the compaction entry exists    -> reported as a floor, and labelled on the line
 *   - neither exists                      -> nothing printed, rather than an invented 0.0 s
 *
 * plus that a failed compaction clears the stamp, so the next success is not measured from a start
 * that belonged to something else.
 */
import { describe, expect, it } from "vitest";

import { createContext, createFakePi } from "./harness.ts";
import registerCompactionTiming from "../extensions/compaction-timing.ts";

async function setUp() {
	const pi = createFakePi();
	const ctx = createContext();
	await registerCompactionTiming(pi as never);
	return { pi, ctx };
}

async function fire(pi: ReturnType<typeof createFakePi>, event: string, payload: unknown, ctx: unknown) {
	const handlers = pi.handlersFor(event);
	expect(handlers.length, `${event} handler registered`).toBeGreaterThan(0);
	for (const handler of handlers) await handler(payload, ctx);
}

const notes = (ctx: ReturnType<typeof createContext>): string[] =>
	ctx.ui.notifications.map((n) => String((n as { message?: unknown }).message ?? ""));

describe("compaction timing", () => {
	it("reports wall time from the before-hook stamp", async () => {
		const { pi, ctx } = await setUp();
		await fire(pi, "session_before_compact", {}, ctx);
		await fire(
			pi,
			"session_compact",
			{ compactionEntry: { timestamp: new Date().toISOString(), tokensBefore: 115720, summary: "x".repeat(1200) } },
			ctx,
		);
		const line = notes(ctx).find((m) => m.startsWith("Compaction:"));
		expect(line, "a compaction line is printed").toBeTruthy();
		expect(line).toMatch(/^Compaction: \d+\.\d s \| 115,720 tokens before \| summary 1,200 chars$/);
	});

	it("says so when it had to measure from the entry, because that is a floor", async () => {
		const { pi, ctx } = await setUp();
		// No before-hook: only the saved entry is available.
		await fire(
			pi,
			"session_compact",
			{ compactionEntry: { timestamp: new Date(Date.now() - 4000).toISOString(), tokensBefore: 50000 } },
			ctx,
		);
		const line = notes(ctx).find((m) => m.startsWith("Compaction:"));
		expect(line, "a line is still printed").toBeTruthy();
		expect(line).toContain("no before-hook stamp");
	});

	it("prints nothing when there is no start to measure from", async () => {
		const { pi, ctx } = await setUp();
		await fire(pi, "session_compact", { compactionEntry: { tokensBefore: 50000 } }, ctx);
		expect(notes(ctx).filter((m) => m.startsWith("Compaction:"))).toEqual([]);
	});

	it("clears the stamp on a failed compaction so the next success is not measured from it", async () => {
		const { pi, ctx } = await setUp();
		await fire(pi, "session_before_compact", {}, ctx);
		await fire(pi, "session_compact_failed", { reason: "manual", aborted: true }, ctx);
		await fire(pi, "session_compact", { compactionEntry: { tokensBefore: 1000 } }, ctx);
		// The stale stamp is gone, and the entry carries no timestamp: nothing to report.
		expect(notes(ctx).filter((m) => m.startsWith("Compaction:"))).toEqual([]);
	});
});
