/**
 * Survey session files for bench candidates: the stretch of each session's branch before its first compaction (where
 * the context the model saw is exactly the raw history), its estimated size, tool mix, and how much real continuation
 * follows a cut in the 80k-115k range.
 *
 *   node bench/compaction/survey.ts <session.jsonl>... > survey.jsonl
 */
import { readFileSync } from "node:fs";
import { loadPi } from "./pi.ts";
import { branchOf, estimateTokensOf, messagesOf } from "./session.ts";

const pi = await loadPi();
for (const file of process.argv.slice(2)) {
  try {
    const entries = pi.agent.parseSessionEntries(readFileSync(file, "utf8"));
    const header = entries.find((e: any) => e.type === "session");
    const branch = branchOf(entries);
    const firstCompaction = branch.findIndex((e: any) => e.type === "compaction");
    // Raw history from the root, ignoring compactions: the bench builds every variant from it.
    const fill = branch.filter((e: any) => e.type !== "compaction");
    let tokens = 0;
    let at80 = -1;
    let at115 = -1;
    const tools: Record<string, number> = {};
    let toolCallsAfter80 = 0;
    let userTurns = 0;
    for (let i = 0; i < fill.length; i++) {
      const e = fill[i];
      for (const m of messagesOf(pi, e)) tokens += estimateTokensOf(pi, m);
      if (e.type !== "message") continue;
      if (e.message.role === "user") userTurns++;
      if (e.message.role === "assistant") {
        for (const b of e.message.content ?? []) {
          if (b.type !== "toolCall") continue;
          tools[b.name] = (tools[b.name] ?? 0) + 1;
          if (at80 >= 0 && at115 < 0) toolCallsAfter80++;
        }
      }
      if (at80 < 0 && tokens >= 80_000) at80 = i;
      if (at115 < 0 && tokens >= 115_000) at115 = i;
    }
    const models = new Set(branch.filter((e: any) => e.type === "message" && e.message.role === "assistant").map((e: any) => `${e.message.provider}/${e.message.model}`));
    console.log(
      JSON.stringify({
        file,
        cwd: header?.cwd,
        entries: branch.length,
        firstCompaction,
        fillTokens: tokens,
        userTurns,
        at80,
        at115,
        toolCallsAfter80,
        tools,
        models: [...models],
      }),
    );
  } catch (error) {
    console.log(JSON.stringify({ file, error: String(error) }));
  }
}
