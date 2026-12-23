/**
 * Compaction summary guard
 *
 * Fixes repeated "Auto-compaction failed: Summarization failed: generation hit the
 * token cap and the summary is incomplete".
 *
 * Cause (seen on local reasoning models, e.g. sushi/Qwen3.8-Flash-Next):
 * - Pi caps the summarization response at `min(0.8 * compaction.reserveTokens,
 *   model.maxTokens)`, i.e. 13107 tokens with the default reserveTokens.
 * - Pi summarizes at the *session* thinking level, and `high` maps to `xhigh` on
 *   these models, which is an unbounded reasoning budget. Reasoning consumed
 *   1k-9k of those 13107 tokens.
 * - Each compaction merges the previous summary forward, so summaries grew
 *   (~10k -> ~13k output tokens) until every attempt hit the cap. Auto-compaction
 *   then failed on every turn and context stayed pinned at the ceiling.
 *
 * This handler keeps Pi's own compaction implementation (`compact()` — same
 * structured format, previous-summary merge, split-turn handling, file lists,
 * cut point) and only changes the summarization request:
 * 1. a bounded response cap passed explicitly on the summary request (`maxTokens` on the
 *    stream function; Pi's `compact()` leaves it unset and near the context ceiling a provider
 *    can size the completion to the remaining window, so prompt+completion exceeds the limit);
 * 2. reasoning disabled for the summary call (faster, and the budget goes to the
 *    summary instead of thinking — worth ~1-2 min per compaction on local models);
 * 3. a length budget in the prompt plus validation of actual output tokens/text;
 * 4. up to two compressed retries for token-cap failures or oversized summaries;
 * 5. and, when it still cannot get under budget, the over-budget summary it did manage to write
 *    (trimmed if it is silly) rather than Pi's default compaction, because default compaction is
 *    the thing that was failing. See SOFT_OVERLIMIT_RATIO and TRIM_OVERLIMIT_RATIO.
 *
 * Retracted claims are carried rather than summarised. The budget instruction says "keep only the newest value of
 * any superseded fact", and measured on pi-bot's 2026-11-30 session that is how a retracted number came back as a
 * summary assertion: a retraction is prose and a claim is a number, so a token-bounded rewrite keeps the number and
 * loses the warning attached to it (investigation and exhibit:
 * `/workspace/woolworths-online-scraper/INVESTIGATION-2026-11-30-claim-churn.md`; replay against the stored window:
 * `hack/claim-churn-replay.mjs`). The dead values are therefore found from the text of the window about to be
 * discarded, named to the model before it writes, struck out of whatever it writes, and kept in a
 * `## Retracted — do not use` section the guard re-attaches rather than one the summariser must remember.
 *
 * Separately, file lists are carried forward by hand, because Pi only merges them between its own
 * (non-extension) compactions — see the loop over branchEntries in the handler below.
 *
 * Asked without a keyboard: touching `.pi/reverse-compaction/trigger-now` requests one reverse compaction on the
 * next settled tick (see the `agent_settled` handler). A scheduled prompt cannot do it - measured on home-ops,
 * 2026-12-10, an injected "/reverse-compact now" arrived as ordinary user text and no row was written.
 *
 * Side effects: compaction summaries are shorter and generated without thinking.
 * Tune SUMMARY_TARGET_TOKENS / SUMMARY_OUTPUT_TOKENS below, or delete this file to
 * revert to Pi's default behaviour. `/compact <focus>` still works: the focus text
 * is passed through unchanged.
 */

import { compact, type CompactionResult, type ExtensionAPI, convertToLlm, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isSingleAttemptRequest, ONE_ATTEMPT_PHRASE } from "../lib/compaction.ts";
import { compactionExperimentsEnabled, standDownLine } from "../lib/compaction-experiments.ts";
import { answeredByBackgroundCompaction } from "../lib/background-compaction.ts";
import { RETRACTED_HEADING, RETRACTION_RULE, applyRetractions, citeOffenders, collectRetractions, findUncitedNumbers, type WindowMessage } from "../lib/retractions.ts";

/** Ceiling for one summarization response (Pi clamps this to model.maxTokens too). */
const SUMMARY_OUTPUT_TOKENS = 8192;
/** Maximum accepted summary size; checked against provider usage and a conservative chars/4 estimate. */
const SUMMARY_TARGET_TOKENS = 4000;
const SUMMARY_MAX_CHARS = SUMMARY_TARGET_TOKENS * 4;
/** How many extra summarisation calls a sourcing failure may buy. A size failure outranks it. */
const MAX_VALIDATION_RETRIES = 1;
const RETRY_POLICY = { enabled: true, maxRetries: 2, baseDelayMs: 2000, maxAgentDelayMs: 15000 };
/**
 * How long one reverse attempt may hold the compaction before it gives up and lets the ordinary ladder run.
 *
 * Generous on purpose: a cold 100k prefill on this fleet's boxes runs at roughly 1,500 tok/s and a summary is up to
 * 8,192 output tokens, so 240 s covers a bad case with room. It exists because a request that never comes back holds
 * Pi's compaction lock with nothing left to time it out - pi-bot sat in "Compacting context..." for minutes on
 * 2026-12-10 on a request its own box never received.
 */
const REVERSE_TIMEOUT_MS = 240_000;

const LENGTH_BUDGET = `Length budget (hard requirement): keep the whole summary under ${SUMMARY_TARGET_TOKENS} tokens (~${SUMMARY_MAX_CHARS} characters), and never let it grow just because the conversation or a previous summary is long. If a <previous-summary> is present, rewrite and compress it together with the new messages instead of appending to it: keep only the newest value of any superseded fact, drop completed work whose result no longer matters, merge duplicate bullets, and cut prose that is not needed to continue the task. Prefer short bullets holding exact paths, commands, symbols, and error strings. Do not restate the conversation.`;

const COMPRESS_HARDER = `The previous summary exceeded the enforced ${SUMMARY_TARGET_TOKENS}-token budget. Rewrite it from scratch, targeting under 2000 tokens. Keep only the current goal/task, constraints that still apply, important decisions, current state/blockers, next action, and essential paths/commands. Remove completed work from prior tasks, stale or contradictory status, repeated bullets, and narrative.`;
const COMPRESS_HARDEST = `The last summary was still over budget. Rewrite it from scratch in at most 1000 tokens. Preserve only the active task, critical constraints, current state/blocker, immediate next step, and essential file paths/commands. Drop all old completed work and repeated history.`;

/**
 * A summary this far over the budget is accepted instead of being retried. The budget exists to stop
 * a summary growing without bound across compactions, not to win an exact number, and each retry is
 * another full summarisation call on a local model. The case that kept happening in practice was
 * ~5000 against 4000, which cost two extra calls and then fell back to default compaction anyway.
 */
const SOFT_OVERLIMIT_RATIO = 1.3;
/** Past this multiple of the budget the summary is trimmed to it rather than passed through whole. */
const TRIM_OVERLIMIT_RATIO = 2;

