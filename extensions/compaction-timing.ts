/**
 * Compaction timing
 *
 * Prints how long a compaction took, on the notice that lands next to the compaction output.
 * Nothing else here changes how a compaction happens.
 *
 * Why this exists: a compaction is the longest single thing Pi does to a session, and the two
 * clocks the fleet already had do not answer "how long did it take". `compaction-summary-guard`
 * records `handlerMs`, but that only runs when the compaction experiments are on and only measures
 * its own summariser attempts; pi-vcc owns compaction on this pod (`overrideDefaultCompaction`),
 * so in the normal case nobody was timing anything. The 2026-12-10 note in that extension - 40 s
 * on the box inside a 120 s compaction, 79 s with nothing on the wire - could only be assembled
 * by hand, one session file at a time.
 *
 * How the clock works, and why both ends are needed:
 *   - `session_before_compact` fires before the summarisation starts. We only stamp the time; the
 *     hook deliberately returns nothing so whichever extension actually produces the summary
 *     (pi-vcc here) keeps doing it, and so the ordering between us does not matter.
 *   - `session_compact` fires after it succeeds, carrying the saved `compactionEntry`.
 *   - `session_compact_failed` (manual, threshold and overflow alike) clears the stamp so a later
 *     success is not measured from a stale start.
 *
 * The compaction entry's own `timestamp` is written when the entry is appended, i.e. after the
 * summary exists, so measuring from it reports ~0 s. It is used only as a last resort, and the
 * notice says so on the line rather than quietly reporting a number that means nothing.
 *
 * Not a generation rate: `compact()` is one opaque library call, so there is no first-token
 * moment to split prefill from decode. Total wall time is the honest number here.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type CompactEntry = { timestamp?: string; tokensBefore?: number; summary?: string };

export default function (pi: ExtensionAPI) {
	/** When the current compaction started, in ms. One at a time per session: Pi serialises them. */
	let startedAt: number | undefined;

	pi.on("session_before_compact", async () => {
		startedAt = Date.now();
		// No compaction returned on purpose: this hook is here to read the clock, not to summarise.
		return undefined;
	});

	pi.on("session_compact", async (event: { compactionEntry?: CompactEntry }, ctx) => {
		const entry = event?.compactionEntry ?? {};
		const fromBefore = startedAt;
		startedAt = undefined;

		let ms: number;
		let basis: string;
		if (fromBefore !== undefined) {
			ms = Date.now() - fromBefore;
			basis = "";
		} else {
			const stamped = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
			if (!Number.isFinite(stamped)) return; // nothing to report and no way to invent it
			ms = Date.now() - stamped;
			basis = " (no before-hook stamp: measured from the entry, so this is a floor)";
		}

		const parts = [`Compaction: ${(ms / 1000).toFixed(1)} s`];
		if (typeof entry.tokensBefore === "number" && entry.tokensBefore > 0) {
			parts.push(`${entry.tokensBefore.toLocaleString()} tokens before`);
		}
		if (typeof entry.summary === "string" && entry.summary.length > 0) {
			parts.push(`summary ${entry.summary.length.toLocaleString()} chars`);
		}
		try {
			ctx.ui.notify(`${parts.join(" | ")}${basis}`, "info");
		} catch {
			// No UI in this context (headless/RPC): the timing is not worth failing a compaction for.
		}
	});

	pi.on("session_compact_failed", async () => {
		startedAt = undefined;
	});
}
