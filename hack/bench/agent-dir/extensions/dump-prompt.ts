/**
 * Where does the plan block actually sit in the prompt?
 *
 * This is the difference between a plan change costing its own tokens and a plan change costing a re-prefill of the
 * whole conversation, and the row that reports cached/fresh tokens cannot tell them apart on its own. So this writes
 * down the rendered request: the system text, the message order, and the character offset of the plan's own first
 * line within the concatenation the provider will serialise. Offsets are characters, not tokens, deliberately: they
 * are what can be read back without guessing a tokeniser.
 *
 * Armed by `PI_ED_BENCH_DUMP_PROMPT=<path>`; writes one JSON object per request, newline-delimited.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = part as { type?: string; text?: string; thinking?: string };
      if (p.type === "thinking") return `<thinking>${p.thinking ?? ""}</thinking>`;
      if (p.type === "toolCall") return `<toolCall>${JSON.stringify(p)}</toolCall>`;
      return p.text ?? JSON.stringify(part);
    })
    .join("");
};

export default function (pi: ExtensionAPI) {
  pi.on("before_provider_request", (event) => {
    const target = process.env.PI_ED_BENCH_DUMP_PROMPT?.trim();
    if (!target) return;
    const payload = event.payload as { messages?: Array<{ role?: string; content?: unknown }> };
    const messages = payload?.messages ?? [];
    const parts = messages.map((message) => ({ role: message.role ?? "?", text: textOf(message.content) }));
    const joined = parts.map((part) => part.text).join("");
    const planAt = joined.indexOf("# Plan");
    const goalAt = joined.indexOf("GOAL");
    const messageOffsets: Array<{ role: string; length: number; endsAt: number }> = [];
    let cursor = 0;
    for (const part of parts) {
      cursor += part.text.length;
      messageOffsets.push({ role: part.role, length: part.text.length, endsAt: cursor });
    }
    appendFileSync(
      target,
      `${JSON.stringify({
        at: new Date().toISOString(),
        messageCount: messages.length,
        totalChars: joined.length,
        systemChars: parts[0]?.role === "system" ? parts[0].text.length : 0,
        planAt,
        goalAt,
        planInsideSystem: planAt >= 0 && planAt < (parts[0]?.role === "system" ? parts[0].text.length : 0),
        tailAfterPlanChars: planAt < 0 ? null : joined.length - planAt,
        firstMessageRoles: parts.slice(0, 4).map((p) => p.role),
        messageOffsets: messageOffsets.slice(0, 3),
      })}\n`,
    );
  });
}
