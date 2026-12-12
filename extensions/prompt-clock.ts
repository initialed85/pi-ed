/**
 * Prompt clock
 *
 * Appends the current local time to the last user message of every request, so a model that needs
 * "today", "an hour ago" or "how long since" has something to reason from instead of guessing or
 * refusing. Terse on purpose - a few tokens on each request, not a paragraph.
 *
 * Why here and not in the system prompt: the system prompt is a cached prefix, so a value that
 * changes every turn would invalidate the whole conversation and re-prefill it, every single turn.
 * `AGENTS.md` records that failure with numbers (`plan.ts`, 2026-12-10: a rendered plan block costing
 * 0 cached tokens on every todo change). Appending to the **end** of the conversation is
 * prefix-safe: everything in front of it - system prompt, every earlier message - still matches.
 *
 * Why the `context` hook rather than `before_agent_start`: this is a per-request decoration, not
 * durable state. `context` runs before each model call with a copy that is safe to modify, so a
 * retry, a second request in the same turn, or a compaction all get a fresh stamp and nothing is
 * written into the transcript. Nothing survives the request except the tokens spent.
 *
 * Why appended to a user message rather than a new message of its own: a bare extra turn invites the
 * model to answer it. Riding along inside the human's own last message reads as context for that
 * message, which is what it is.
 *
 * Format is one bracketed run: `[now: Sat 2026-12-12 11:52:07 +0800]`. Weekday is included because
 * "next Friday" and "the weekend" are otherwise unanswerable, and the offset because the box is not
 * in UTC and "tonight" means local tonight. Seconds are included because elapsed-time work ("how long
 * has this been running", timing a benchmark, correlating against a log line) cannot be done to the
 * minute. It still changes on every request, which is free here — this rides at the end of the
 * conversation, past everything that is cached.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Content blocks we may suffix. Kept local so a runtime without these shapes still typechecks. */
type TextBlock = { type: "text"; text: string };
type MessageLike = { role?: string; content?: unknown };

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** `Fri 2026-12-12 11:52 +0800`, in the box's own timezone. */
export function stampFor(now: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	// getTimezoneOffset is minutes *behind* UTC, so +08:00 is -480. Negate for the usual sign.
	const off = -now.getTimezoneOffset();
	const sign = off >= 0 ? "+" : "-";
	const abs = Math.abs(off);
	const offset = `${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
	const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
	return `[now: ${DAYS[now.getDay()]} ${date} ${time} ${offset}]`;
}

/** True when the text already carries a stamp, so a retried request does not stack them. */
export function hasStamp(text: string): boolean {
	return /\[now: [A-Z][a-z]{2} \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}\]\s*$/.test(text);
}

/** Append the stamp to the last user message, leaving any earlier message untouched. */
export function stampMessages<T extends MessageLike>(messages: T[], now: Date): T[] {
	const out = messages.slice();
	for (let i = out.length - 1; i >= 0; i--) {
		const message = out[i];
		if (message?.role !== "user") continue;
		const content = message.content;
		if (typeof content === "string") {
			if (hasStamp(content)) return messages;
			out[i] = { ...message, content: `${content}\n\n${stampFor(now)}` };
			return out;
		}
		if (Array.isArray(content)) {
			// Suffix the last text block, and only if it is the last block overall: inserting text
			// between an image and the model would reorder what the human actually sent.
			const last = content[content.length - 1] as TextBlock | undefined;
			if (!last || last.type !== "text" || typeof last.text !== "string") return messages;
			if (hasStamp(last.text)) return messages;
			const blocks = content.slice();
			blocks[blocks.length - 1] = { ...last, text: `${last.text}\n\n${stampFor(now)}` };
			out[i] = { ...message, content: blocks };
			return out;
		}
		return messages; // an unfamiliar shape is left alone rather than guessed at
	}
	return messages; // no user message in this request: nothing to attach to
}

export default function (pi: ExtensionAPI) {
	// The cast is on the *registration*, not the logic: this extension only appends text to the last
	// message, but the hook's message type is the agent's own nominal shape, so a structurally identical
	// local type does not satisfy the overload and TypeScript reports the wrong overload (`"input"`).
	// The behaviour is covered by tests against the exported helpers below, which do not depend on it.
	const onContext = async (event: { messages?: MessageLike[] }) => {
		const messages = Array.isArray(event?.messages) ? event.messages : [];
		const next = stampMessages(messages, new Date());
		// Returning nothing when nothing changed keeps this extension out of the way: an unchanged list is
		// explicitly the cheap path Pi takes.
		return next === messages ? undefined : { messages: next };
	};
	pi.on("context", onContext as never);
}
