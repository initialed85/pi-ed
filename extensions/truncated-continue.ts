/**
 * Truncated / failed response continue
 *
 * When a response is cut by the output token limit (`stopReason: "length"` — "Response was truncated before
 * completion.") or dies on a provider error, the run settles and nothing follows. A human at the keyboard
 * types "continue"; at 3am during nightly maintenance there is nobody to type it, and the unfinished work
 * simply stops.
 *
 * This extension watches the settle of each agent run and, when the last assistant message ended early for
 * a machine reason (token limit or error — never a human Escape, which is deliberate), injects one bounded
 * corrective continuation so the run picks itself back up unattended. Bounded per run so a model that keeps
 * dying cannot loop on its own rescue.
 *
 * Environment:
 *   TRUNCATED_CONTINUE_OFF=1   disable
 *   TRUNCATED_CONTINUE_MAX=2   max auto-continues per agent run (default 2)
 *
 * Evidence rows: `.pi/truncated-continue/log.jsonl`.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

const DEFAULT_MAX = 2;

interface TailStop {
  stopReason?: string;
  errorMessage?: string;
}

/** The last assistant message's stop reason, read from the transcript tail. */
export function lastAssistantStop(entries: SessionEntry[]): TailStop | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || entry.type !== "message") continue;
    const message = (entry as { message?: unknown }).message;
    if (!message || typeof message !== "object") continue;
    const record = message as { role?: string; stopReason?: string; errorMessage?: string; usage?: { stopReason?: string } };
    if (record.role !== "assistant") continue;
    return { stopReason: record.stopReason ?? record.usage?.stopReason, errorMessage: record.errorMessage };
  }
  return undefined;
}

function logRow(ctx: ExtensionContext, row: Record<string, unknown>): void {
  try {
    const path = join(ctx.cwd, ".pi", "truncated-continue", "log.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);
  } catch {
    // Best-effort evidence only.
  }
}

export default function (api: ExtensionAPI): void {
  if (process.env.TRUNCATED_CONTINUE_OFF?.trim() === "1") return;
  const maxPerRun = Number(process.env.TRUNCATED_CONTINUE_MAX) || DEFAULT_MAX;
  let used = 0;

  api.on("agent_start", () => {
    used = 0;
  });

  api.on("agent_settled", (event, ctx) => {
    // A human Escape is a deliberate stop; never auto-continue it.
    if (event.aborted) return;
    const tail = lastAssistantStop(ctx.sessionManager.getBranch());
    if (!tail || (tail.stopReason !== "length" && tail.stopReason !== "error")) return;
    if (used >= maxPerRun) return;
    used += 1;

    const kind = tail.stopReason === "length" ? "length" : "error";
    const prompt =
      kind === "length"
        ? "Your previous response hit the output token limit mid-stream and was cut. Do not restart from scratch and do not repeat yourself. Continue from where it stopped, concisely; if you had drifted into repeating yourself, drop that and state the next concrete step instead."
        : `Your previous response failed${tail.errorMessage ? ` (${tail.errorMessage.slice(0, 200)})` : ""}. Retry the last step with a materially different or more concise approach; do not replay the failed call unchanged.`;

    logRow(ctx, { kind, stopReason: tail.stopReason, continuation: used, errorMessage: tail.errorMessage });
    if (ctx.hasUI) ctx.ui.notify(`Continuing an interrupted response (${kind}) automatically.`, "info");
    try {
      api.sendMessage({ customType: "truncated-continue", display: true, content: prompt }, { triggerTurn: true });
    } catch {
      // Continuation is best-effort.
    }
  });
}