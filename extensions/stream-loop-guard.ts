/**
 * Stream loop guard
 *
 * `loop-guard.ts` watches across turns: repeated tool-call cycles and near-duplicate text replies. This
 * watches *inside a single streamed response*. Small quants on shared boxes (observed on Qwen4-35B-A3B
 * Q3_K_XL via strata, and on inkling-2-mini) sometimes fall into a degenerate cycle of short filler
 * lines - "OK." / "Now." / "Here." / "Making the call." / "Alright." - and keep emitting them until the
 * output token limit cuts the response ("Response was truncated before completion."). That burns the whole
 * token budget and hundreds of seconds on text that says nothing.
 *
 * Pi streams text deltas through the `message_update` event, so the extension can see the response as it
 * is generated and cut it before the budget is gone. `ExtensionContext.abort()` stops the current agent
 * operation mid-stream.
 *
 * The model gets a chance first: detection only fires once the repetitive tail is long enough and has
 * repeated enough times (a few cycles), so a legitimately verbose answer is never cut. When it does fire
 * the run is aborted and one corrective message is injected, so the model retries with a nudge instead of
 * dying silently. Aborts are bounded per run.
 *
 * Environment:
 *   STREAM_LOOP_GUARD_OFF=1     disable the guard
 *   STREAM_LOOP_GUARD_MIN_CHARS  repetitive tail length before cutting (default 600)
 *   STREAM_LOOP_GUARD_MIN_CYCLES repeats of the cycle before cutting (default 3)
 *
 * Evidence rows: `.pi/stream-loop/log.jsonl`, one JSON line per detection (and per decision not to act).
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Don't inspect a response shorter than this; short answers can't be in a long loop. */
const MIN_STREAM_CHARS = 400;
/** Repetitive tail length before a cycle is considered real. */
const DEFAULT_MIN_REPEAT_CHARS = 600;
/** How many times the cycle must repeat before acting. */
const DEFAULT_MIN_CYCLES = 3;
/** Longest cycle (in lines) considered. */
const MAX_CYCLE_LEN = 8;
/** Lines longer than this are prose/code, not filler; they don't anchor a cycle. */
const MAX_ANCHOR_LINE_CHARS = 200;
/** Re-run detection at most this often (chars of new text between checks). */
const CHECK_EVERY_CHARS = 150;
/** Aborts allowed per agent run. */
const MAX_ACTS_PER_RUN = 1;

export interface LoopDetection {
  loop: boolean;
  /** Cycle length in lines. */
  cycle?: number;
  repeats?: number;
  /** Characters of repetitive tail observed. */
  tailChars: number;
  evidence: string;
}

const normLine = (line: string): string => line.toLowerCase().replace(/\s+/g, " ").trim();

/** Lines outside code fences, empties dropped, long lines dropped (they can't be filler cycles). */
function anchorLines(text: string): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const raw of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const line = raw.trim();
    if (!line || line.length > MAX_ANCHOR_LINE_CHARS) continue;
    out.push(normLine(line));
  }
  return out;
}

function detectLineCycle(lines: string[], minCycles: number, minChars: number): LoopDetection | undefined {
  for (let p = 1; p <= Math.min(MAX_CYCLE_LEN, Math.floor(lines.length / minCycles)); p++) {
    // Grow the run of periodic lines backwards from the end while periodicity holds.
    let count = 0;
    for (let i = lines.length - 1; i >= p; i--) {
      if (normLine(lines[i]) !== normLine(lines[i - p])) break;
      count++;
    }
    const repeats = Math.floor(count / p) + 1;
    if (repeats < minCycles) continue;
    const span = lines.slice(lines.length - repeats * p);
    const tailChars = span.join(" ").length;
    if (tailChars < minChars) continue;
    return { loop: true, cycle: p, repeats, tailChars, evidence: span.slice(-p).join(" | ") };
  }
  return undefined;
}

/** Pure detector: is `text` a degenerate repetition cycle? */
export function detectStreamLoop(
  text: string,
  opts: { minRepeatChars?: number; minCycles?: number } = {},
): LoopDetection {
  const minRepeatChars = opts.minRepeatChars ?? DEFAULT_MIN_REPEAT_CHARS;
  const minCycles = opts.minCycles ?? DEFAULT_MIN_CYCLES;
  const empty: LoopDetection = { loop: false, tailChars: text.length, evidence: "" };
  if (text.length < Math.max(MIN_STREAM_CHARS, minRepeatChars)) return empty;
  const lines = anchorLines(text);
  if (lines.length >= minCycles) return detectLineCycle(lines, minCycles, minRepeatChars) ?? empty;
  return empty;
}

/* ------------------------------------------------------------------ evidence log */

function logRow(ctx: ExtensionContext, row: Record<string, unknown>): void {
  try {
    const path = join(ctx.cwd, ".pi", "stream-loop", "log.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);
  } catch {
    // Evidence is best-effort; never break a run over it.
  }
}

/* ------------------------------------------------------------------ registration */

export default function (api: ExtensionAPI): void {
  if (process.env.STREAM_LOOP_GUARD_OFF?.trim() === "1") return;
  const minRepeatChars = Number(process.env.STREAM_LOOP_GUARD_MIN_CHARS) || DEFAULT_MIN_REPEAT_CHARS;
  const minCycles = Number(process.env.STREAM_LOOP_GUARD_MIN_CYCLES) || DEFAULT_MIN_CYCLES;

  let buffer = "";
  let checkedAt = 0;
  let actedThisRun = 0;
  let actedMessage = false;

  const reset = () => {
    buffer = "";
    checkedAt = 0;
    actedMessage = false;
  };
  api.on("agent_start", () => {
    reset();
    actedThisRun = 0;
  });
  api.on("input", reset);
  api.on("session_start", reset);

  api.on("message_update", (event, ctx) => {
    const update = event.assistantMessageEvent;
    if (!update || update.type !== "text_delta") return;
    buffer += update.delta;
    if (buffer.length - checkedAt < CHECK_EVERY_CHARS) return;
    checkedAt = buffer.length;
    if (actedMessage || actedThisRun >= MAX_ACTS_PER_RUN) return;

    const detection = detectStreamLoop(buffer, { minRepeatChars, minCycles });
    if (!detection.loop) return;
    actedMessage = true;
    actedThisRun += 1;
    logRow(ctx, {
      action: "abort",
      cycle: detection.cycle,
      repeats: detection.repeats,
      tailChars: detection.tailChars,
      bufferChars: buffer.length,
      evidence: detection.evidence.slice(0, 300),
      model: ctx.model?.id,
    });
    if (ctx.hasUI) ctx.ui.notify("Stream loop guard cut a degenerate repetition; retrying with a nudge.", "warning");
    try {
      ctx.abort();
    } catch {
      // Nothing to abort; the corrective message below still lands.
    }
    try {
      api.sendMessage(
        {
          customType: "stream-loop-guard",
          display: true,
          content: `Your previous response degenerated into a repetition cycle (last lines: ${detection.evidence.slice(0, 200)}). It was cut mid-stream. Do not resume that pattern. State what you were trying to do in one or two sentences, then take the next concrete step or ask for what is missing. Be concise.`,
        },
        { triggerTurn: true },
      );
    } catch {
      // Corrective message is best-effort.
    }
  });

  api.on("message_end", reset);
}