/**
 * Whether this compaction asked for one summarisation call instead of the ladder.
 *
 * Asked two ways: the marker `lib/compaction.ts` writes as the first line of an idle compaction's
 * `customInstructions`, or a person typing the plain-English equivalent into `/compact <text>`. Both reach the same
 * preparation - `compact(options)` and a manual `/compact` both hand `customInstructions` to
 * `session_before_compact` verbatim - so this matches on the text rather than on who asked.
 *
 * The wording lives in `lib/compaction.ts` so the scheduler and this guard cannot drift apart: the idle path is the
 * one place where a summarisation call has nobody waiting for it, and that is exactly where the ladder's two extra
 * calls are worth declining. Measured on this fleet's own sessions, a compaction runs 70 s median and 226 s p90 on
 * a shared GPU, against 52-77 s for one clean summarisation call; the 48 compactions that went over budget spent
 * 158 extra summarisation calls between them. The third rung is also where the reasoning structure goes -
 * `COMPRESS_HARDEST` asks for 1000 tokens of "active task, critical constraints, current state" and drops the
 * history, which is the point at which a summary stops being a record of what was decided.
 *
 * Declining the ladder does not decline the budget: an over-limit summary from the single attempt still lands on the
 * soft-accept / trim / best-available paths below, so the worst case is a longer summary, never a failed compaction.
 *
 * What this deliberately does not touch: Pi's overflow-recovery path, where a failed summarisation costs a turn that
 * is already in flight. That one keeps the ladder.
 */
export function isOneAttemptRequest(customInstructions: string | undefined): boolean {
	return isSingleAttemptRequest(customInstructions) || ONE_ATTEMPT_PHRASE.test(customInstructions ?? "");
}

function overBudget(result: CompactionResult): { reason: string; tokens: number } | undefined {
	const outputTokens = result.usage?.output;
	const estimatedTokens = Math.ceil(result.summary.length / 4);
	const tokens = Math.max(typeof outputTokens === "number" ? outputTokens : 0, estimatedTokens);
	if (typeof outputTokens === "number" && outputTokens > SUMMARY_TARGET_TOKENS) {
		return { reason: `summary used ${outputTokens} output tokens (limit ${SUMMARY_TARGET_TOKENS})`, tokens };
	}
	if (result.summary.length > SUMMARY_MAX_CHARS) {
		return { reason: `summary is about ${estimatedTokens} tokens by length (limit ${SUMMARY_TARGET_TOKENS})`, tokens };
	}
	return undefined;
}

/**
 * Cut at a line boundary and say so. A truncated summary continues the task; a failed compaction
 * does not, and the whole point of this file is that the default path is the one that fails.
 */
/**
 * The text of the window this compaction is about to discard.
 *
 * `turnPrefixMessages` is included because a turn cut mid-way leaves its earlier turns in the prefix and out of
 * `messagesToSummarize`, and that is where a correction usually lives: by the time anything is worth compacting,
 * both the claim and its withdrawal are old news.
 */
function windowText(preparation: { turnPrefixMessages: readonly unknown[]; messagesToSummarize: readonly unknown[] }): WindowMessage[] {
	const out: WindowMessage[] = [];
	for (const message of [...preparation.turnPrefixMessages, ...preparation.messagesToSummarize]) {
		// The message's own time, as a field rather than a prefix baked into the text: a carried entry has to date
		// both ends of a claim, and for a message about to be discarded the only place either time exists is the
		// message itself. Prefixing instead would date a claim by whichever timestamp sat nearest, and would quote
		// the prefix back as part of the claim.
		const timestamp = (message as { timestamp?: string | number }).timestamp;
		const time = timestamp ? `${new Date(timestamp).toISOString().slice(11, 19)}Z` : undefined;
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") out.push({ time, text: content });
		else if (Array.isArray(content)) {
			for (const part of content) {
				if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") out.push({ time, text: (part as { text: string }).text });
			}
		}
	}
	return out;
}

function trimToBudget(result: CompactionResult): CompactionResult {
	const note = `\n\n(truncated by compaction-summary-guard to fit the ${SUMMARY_TARGET_TOKENS}-token budget)`;
	let kept = "";
	for (const line of result.summary.split("\n")) {
		if (kept.length + line.length + 1 > SUMMARY_MAX_CHARS - note.length) break;
		kept += `${kept ? "\n" : ""}${line}`;
	}
	// One line longer than the budget still beats the fallback, so this is a guard, not a policy.
	return { ...result, summary: kept ? kept + note : result.summary.slice(0, SUMMARY_MAX_CHARS) + note };
}

/** Below this many fresh tokens, a prefill rate is mostly per-request overhead rather than prefill: measured on the box,
 * a fully cached request reported 5 tokens in 704 ms (7 tok/s), which says nothing about the box and everything about
 * dividing a fixed cost by a tiny number. The line quotes the time instead of the rate. */
const MIN_TOKENS_TO_RATE_PREFILL = 256;

/** How many characters of the first kept message are quoted to the summariser, so it can find its stopping point. */
const ANCHOR_CHARS = 200;

/**
 * Prefix-preserving compaction, opt-in, off by default. The choice is remembered per project
 * (`.pi/reverse-compaction/mode`), because a module-level flag does not survive the reload that follows every pi-ed
 * reinstall - `/reverse-compact on` silently became "off" again fleet-wide. The one-shot is never remembered: a
 * request that could not be honoured is spent.
 *
 * Pi summarises by re-serialising the head as plain text under `SUMMARIZATION_SYSTEM_PROMPT` with
 * `cacheRetention: "none"` (dist/core/compaction/compaction.js:485). That request shares no prefix with any request
 * the session has already sent, so it cannot reuse a cached prefix and pays a full prefill of the head: measured on
 * this fleet's box, 71k tokens took 78 s and reported 0.2% cached, against 35 s and 98.9% for an ordinary
 * continuation.
 *
 * The same summary asked for as an *extension* of the live conversation — the transcript exactly as it was last sent,
 * plus a trailing instruction — is 99.9% cached: 45,485 of 45,513 tokens reused, 5.0 s against 70.5 s cold and 3.3 s
 * against 28.5 s on an idle box. The mechanism is only that: the summary request has to be a prefix of what the model
 * already holds. Nothing is re-serialised, nothing is reordered, and the tail the instruction points at stays in
 * context verbatim.
 *
 * What it is not: a neutral reading of the transcript. The conversation model summarises its own work, under its own
 * system prompt, which is a different summary from the one a fresh summariser writes — hence opt-in, per session, with
 * Pi's implementation still the default. `/reverse-compact now` compacts once this way, `/reverse-compact on` lets
 * every later compaction (manual or threshold) use it, `/reverse-compact off` returns to Pi's. A session that never
 * asks never captures anything and never changes behaviour.
 *
 * Why the capture lives in this file: extension modules do not reliably share module state (see `lib/compaction.ts`
 * on why the scheduler signals through `customInstructions`), and the summarisation request is this file's job.
 */

/**
 * The last transcript Pi actually sent, as it sent it.
 *
 * `context_with_system` is the last hook before the provider call, and its `messages` array is the finished request:
 * system prompt at index 0 with the tool declarations in it, then the conversation. Replaying that array with one
 * message appended is byte-identical up to the appended message, which is the whole point — a rebuilt prompt would
 * differ in some per-turn detail and lose the cache it was rebuilt to hit.
 */
let lastRequest: { messages: ReadonlyArray<unknown>; at: number; model: string; thinkingLevel?: string } | undefined;

