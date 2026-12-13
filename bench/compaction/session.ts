/** Session-file helpers shared by the survey, the case builder and the runner. */
import type { Pi } from "./pi.ts";

type AnyRecord = Record<string, any>;

/** The branch Pi would resume: from the last entry with an id back to the root, root first. */
export function branchOf(entries: AnyRecord[]): AnyRecord[] {
  const byId = new Map<string, AnyRecord>();
  let leaf: AnyRecord | undefined;
  for (const e of entries) {
    if (e.type === "session" || !e.id) continue;
    byId.set(e.id, e);
    leaf = e;
  }
  const path: AnyRecord[] = [];
  for (let e = leaf; e; e = e.parentId ? byId.get(e.parentId) : undefined) path.push(e);
  return path.reverse();
}

export function estimateTokensOf(pi: Pi, message: AnyRecord): number {
  return pi.compaction.estimateTokens(message) as number;
}

/** Context messages an entry contributes (messages, custom messages, branch summaries), as Pi projects them. */
export function messagesOf(pi: Pi, entry: AnyRecord): AnyRecord[] {
  return pi.agent.sessionEntryToContextMessages(entry) as AnyRecord[];
}
