/** Minimal RustingStrata client: chat, park a prefix, count tokens. node:http so long requests are not cut at 300 s. */
import { request } from "node:http";

type AnyRecord = Record<string, any>;

export interface Server {
  url: string; // http://host:8088
  key: string;
}

export function postJson(server: Server, path: string, body: unknown, timeoutMs = 30 * 60_000): Promise<AnyRecord> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const target = new URL(server.url + path);
    const req = request(
      target,
      { method: "POST", headers: { Authorization: `Bearer ${server.key}`, "Content-Type": "application/json", "Content-Length": data.length }, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 0) >= 400) return reject(new Error(`${path}: HTTP ${res.statusCode} ${text.slice(0, 400)}`));
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error(`${path}: not JSON: ${text.slice(0, 200)}`));
          }
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${path}: timed out after ${timeoutMs} ms`)));
    req.on("error", reject);
    req.end(data);
  });
}

/** Token count of a rendered body's text (system, messages, tool calls, tool schemas), via /tokenize. Within a few
 * tokens per message of what the chat template renders - good enough to size variants and budgets. */
export async function countTokens(server: Server, payload: AnyRecord): Promise<number> {
  const parts: string[] = [];
  for (const m of payload.messages ?? []) {
    parts.push(`<|im_start|>${m.role}\n`);
    if (typeof m.content === "string") parts.push(m.content);
    else if (Array.isArray(m.content)) for (const b of m.content) parts.push(b.text ?? "");
    for (const t of m.tool_calls ?? []) parts.push(`<tool_call>${t.function?.name}${t.function?.arguments}</tool_call>`);
    parts.push("<|im_end|>\n");
  }
  if (payload.tools) parts.push(JSON.stringify(payload.tools));
  const content = parts.join("");
  // The server refuses bodies over 8 MiB; anything that big is far past any context window anyway.
  if (content.length > 6_000_000) return Math.ceil(content.length / 3);
  const r = await postJson(server, "/tokenize", { content });
  return (r.tokens as number[]).length;
}