/**
 * The fields of a provider request body that change the *rendered prompt* rather than the sampling.
 *
 * This distinction is the whole cost argument, and it is not visible from the messages: the box renders the
 * transcript through the model's chat template, and that template takes `enable_thinking` (and a few siblings) as
 * input. Measured on the box, one conversation, identical messages, only the flag different:
 *
 *   continue, enable_thinking true   -> 5,107 of 5,122 tokens reused (99.6%)
 *   continue, enable_thinking false  -> 0 of 5,122 reused, parked match stopped at token 9
 *
 * So a summary request that replays the captured messages but lets the provider's defaults pick the template flags
 * shares no prefix with the live turn and pays the full prefill it exists to avoid. Pi decides the flag from the
 * session's thinking level (`chat_template_kwargs.enable_thinking = !!reasoningEffort`), so it is captured here and
 * passed back on the summary request.
 */
const RENDER_FIELDS = ["chat_template_kwargs", "chat_template_args", "reasoning_effort", "reasoning", "thinking", "thinking_budget", "thinking_token_budget"] as const;

/** The render-affecting fields of a provider request body, plus the tool count (tools are rendered into the system
 * block, so a different set is a different prompt). */
function renderFlags(payload: unknown): Record<string, unknown> {
	const flags: Record<string, unknown> = {};
	if (!payload || typeof payload !== "object") return flags;
	const body = payload as Record<string, unknown>;
	for (const field of RENDER_FIELDS) if (body[field] !== undefined) flags[field] = body[field];
	if (Array.isArray(body.tools)) flags.tools = body.tools.length;
	return flags;
}

/** Whether the flags say the live prompt was rendered with thinking on. `undefined` when the provider's body carries
 * no such signal, which is a fact about the provider rather than a failure.
 *
 * Only the live turn's payload can be read this way: `before_provider_request` is dispatched by the agent
 * (`agent.onPayload` in dist/core/sdk.js), so a request an extension makes straight through the model registry - the
 * summary - never passes through it. Hence the assertion below compares the live turn's own flag with the level the
 * summary is sent at, rather than comparing two payloads. */
function thinkingFlag(flags: Record<string, unknown>): boolean | undefined {
	const kwargs = flags.chat_template_kwargs as { enable_thinking?: unknown } | undefined;
	if (typeof kwargs?.enable_thinking === "boolean") return kwargs.enable_thinking;
	const args = flags.chat_template_args as { enable_thinking?: unknown } | undefined;
	if (typeof args?.enable_thinking === "boolean") return args.enable_thinking;
	const thinking = flags.thinking as { type?: unknown } | undefined;
	if (typeof thinking?.type === "string") return thinking.type === "enabled";
	const reasoning = flags.reasoning as { enabled?: unknown } | undefined;
	if (typeof reasoning?.enabled === "boolean") return reasoning.enabled;
	if (typeof flags.reasoning_effort === "string") return !["none", "off"].includes(flags.reasoning_effort);
	return undefined;
}

/** The live turn's request body, as last sent: the only observable form of the prompt the engine holds. */
let lastLiveRender: Record<string, unknown> | undefined;

/**
 * The last request's rendered payload: `messages` as the provider serialises them (system text included) and the tool
 * declarations beside it. This is the form that can be re-sent as a cache-matching prefix; the AgentMessage
 * transcript cannot be, because its system entry holds sections rather than text.
 */
let lastPayload: { messages: ReadonlyArray<unknown>; tools: unknown; at: number } | undefined;
/**
 * The switches. `"on"` survives every later compaction; `once` is consumed by the next one.
 *
 * A module-level flag only survives until the next reload, and this extension is reloaded every time pi-ed is
 * reinstalled fleet-wide - so the mode is written to the project (`.pi/reverse-compaction/mode`) and read back the
 * first time a directory is asked about. Per directory, because it is a property of the project's compaction, not
 * of the process: one pane switching projects must not carry the mechanism into the other one's transcript.
 */
const reverseModes = new Map<string, "off" | "on">();
let reverseOnce = false; // never persisted: a request that was not honoured is spent

function modeFile(cwd: string): string {
	return join(cwd, ".pi", "reverse-compaction", "mode");
}

/** The mode for `cwd`: what was last chosen there, or off if nothing was ever chosen. */
function reverseModeFor(cwd: string): "off" | "on" {
	const known = reverseModes.get(cwd);
	if (known) return known;
	let mode: "off" | "on" = "off";
	try {
		const saved = readFileSync(modeFile(cwd), "utf8").trim();
		if (saved === "on" || saved === "off") mode = saved;
	} catch {
		// No file is the default state, not an error.
	}
	reverseModes.set(cwd, mode);
	return mode;
}

function setReverseMode(cwd: string, mode: "off" | "on"): void {
	reverseModes.set(cwd, mode);
	try {
		mkdirSync(join(cwd, ".pi", "reverse-compaction"), { recursive: true });
		writeFileSync(modeFile(cwd), `${mode}\n`);
	} catch {
		// A mode that cannot be written still holds for this process; only the reload is lost.
	}
}

/**
 * The box's own timing for the request this extension makes, read from the last stream chunk.
 *
 * Wall clock cannot tell queue from prefill: on a single-slot box a cached request that waited 13 s for the slot and
 * prefilled 223 tokens in 0.2 s looks identical to one that spent 13 s prefilling. Strata (like sushi) puts `timings`
 * in the final chunk - `prompt_ms`/`prompt_per_second` measured after the request was admitted, `predicted_ms` for the
 * decode - so the honest split is available, and it is preferred over anything derived from ttft.
 */
interface BoxTimings {
	promptMs?: number;
	prefillTokPerSec?: number;
	decodeMs?: number;
	decodeTokPerSec?: number;
}

function numField(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Fold one raw provider chunk's `timings` into `into`. Absent for providers that do not report them, which is not an
 * error: the line then says the split is unavailable instead of inventing one. */
function readTimings(chunk: unknown, into: BoxTimings): void {
	const timings = (chunk as { timings?: Record<string, unknown> } | null)?.timings;
	if (!timings || typeof timings !== "object") return;
	into.promptMs = numField(timings.prompt_ms) ?? into.promptMs;
	into.prefillTokPerSec = numField(timings.prompt_per_second) ?? into.prefillTokPerSec;
	into.decodeMs = numField(timings.predicted_ms) ?? into.decodeMs;
	into.decodeTokPerSec = numField(timings.predicted_per_second) ?? into.decodeTokPerSec;
}

/** The instruction appended to the live conversation. It has to name a stopping point the model can find, forbid
 * continuing the conversation, and ask for Pi's own headings — the summary replaces the head in a session whose next
 * turns were written against that format. */
function reverseInstruction(input: { anchor: string; previousSummary: string | undefined; customInstructions: string | undefined }): string {
	const parts = [
		`<compaction-request>
The conversation above is this session as it stands. Write the summary that replaces it now.

Summarise only what comes before the message that begins:

"${input.anchor}"

That message and everything after it stay in the conversation verbatim: do not summarise them, do not restate them, and do not continue the conversation.

Use exactly these headings, in this order, with nothing before the first one:

## Goal
## Constraints & Preferences
## Progress
### Done
### In Progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context

File paths, commands, numbers and commit shas verbatim. Keep only the newest value of any superseded fact, and state what is true now rather than what is no longer true. No preamble, no closing remarks, no file lists.`,
	];
	if (input.previousSummary) {
		parts.push(`An earlier summary of the part before that follows. Keep what is still true, fold it into yours, and change nothing that remains correct:\n\n<previous-summary>\n${input.previousSummary}\n</previous-summary>`);
	}
	if (input.customInstructions) parts.push(`The operator asked for this focus: ${input.customInstructions}`);
	parts.push(`</compaction-request>`);
	return parts.join("\n\n");
}

/** Append one row to `.pi/reverse-compaction/log.jsonl`. A refusal is a fact worth keeping: this extension is
 * silent by design when it declines, and "declined because the capture fell behind the cut" is the difference
 * between a mechanism that is off and one that is on and not working. */
function logRow(cwd: string, row: Record<string, unknown>): void {
	try {
		const dir = join(cwd, ".pi", "reverse-compaction");
		mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);
	} catch {
		// A log that cannot be written must not fail a compaction that has already been paid for.
	}
}

