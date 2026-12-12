/**
 * The prompt clock's contract is small, so these tests aim at the ways a per-request decoration can
 * go wrong rather than at the formatting:
 *
 *   - it must attach only to the human's last message, never invent a turn of its own
 *   - it must not disturb an earlier message, because those are the cached prefix
 *   - it must not stack on a retried request
 *   - it must leave shapes it does not understand alone rather than guessing
 *   - and it must include the weekday and the local offset, which are the parts that make
 *     "next Friday" or "tonight" answerable at all
 */
import { describe, expect, it } from "vitest";

import { hasStamp, stampFor, stampMessages } from "../extensions/prompt-clock.ts";

const FIXED = new Date(2026, 11, 12, 11, 52, 0); // local time, 12 Dec 2026 11:52

describe("prompt clock format", () => {
	it("is one bracketed run with weekday, date, time and offset", () => {
		expect(stampFor(FIXED)).toMatch(/^\[now: [A-Z][a-z]{2} \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}\]$/);
	});

	it("names the weekday, because 'next Friday' is otherwise unanswerable", () => {
		expect(stampFor(FIXED)).toContain("Sat"); // 12 Dec 2026 is a Saturday
	});

	it("carries the local offset rather than assuming UTC", () => {
		const off = -FIXED.getTimezoneOffset();
		const sign = off >= 0 ? "+" : "-";
		const abs = Math.abs(off);
		const expected = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}${String(abs % 60).padStart(2, "0")}`;
		expect(stampFor(FIXED)).toContain(expected);
	});

	it("recognises its own stamp and nothing else", () => {
		expect(hasStamp("hello\n\n[now: Sat 2026-12-12 11:52:07 +0800]")).toBe(true);
		expect(hasStamp("hello\n\n[now: Sat 2026-12-12 11:52 +0800]")).toBe(false); // no seconds: an older or foreign stamp
		expect(hasStamp("hello")).toBe(false);
		expect(hasStamp("[now: whenever]")).toBe(false);
	});
});

describe("prompt clock placement", () => {
	it("suffixes the last user message and leaves earlier messages identical", () => {
		const first = { role: "user", content: "first question" };
		const second = { role: "assistant", content: "an answer" };
		const third = { role: "user", content: "latest question" };
		const out = stampMessages([first, second, third], FIXED);

		expect(out[0]).toBe(first); // untouched by identity, not merely by value
		expect(out[1]).toBe(second);
		expect(out[2].content).toBe(`latest question\n\n${stampFor(FIXED)}`);
	});

	it("does not invent an extra message when there is no user turn", () => {
		const messages = [{ role: "assistant", content: "a reply" }];
		expect(stampMessages(messages, FIXED)).toBe(messages);
	});

	it("does not stack a second stamp on a retried request", () => {
		const once = stampMessages([{ role: "user", content: "hello" }], FIXED);
		const twice = stampMessages(once, FIXED);
		expect(twice).toBe(once);
		expect(String(once[0].content).match(/\[now:/g)).toHaveLength(1);
	});

	it("suffixes the last text block, and will not push text past a trailing non-text block", () => {
		const blocks = [
			{ role: "user", content: [{ type: "text", text: "look at this" }, { type: "image", data: "x" }] },
		];
		// Trailing image: reordering would change what the human sent, so leave it alone.
		expect(stampMessages(blocks as never[], FIXED)).toBe(blocks);

		const textLast: Array<{ role: string; content: unknown }> = [
			{ role: "user", content: [{ type: "text", text: "look at this" }] },
		];
		const out = stampMessages(textLast, FIXED);
		const content = out[0].content as Array<{ type: string; text: string }>;
		expect(content[0].text).toBe(`look at this\n\n${stampFor(FIXED)}`);
	});

	it("ignores a content shape it does not recognise", () => {
		const odd = [{ role: "user", content: { something: "unexpected" } }];
		expect(stampMessages(odd as never[], FIXED)).toBe(odd);
	});
});