/** Pi's own file-list sections, appended here because Pi does not add them to a summary an extension provided. */
function fileSections(read: Iterable<string>, edited: Iterable<string>): string {
	const sections: string[] = [];
	const reads = [...read];
	const edits = [...edited];
	if (reads.length > 0) sections.push(`<read-files>\n${reads.join("\n")}\n</read-files>`);
	if (edits.length > 0) sections.push(`<modified-files>\n${edits.join("\n")}\n</modified-files>`);
	return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

/** Text of a context message, collapsed, so it can be quoted as a stopping point. */
function messageText(message: unknown): string {
	const content = (message as { content?: unknown } | undefined)?.content;
	if (typeof content === "string") return content.replace(/\s+/g, " ").trim();
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Whether these messages say `needle` (which `messageText` has already collapsed).
 *
 * A search of `JSON.stringify(messages)` cannot answer it. The anchor is collapsed - every run of whitespace
 * becomes one space - while the serialised request escapes its own newlines to `\n`, so an anchor taken from
 * *any* multi-line text is never a substring of the request's JSON even when the entry is sitting in it, and
 * that includes every tool result. That is the whole of `capture-behind`'s recent history: home-ops on
 * 2026-12-10 skipped with an anchor from a schedule_jobs result, capture 27 s old with one message appended
 * since, and their two earlier rows only passed because both anchors were single-paragraph prose. Comparing in
 * the collapsed-text domain is what makes the check mean what its comment claims.
 */
function containsText(messages: readonly unknown[], needle: string): boolean {
	return messages.some((message) => messageText(message).includes(needle));
}

export default function (pi: ExtensionAPI) {
	if (!compactionExperimentsEnabled()) {
		// No hooks at all: `session_before_compact` here replaces Pi's own summary, and on a pod that runs a
		// third-party compactor that is either a fight for the same hook or a summary nobody asked for.
		process.stderr.write(`${standDownLine("compaction-summary-guard")}\n`);
		return;
	}
	// A witness, not an editor: returning nothing leaves the request exactly as Pi built it, which is what makes the
	// capture worth having (a handler that rewrote the request would capture its own rewrite).
	pi.on("context_with_system", (event, ctx) => {
		lastRequest = {
			messages: event.messages,
			at: Date.now(),
			model: `${ctx.model?.provider ?? "?"}/${ctx.model?.id ?? "?"}`,
			// The level the live turn is being sent at: the provider turns it into the template flags that are part
			// of the prompt, so the summary has to be sent at the same one.
			thinkingLevel: ctx.thinkingLevel,
		};
	});

	// The payload witness, at the last point before the bytes leave: the template flags that turn the same messages
	// into a different prompt are computed inside the provider, so they are visible nowhere else. A handler that
	// returned a payload would rewrite the live request, so this one returns nothing.
	pi.on("before_provider_request", (event) => {
		lastLiveRender = renderFlags(event.payload);
		// The rendered request, not the transcript it came from. `context_with_system` hands over AgentMessages whose
		// system message carries *sections* (preamble, tools text, rules, docs, project context) and no content: the
		// provider assembles that text, so a summary request built from those messages sends no system block at all.
		// Measured on a real 114,943-token branch (2026-12-10, Case 0): prompt 27,314, reused 0, `cache_begin:
		// matched 9` - the match died at token 9, before the first message, because the live prompt begins with a
		// system block this request never carried. The payload is the only place the rendered form exists.
		const payload = event.payload as { messages?: unknown; tools?: unknown } | undefined;
		lastPayload = payload && Array.isArray(payload.messages) ? { messages: payload.messages, tools: payload.tools, at: Date.now() } : undefined;
	});

	pi.registerCommand("reverse-compact", {
		description: "Prefix-preserving compaction (opt-in, off by default): status | now | on | off",
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim().toLowerCase();
			if (arg === "on" || arg === "off") {
				setReverseMode(ctx.cwd, arg);
				reverseOnce = false;
				ctx.ui.notify(
					arg === "on"
						? "Reverse compaction on: every compaction from now on summarises by extending the live request (99.9% cached instead of a full prefill). Remembered for this project across reloads. Pi's implementation returns with /reverse-compact off."
						: "Reverse compaction off: Pi's compaction is back in charge. Remembered for this project across reloads.",
					"info",
				);
				return;
			}
			if (arg === "now") {
				if (!lastRequest) {
					ctx.ui.notify("Reverse compaction: nothing captured yet. The summary has to extend a request the model already holds, so send one turn first.", "warning");
					return;
				}
				reverseOnce = true;
				ctx.compact();
				return;
			}
			const age = lastRequest ? `${Math.round((Date.now() - lastRequest.at) / 1000)} s old, ${lastRequest.messages.length} messages, ${lastRequest.model}` : "nothing captured yet (no request sent in this process)";
			ctx.ui.notify(`Reverse compaction: ${reverseModeFor(ctx.cwd)}${reverseOnce ? ", one pending" : ""}. Last live request: ${age}.`, "info");
		},
	});

	// The only way in without a keyboard. A command is dispatched by the TUI and by nothing else that is reachable
	// from outside: `sendUserMessage(..., { expandPromptTemplates: true })` works, but an extension can only call it
	// on itself, and a scheduled prompt arrives as ordinary text (home-ops, 2026-12-10: the injected
	// "/reverse-compact now" was answered as a user message and no row was written). So the trigger is a file, read
	// on the same settled tick that makes a compaction legal - `agent_settled` follows every turn boundary and fires
	// while Pi is idle, which is where `ctx.compact()` is allowed.
	//
	// Consumed before anything else can go wrong: a file that cannot be honoured is still removed, so a stale
	// trigger cannot fire twice, and the two refusals are written down (no capture yet, compaction threw) instead
	// of vanishing into a notification nobody is watching.
	const triggerPath = join(".pi", "reverse-compaction", "trigger-now");
	pi.on("agent_settled", (_event, ctx) => {
		if (!existsSync(join(ctx.cwd, triggerPath))) return;
		try {
			unlinkSync(join(ctx.cwd, triggerPath));
		} catch {
			// Somebody else consumed it between the check and the unlink; treat that as their compaction, not ours.
			return;
		}
		if (!lastRequest) {
			logRow(ctx.cwd, { reason: "manual", skipped: "trigger-no-capture" });
			ctx.ui.notify("Reverse compaction: trigger consumed, but nothing is captured yet (no request sent in this process). Send a turn, then touch the trigger again.", "warning");
			return;
		}
		reverseOnce = true;
		ctx.ui.notify(`Reverse compaction: trigger consumed, ${lastRequest.messages.length} messages captured. Compacting at thinking level ${ctx.thinkingLevel ?? "unknown"}.`, "info");
		try {
			ctx.compact();
		} catch (error) {
			reverseOnce = false;
			logRow(ctx.cwd, { reason: "manual", skipped: "trigger-threw", error: String(error) });
			ctx.ui.notify(`Reverse compaction: trigger compaction failed: ${String(error)}`, "error");
		}
	});
	pi.on("session_before_compact", async (event, ctx) => {
		const { preparation, branchEntries, customInstructions, reason, signal } = event;
		const model = ctx.model;
		// The handler's own clock. Pi's and the idle scheduler's numbers say how long a compaction took; only this one
		// says how much of it was ours, and the gap between the two is Pi core - which is where the fleet's slower-than-
		// expected compactions have to be pinned down, because the provider's share is already logged by the box (pi-bot
		// 2026-12-10: 40 s on the box inside a 120 s compaction, 79 s with nothing on the wire at all).
		const handlerStarted = Date.now();
		if (!model || signal.aborted) return;
		// background-compaction hands this compaction a summary it already built on another box (in either load order:
		// see answeredByBackgroundCompaction). Pi keeps the last answer, so writing one here would cost minutes and then
		// either be thrown away or replace the better one.
		if (answeredByBackgroundCompaction(event, ctx)) return;

		// Carry the newest previous compaction's file lists into this one (sets, so
		// duplicating what Pi already carried is harmless).
		for (let i = branchEntries.length - 1; i >= 0; i--) {
			const entry = branchEntries[i];
			if (entry.type !== "compaction") continue;
			const details = entry.details as { readFiles?: unknown; modifiedFiles?: unknown } | undefined;
			for (const [files, target] of [
				[details?.readFiles, preparation.fileOps.read],
				[details?.modifiedFiles, preparation.fileOps.edited],
			] as const) {
				if (Array.isArray(files)) {
					for (const file of files) if (typeof file === "string") (target as Set<string>).add(file);
				}
			}
			break;
		}

		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok) {
			ctx.ui.notify(`Compaction summary guard: no auth for ${model.provider}/${model.id}, using default compaction`, "warning");
			return;
		}

		const headerEntries: Array<[string, string]> = [];
		for (const [key, value] of Object.entries(auth.headers ?? {})) {
			if (typeof value === "string") headerEntries.push([key, value]);
		}
		const headers = headerEntries.length > 0 ? Object.fromEntries(headerEntries) : undefined;

		// generateSummaryWithUsage derives maxTokens from this value; a copy keeps the
		// session's real reserveTokens (trigger threshold) untouched. Pi core no longer reads these for the
		// response cap; boundedSummaryStream below sends the cap explicitly.
		const prepared = {
			...preparation,
			settings: { ...preparation.settings, reserveTokens: Math.ceil(SUMMARY_OUTPUT_TOKENS / 0.8) },
		};

		// Built before the first call, so the model is told which figures are dead before it writes, and the result
		// is checked again afterwards. A previous summary contributes only its own carried section: its prose is
		// already a derivative, and re-deriving dead values from it is how a correction gets read as a retraction —
		// on the real window that is how 138k, the correction, nearly died off the word "threshold".
		const retractions = collectRetractions({
			summaries: [
				preparation.previousSummary,
				...branchEntries
					.filter((entry) => entry.type === "compaction")
					.slice(-1)
					.map((entry) => (entry as { summary?: unknown }).summary as string | undefined),
			],
			messages: windowText(preparation),
		});
		const retractionNote = retractions.deadLabels.length
			? `Values retracted in this window, forbidden anywhere outside the ${RETRACTED_HEADING} section: ${retractions.deadLabels.slice(0, 12).join(", ")}.`
			: undefined;
		/** Set when an attempt stated a figure with no provenance: naming it makes the next attempt fixable rather than merely shorter. */
		let validationFix: string | undefined;
		let validationRetries = MAX_VALIDATION_RETRIES;
		/** Why the attempt before this one was rejected. The success notice says the real reason, and a citation retry that bought a summary that still cites nothing is not a compression. */
		let retryReason: "size" | "citation" | undefined;

		/**
		 * Every accepted summary goes through the same pass: dead values struck out of the body, the carried section
		 * re-attached from the window's own text. Idempotent, so a compressed retry that dropped the section gets it
		 * back. The section and the strike-out notice are mandatory overhead — they take their room out of the body
		 * inside `SUMMARY_MAX_CHARS`, never the other way round.
		 */
		const guarded = (result: CompactionResult): { compaction: CompactionResult } => {
			const applied = applyRetractions(result.summary, retractions, SUMMARY_MAX_CHARS);
			if (applied.struck > 0 || applied.dropped > 0) {
				ctx.ui.notify(`Compaction summary guard: struck ${applied.struck} value(s) this window retracted (${retractions.deadLabels.slice(0, 6).join(", ")})${applied.dropped > 0 ? ` and removed ${applied.dropped} line(s) that were nothing else` : ""}`, "info");
			}
			return { compaction: { ...result, summary: applied.summary } };
		};

		/**
		 * Accepting a summary that states a figure with no provenance has to be said out loud: a figure a later turn
		 * will repeat as fact is the exact failure this file exists for, and silence is how it survives.
		 */
		const acceptUncited = (uncited: string[]) => {
			if (uncited.length === 0) return;
			ctx.ui.notify(`Compaction summary guard: ${uncited.length} figure(s) stated with no provenance (${uncited.slice(0, 6).join(", ")}); accepted rather than spending another summarisation call`, validationRetries < MAX_VALIDATION_RETRIES ? "warning" : "info");
		};

		/**
		 * The same numbers the reverse path reports, for a compaction that went through Pi's own summarisation. This fleet
		 * asks every other call what it cost and what it reused; a compaction that hides those numbers is the one nobody
		 * can price. The cached share is the interesting part of the line: Pi writes summaries with `cacheRetention:
		 * "none"` under a system prompt the conversation never used, so it is 0 by construction and the row says so
		 * rather than leaving it to be inferred from silence.
		 *
		 * No generation rate: `compact()` is one opaque library call, so there is no first-token moment to split prefill
		 * from decode, and dividing output by the whole wall time reports the prefill as if it were slow generation.
		 */
		const quote = (result: CompactionResult, ms: number) => {
			const usage = result.usage;
			if (!usage) return;
			// A provider that bills a summary with `cacheRetention: "none"` reports no cache fields at all, and a missing
			// one used to throw inside the attempt's try/catch - which looks exactly like a failed summarisation and
			// silently drops the attempt. Missing is zero here, not an error.
			const input = usage.input ?? 0;
			const cacheRead = usage.cacheRead ?? 0;
			const cacheWrite = usage.cacheWrite ?? 0;
			const output = usage.output ?? 0;
			const prompt = input + cacheRead + cacheWrite;
			if (!Number.isFinite(prompt) || prompt <= 0) return;
			const fresh = input + cacheWrite;
			const cached = (cacheRead / prompt) * 100;
			ctx.ui.notify(
				`Compaction (Pi's summariser): ${prompt.toLocaleString()} prompt (${cached.toFixed(1)}% cached: ${cacheRead.toLocaleString()} reused, ${fresh.toLocaleString()} fresh) | gen ${output.toLocaleString()} tok in ${(ms / 1000).toFixed(1)} s (no decode split: Pi's call is not streamed here)`,
				"info",
			);
		};

		/** Requests made by the ladder, and the wall time they held, so `handlerMs` can be split into ours-vs-provider. */
		let requestMs = 0;
		let attempts = 0;
		/** One row per non-reverse compaction: the phases nobody could see before, on the file the fleet already reads. */
		const logLadder = (how: string, result?: CompactionResult) =>
			logRow(ctx.cwd, { kind: "ladder", reason, how, attempts, requestMs, handlerMs: Date.now() - handlerStarted, summaryChars: result?.summary.length });

		// Pi's compact() calls generateSummaryWithUsage(), which does not send max_tokens (#9512 uses the model's
		// output limit, but the OpenAI-compatible request builder leaves it unset). OpenRouter then sizes the
		// completion to the remaining window from its own token estimate; if the upstream provider counts a few
		// thousand more prompt tokens, prompt+completion exceeds the ceiling and summarisation fails exactly when
		// the session needs it. A wrapped stream function pins the cap on the wire.
		const boundedSummaryStream = ((m: any, c: any, o: any) =>
			ctx.modelRegistry.streamSimple(m, c, { ...(o ?? {}), maxTokens: SUMMARY_OUTPUT_TOKENS })) as NonNullable<
			Parameters<typeof compact>[7]
		>;

		const summarize = (extra: string | undefined): Promise<CompactionResult> => {
			const instructions = [customInstructions, LENGTH_BUDGET, RETRACTION_RULE, extra, retractionNote, validationFix].filter(Boolean).join("\n\n");
			// "off" here only affects the summarization call; the session keeps its thinking level.
			attempts += 1;
			const startedRequest = Date.now();
			try {
				return compact(prepared, model, auth.apiKey, headers, instructions, signal, "off", boundedSummaryStream, auth.env, RETRY_POLICY);
			} finally {
				requestMs += Date.now() - startedRequest;
			}
		};

		/**
		 * The reverse request, or undefined when it cannot apply.
		 *
		 * Undefined is the safe answer and covers every way this can be wrong: not asked for, nothing captured (a cold
		 * `/compact`, or a session that never sent a request in this process), a model switch since the capture (a
		 * different cache), or a capture that has fallen behind the cut point (the tail it must leave alone is not in it).
		 * In all of those the ordinary ladder below runs exactly as before.
		 */
		const reverseSummary = async (): Promise<CompactionResult | undefined> => {
			const captured = lastRequest;
			const skip = (why: string, detail?: Record<string, unknown>) => {
				logRow(ctx.cwd, { reason, skipped: why, ...detail });
			};
			if (!captured) {
				skip("no-capture");
				ctx.ui.notify("Reverse compaction: nothing captured in this process, using default compaction", "warning");
				return;
			}
			if (captured.model !== `${model.provider}/${model.id}`) {
				skip("model-changed", { capturedModel: captured.model });
				ctx.ui.notify(`Reverse compaction: the captured request was for ${captured.model}, falling back to default compaction`, "warning");
				return;
			}
			// The stopping point: the message the cut keeps, by its own words. The anchor has to appear in the request we are
			// about to send, or the instruction points at something the model cannot see; whether it was in the captured
			// request only decides how much of the request is already cached, so it is recorded rather than enforced. A kept
			// entry the session added after the last request (a team-room pulse, a queued steer) is a normal case: it is in
			// the appended tail, and it costs its own tokens.
			// A kept entry that carries no text part (thinking/tool-call-only blocks map to "") is not a reason to
			// fall back: the anchor only has to be content at or after the cut, so walk forward to the first kept entry
			// that has words, and let capture-behind guard any divergence.
			const keptIndex = branchEntries.findIndex((entry) => entry.id === preparation.firstKeptEntryId);
			const anchorCandidates = keptIndex >= 0 ? branchEntries.slice(keptIndex) : branchEntries;
			let anchor: string | undefined;
			let anchorFrom = -1;
			for (let i = 0; i < Math.min(anchorCandidates.length, 20) && anchor === undefined; i++) {
				const text = sessionEntryToContextMessages(anchorCandidates[i])
					.map(messageText)
					.find((t) => t.length > 0);
				if (text) {
					anchor = text.slice(0, ANCHOR_CHARS);
					anchorFrom = keptIndex >= 0 ? keptIndex + i : i;
				}
			}
			if (!anchor) {
				skip("no-anchor", {
					firstKeptEntryId: preparation.firstKeptEntryId,
					keptFound: keptIndex >= 0,
					keptEntryType: (branchEntries[keptIndex] as { type?: string } | undefined)?.type ?? null,
					candidatesScanned: Math.min(anchorCandidates.length, 20),
				});
				return;
			}
			const started = Date.now();
			// The request has to be a strict *extension* of the state the box already holds, never a rewrite of it.
			//
			// The state parked after a request contains that request's reply, so "the capture plus an instruction" is not an
			// extension of it: it diverges exactly where the reply begins. Splicing there is only sound if the engine can
			// restore the state at the splice point, and it cannot - the recurrent state (DeltaNet conv and matrices, the
			// draft head's hidden, the PLE and QSA rings) summarises every token up to the end of the parked state, and no
			// snapshot exists at the splice. A cache-hit counter cannot see that; logits can.
			//
			// So send what the next turn would have sent - the capture, then whatever the session has appended since - and
			// put the instruction on the end. That is a continuation by construction: nothing is spliced, the tail the
			// instruction points at stays in context, and the request reuses the whole parked state instead of the part of it
			// that happens to match.
			// Nothing here rebuilds the *whole* session. It used to: `buildSessionProjection()` plus `convertToLlm()` over every
			// entry, only to compute `projectionIsPrefix` - a diagnostic that was `false` on every row ever written, while a
			// 21,545-entry, 52 MB session (pi-bot, 2026-12-10) made this path pay for the entire file before a byte went out.
			// The capture is the literal prefix, because it *is* the last request: rebuilding it from the session projection
			// produced 242 messages that did not match the request byte for byte (measured: 1,004 of 53,835 tokens reused,
			// a full cold prefill - worse than the compaction it replaces). So only the entries the session has appended
			// since the capture are converted, and the capture is carried through untouched. If that tail is imperfect it
			// costs its own few tokens; the cached prefix stays exact because nothing in it was rebuilt.
			const since = branchEntries.filter((entry) => {
				const at = Date.parse(entry.timestamp);
				return Number.isFinite(at) && at > captured.at && (entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary");
			});
			const tail = (await convertToLlm(since.flatMap((entry) => sessionEntryToContextMessages(entry)))) as unknown[];
			const sent = [...captured.messages, ...tail];
			// The level this request is sent at: the live turn's own, captured beside the messages.
			const level: string | undefined = captured.thinkingLevel ?? ctx.thinkingLevel;
			// Searched without the instruction, which quotes the anchor itself: a hit there would prove nothing about what the
			// model can see. `anchorInCapture` is the only part of this that is about cost, so it goes in the row and nowhere
			// else - Ed's home-ops session hit the old version of this check with a team-room pulse the cut had kept and the
			// captured request had never carried, and it fell back for no reason.
			// Which prefix to send: the rendered payload when it is at least as new as the transcript capture (it is the
			// last request, so its tokens are the ones parked), otherwise the transcript as before. `PI_ED_REVERSE_PREFIX`
			// exists to measure the difference rather than argue it: `payload` sends the rendered messages alone,
			// `payload+tools` sends the tool declarations too, and `transcript` is the old behaviour. A prefix that is not
			// byte-identical to the live one buys nothing, so this is a knob to test, not a preference.
			const prefixMode = (process.env.PI_ED_REVERSE_PREFIX ?? "payload").trim().toLowerCase();
			const payloadUsable = prefixMode !== "transcript" && lastPayload !== undefined && lastPayload.at >= captured.at;
			const prefix = payloadUsable ? (lastPayload!.messages as unknown[]) : sent;
			const prefixLabel = payloadUsable ? (prefixMode === "payload+tools" ? "payload+tools" : "payload") : "transcript";
			const anchorInCapture = containsText(captured.messages, anchor);
			if (!containsText(prefix, anchor)) {
				// `anchorInCapture` belongs on this row: it says whether the miss is the appended tail (a kept entry the
				// last request never carried) or the capture itself, and those are different bugs.
				skip("capture-behind", { anchor: anchor.slice(0, 60), anchorInCapture, capturedMessages: captured.messages.length, tail: tail.length, anchorSkippedEntries: anchorFrom - (keptIndex >= 0 ? keptIndex : 0) });
				ctx.ui.notify("Reverse compaction: the cut point is not in what this session can send, falling back to default compaction", "warning");
				return;
			}
			const instruction = { role: "user" as const, content: [{ type: "text" as const, text: reverseInstruction({ anchor, previousSummary: preparation.previousSummary, customInstructions }) }], timestamp: Date.now() };
			const messages = [...prefix, instruction];
			const tools = payloadUsable && prefixMode === "payload+tools" ? (lastPayload!.tools as never) : undefined;
			// Streamed rather than completed so the request reports the split Ed asks of every other call: ttft is where
			// prefill ends, and without it a single wall time cannot say whether the seconds went to the 227 fresh tokens
			// or to writing the summary. The first content event is the marker, not the first text one: a reasoning model
			// emits thinking first, and charging that to prefill would make a cached request look like a slow prefill.
			const timings: BoxTimings = {};
			const stream = ctx.modelRegistry.streamSimple(model, { messages: messages as never, ...(tools === undefined ? {} : { tools }) }, {
				maxTokens: SUMMARY_OUTPUT_TOKENS,
				// The live turn's own session. Without it a router in front of the box cannot tell which conversation this
				// belongs to: pi-ai attaches `x-session-id` (and a `prompt_cache_key`) from `options.sessionId` only
				// (`pi-ai: openai-completions.js` - `if (sessionId && compat.sendSessionAffinityHeaders)`), so an
				// unaffinitied summary is the one request in the fleet that can be routed to a different box - which costs
				// the cache it exists to hit, and can park it behind a backend that never answers it.
				sessionId: ctx.sessionManager.getSessionId(),
				// Bounded. A compaction request that never comes back holds the session's compaction lock, and the
				// fallback ladder - the thing that actually gets a summary - runs only after this stream settles. The bound
				// is generous enough for a cold 100k prefill plus a 8k-token summary, and short enough that the shared gate
				// does not spend the whole deadline waiting (pi-bot, 2026-12-10: minutes on a request the box never saw).
				signal: typeof AbortSignal.any === "function" ? AbortSignal.any([signal, AbortSignal.timeout(REVERSE_TIMEOUT_MS)]) : signal,
				// The live turn's own thinking level. The provider renders the transcript through the chat template from
				// it (`chat_template_kwargs.enable_thinking = !!reasoningEffort`), so a summary sent at a different level
				// is a different prompt with no cached prefix, however identical the messages are. `ctx.thinkingLevel`
				// is the value now; the captured one is what the live turn was actually sent at. `off` is sent as
				// nothing, exactly as the agent does it (`reasoning: thinkingLevel === "off" ? undefined : level`,
				// dist/core/agent.js), because a provider that maps levels to effort may not know the word "off".
				reasoning: (level === undefined || level === "off" ? undefined : level) as never,
				// The SDK passes this callback for its own calls; our request bypasses the agent, so it has to ask for the
				// raw chunks itself to see the box's `timings`.
				onProviderStreamEvent: (chunk: unknown) => readTimings(chunk, timings),
			} as never);
			let ttftMs: number | undefined;
			let streamed = "";
			for await (const event of stream) {
				if (event.type === "text_delta") {
					ttftMs ??= Date.now() - started;
					streamed += event.delta;
				} else if (event.type === "text_start" || event.type === "thinking_start") ttftMs ??= Date.now() - started;
			}
			const response = await stream.result();
			const wallMs = Date.now() - started;
			const text = (streamed.trim() || response.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n"))
				.replace(/^```[a-z]*\n/i, "")
				.replace(/\n```$/, "")
				.replace(/^<summary>\s*/i, "")
				.replace(/\s*<\/summary>$/, "")
				.trim();
			if (!text) return;

			const { compaction } = guarded({
				summary: text,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				usage: response.usage,
			});
			compaction.summary += fileSections(preparation.fileOps.read, preparation.fileOps.edited);
			compaction.details = { readFiles: [...preparation.fileOps.read], modifiedFiles: [...preparation.fileOps.edited], reverseCompaction: true };

			const usage = response.usage;
			const prompt = usage ? (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) : 0;
			const reused = usage?.cacheRead ?? 0;
			const fresh = usage ? (usage.input ?? 0) + (usage.cacheWrite ?? 0) : 0;
			const output = usage?.output ?? 0;
			const pct = prompt > 0 ? ((reused / prompt) * 100).toFixed(1) : "0.0";
			// The two rates a caller can act on: prefill is what the reuse avoided, generation is what the summary cost.
			// Both are omitted rather than guessed when the phase is empty (a fully cached request has no prefill to
			// rate) or unattributable (a provider that never reported ttft).
			const decode = timings.decodeTokPerSec ?? (ttftMs !== undefined && wallMs > ttftMs ? output / ((wallMs - ttftMs) / 1000) : output / (wallMs / 1000));
			// Where the wall clock went, in the box's own units when it reports them. `prompt_ms` is measured after the
			// request was admitted, so the difference between it and ttft is what the slot queue cost - the number that
			// makes a 19 s compaction legible instead of mysterious.
			const prefillRate = timings.prefillTokPerSec;
			const queueMs = timings.promptMs !== undefined && ttftMs !== undefined ? ttftMs - timings.promptMs : undefined;
			const prefillNote = prefillRate === undefined
				? "prefill not reported"
				: fresh >= MIN_TOKENS_TO_RATE_PREFILL
					? `prefill ${fresh.toLocaleString()} tok at ${prefillRate.toFixed(0)} tok/s`
					: `prefill ${fresh.toLocaleString()} tok in ${((timings.promptMs ?? 0) / 1000).toFixed(2)} s (too few to rate)`;
			const line = [
				`${prompt.toLocaleString()} prompt (${pct}% cached: ${reused.toLocaleString()} reused, ${fresh.toLocaleString()} fresh)`,
				prefillNote,
				`gen ${output.toLocaleString()} tok at ${decode.toFixed(0)} tok/s`,
				`${(wallMs / 1000).toFixed(1)} s total`,
				...(queueMs !== undefined && queueMs > 100 ? [`${(queueMs / 1000).toFixed(1)} s of it waiting for the slot`] : []),
			];
			// The same messages render differently at a different thinking level, and that difference is invisible in the
			// messages. So the live turn's own flag is compared with the level this request is sent at, and a disagreement
			// is named: it is the whole explanation for a zero-reuse row.
			const liveThinking = lastLiveRender === undefined ? undefined : thinkingFlag(lastLiveRender);
			const renderMatch = liveThinking === undefined || level === undefined ? undefined : liveThinking === (level !== "off");
			ctx.ui.notify(
				`Reverse compaction: ${line.join(" | ")} — ${compaction.summary.length.toLocaleString()}-char summary${renderMatch === false ? ` (sent at thinking ${level}, but the live turn was sent with thinking ${liveThinking}: the same messages at a different level are a different prompt)` : ""}`,
				reused < prompt * 0.5 ? "warning" : "info",
			);
			// One row per compaction, under the fleet's own convention (.pi/<feature>/log.jsonl), because whether the
			// request stayed a prefix is a fact about the request and not about the summary it produced.
			logRow(ctx.cwd, {
				reason,
				prompt,
				reused,
				fresh,
				output,
				ms: wallMs,
				ttftMs,
				queueMs: queueMs === undefined ? undefined : Math.round(queueMs),
				prefillMs: timings.promptMs === undefined ? undefined : Math.round(timings.promptMs),
				prefillTokPerSec: prefillRate === undefined ? undefined : Math.round(prefillRate),
				decodeTokPerSec: Math.round(decode),
				capturedAt: new Date(captured.at).toISOString(),
				capturedMessages: captured.messages.length,
				thinkingLevel: level,
				// Whether the level this request was sent at agrees with the thinking flag the live turn's body carried.
				// `false` is the whole explanation for a 0% reuse row, and it is a fact about the request, so it is logged
				// beside the number rather than left to be re-derived from a log on another machine.
				renderMatch,
				liveRender: lastLiveRender,
				prefix: prefixLabel,
				prefixMessages: prefix.length,
				appended: tail.length,
				anchorInCapture,
				tokensBefore: preparation.tokensBefore,
				summaryChars: compaction.summary.length,
			});
			return compaction;
		};

		const ladder = [undefined, COMPRESS_HARDER, COMPRESS_HARDEST];
		// One rung when the request asked for one attempt (see isOneAttemptRequest). An over-limit result from that
		// single attempt then falls through to the soft-accept / trim / best-available paths rather than being paid for
		// twice more.
		const compressionInstructions = isOneAttemptRequest(customInstructions) ? ladder.slice(0, 1) : ladder;

		// Opt-in and off by default: this is the only place the mechanism can run, and every path below it is the
		// ordinary one. A one-shot request is spent whether or not it could be honoured, so a capture that has
		// fallen behind does not silently switch the mechanism on for the rest of the session.
		if (reverseModeFor(ctx.cwd) === "on" || reverseOnce) {
			reverseOnce = false;
			try {
				const reverse = await reverseSummary();
				if (reverse) return { compaction: reverse };
			} catch (error) {
				logRow(ctx.cwd, { reason, failed: error instanceof Error ? error.message : String(error) });
				ctx.ui.notify(`Reverse compaction failed (${error instanceof Error ? error.message : String(error)}), using default compaction`, "warning");
			}
		}
		let lastFailure = "summary was empty";
		// The smallest summary any attempt produced, kept so the last resort is a real summary rather
		// than the default path. Each attempt summarises the same input, so any of them is valid.
		let best: CompactionResult | undefined;
		let bestTokens = Number.POSITIVE_INFINITY;
		for (let attempt = 0; attempt < compressionInstructions.length; attempt++) {
			try {
				const attemptStarted = Date.now();
				const result = await summarize(compressionInstructions[attempt]);
				if (!result.summary.trim()) {
					lastFailure = "summary was empty";
					break;
				}

				// Sourcing is checked before size, and a size failure outranks it: a retry bought because a figure had
				// no provenance must not spend a rung the next rung would have fixed for free.
				const uncited = findUncitedNumbers(result.summary, retractions);
				if (uncited.length > 0 && validationRetries > 0 && attempt < compressionInstructions.length - 1) {
					validationRetries--;
					validationFix = citeOffenders(uncited);
					lastFailure = `${uncited.length} figure(s) stated with no provenance`;
					retryReason = "citation";
					continue;
				}

				const over = overBudget(result);
				if (!over) {
					if (attempt > 0) {
						ctx.ui.notify(
							retryReason === "citation"
								? `Compaction summary rewritten to cite its figures after ${attempt} retries in ${reason} compaction`
								: `Compaction summary compressed to budget after ${attempt} retries in ${reason} compaction`,
							"info",
						);
					}
					acceptUncited(uncited);
					quote(result, Date.now() - attemptStarted);
					logLadder("accepted", result);
					return guarded(result);
				}
				if (over.tokens <= SUMMARY_TARGET_TOKENS * SOFT_OVERLIMIT_RATIO) {
					ctx.ui.notify(`Compaction summary guard: ${over.reason}; accepted rather than spending two more summarisation calls`, "info");
					acceptUncited(uncited);
					quote(result, Date.now() - attemptStarted);
					logLadder("soft-accept", result);
					return guarded(result);
				}
				lastFailure = over.reason;
				retryReason = "size";
				if (over.tokens < bestTokens) {
					best = result;
					bestTokens = over.tokens;
				}
			} catch (error) {
				lastFailure = error instanceof Error ? error.message : String(error);
				// A token-cap failure means the summary is cut off mid-sentence, so it is worth another
				// attempt; anything else is the provider being down and will not improve by retrying.
				if (signal.aborted || !lastFailure.includes("token cap")) break;
			}

			if (signal.aborted) return;
		}

		if (!signal.aborted) {
			if (best) {
				// The trim decision is made on the text, not on the token count: the budget is about how
				// much context the summary occupies, and a provider that spent 9999 output tokens on 44
				// characters of summary has nothing to trim.
				const oversized = best.summary.length > SUMMARY_MAX_CHARS * TRIM_OVERLIMIT_RATIO;
				acceptUncited(findUncitedNumbers(best.summary, retractions));
				const compaction = guarded(oversized ? trimToBudget(best) : best).compaction;
				logLadder("best-available", compaction);
				ctx.ui.notify(
					`Compaction summary guard: ${lastFailure}; using the ${Math.ceil(best.summary.length / 4)}-token summary${oversized ? " trimmed to budget" : ""} rather than default compaction`,
					"warning",
				);
				return { compaction };
			}
			logLadder("fallback");
			ctx.ui.notify(
				`Compaction summary guard: ${lastFailure}; falling back to default compaction`,
				"warning",
			);
		}
		return;
	});
}
