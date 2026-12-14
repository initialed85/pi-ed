/**
 * Deterministic context prep: shrink a conversation without a model call.
 *
 * Most of a long coding session's context is tool output the agent has already acted on: files it read and then
 * edited or re-read, test runs it re-ran, logs it grepped. This keeps what the conversation *is* (every user turn,
 * every assistant text and every tool call, with its arguments) and stubs what it *saw* once that is old or
 * superseded:
 *
 * 1. Reasoning blocks before the last user turn are dropped. Qwen-style chat templates strip them from the rendered
 *    prompt anyway, so this only makes the estimate honest; the prompt the model sees does not change.
 * 2. A `read` result is superseded by a later `read` of the same file (whole file, or the same range) or a `write` to
 *    it, and optionally by a later `edit` of it. A `bash` result is superseded by a later run of the same command.
 *    Superseded results are stubbed wherever they are: the newer copy is in the context.
 * 3. Tool results older than `keepRecentTokens` (counted back from the end) are stubbed. The stub names the call and
 *    keeps the last few lines of the output, which is where errors and test totals usually are.
 * 4. With `budgetTokens`, the recency window shrinks until the result fits; then the content of old `write` calls and
 *    big old `edit` texts is cut to its first lines; then the oldest messages after the first user turn are dropped
 *    (a summariser can take that part instead - see the bench's prep-then-summarise variant).
 *
 * Pure and deterministic: the same messages and options give the same output, byte for byte, which is what lets a
 * compactor prefill the result and hand its KV state over without generating anything.
 */

export interface TextBlock {
  type: "text";
  text: string;
}
export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  [key: string]: unknown;
}
export interface ToolCallBlock {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  [key: string]: unknown;
}
export type Block = TextBlock | ThinkingBlock | ToolCallBlock | { type: string; [key: string]: unknown };

export interface UserMessage {
  role: "user";
  content: string | Block[];
  [key: string]: unknown;
}
export interface AssistantMessage {
  role: "assistant";
  content: Block[];
  [key: string]: unknown;
}
export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: Block[];
  isError?: boolean;
  [key: string]: unknown;
}
export type Message = UserMessage | AssistantMessage | ToolResultMessage;

export interface PrepOptions {
  /** Tool results whose end is within this many tokens of the end of the conversation are kept verbatim. */
  keepRecentTokens: number;
  /** Shrink until the whole conversation is estimated at or under this many tokens. */
  budgetTokens?: number;
  /** Stub a `read` that a later `edit` of the same file made partly stale (a later read or write always supersedes). */
  supersedeReadsOnEdit?: boolean;
  /** Stub a `bash` result when the same command ran again later. */
  collapseRepeatedCommands?: boolean;
  /** Drop reasoning blocks before the last user turn. */
  dropOldThinking?: boolean;
  /** Lines of an elided output kept at the end of its stub. */
  stubTailLines?: number;
  /** Outputs at or under this many tokens are never stubbed: the stub would be as big. */
  minElideTokens?: number;
  /** Token estimate for one message. Default: Pi's chars/4 heuristic. */
  estimate?: (message: Message) => number;
  /**
   * Messages that overlap the last this-many tokens are never changed, superseded or not, and a budget never shrinks
   * the recency window below it. For a live session, where the tail is what the model is working on right now.
   */
  protectRecentTokens?: number;
  /** Indices of tool results that are never stubbed (a live session's already-edited entries). */
  frozen?: ReadonlySet<number>;
  /** Step 3 of a budget: cut big arguments of old write/edit calls. Default true. */
  shrinkArgs?: boolean;
  /** Step 4 of a budget: drop the oldest messages after the first user turn. Default true. */
  dropMessages?: boolean;
}

export interface PrepStats {
  tokensBefore: number;
  tokensAfter: number;
  /** The recency window finally used (smaller than asked when a budget forced it). */
  keepRecentTokens: number;
  thinkingDropped: number;
  superseded: number;
  repeated: number;
  elided: number;
  argsShrunk: number;
  messagesDropped: number;
}

export interface PrepResult {
  messages: Message[];
  /** For each output message, the index of the input message it came from; -1 for the dropped-messages marker. */
  sources: number[];
  stats: PrepStats;
  /** The tool results that were stubbed, by input index, and why. */
  stubbed: Array<{ index: number; reason: string }>;
}

export const DEFAULT_PREP_OPTIONS = {
  supersedeReadsOnEdit: false,
  collapseRepeatedCommands: true,
  dropOldThinking: true,
  stubTailLines: 2,
  minElideTokens: 48,
} as const;

/** Pi's heuristic (`estimateTokens` in Pi's compaction): characters / 4, tool calls as name plus JSON arguments. */
export function estimateMessageTokens(message: Message): number {
  let chars = 0;
  if (typeof message.content === "string") chars = message.content.length;
  else
    for (const block of message.content) {
      if (block.type === "text") chars += (block as TextBlock).text.length;
      else if (block.type === "thinking") chars += (block as ThinkingBlock).thinking.length;
      else if (block.type === "toolCall") chars += (block as ToolCallBlock).name.length + JSON.stringify((block as ToolCallBlock).arguments ?? {}).length;
      else if (block.type === "image") chars += 4800;
    }
  return Math.ceil(chars / 4);
}

interface CallInfo {
  name: string;
  args: Record<string, unknown>;
  /** Index of the assistant message holding the call. */
  at: number;
}

function pathOf(args: Record<string, unknown>): string | undefined {
  const value = args.path ?? args.file ?? args.file_path;
  return typeof value === "string" ? value : undefined;
}

/** Whitespace-normalised command, so `npm test` and `npm  test ` count as the same run. */
export function normaliseCommand(command: string): string {
  return command.replace(/\s+/g, " ").trim();
}

function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((b) => b.type === "text")
    .map((b) => (b as TextBlock).text)
    .join("\n");
}

function clip(line: string, max: number): string {
  return line.length <= max ? line : `${line.slice(0, max)}…`;
}

function describeCall(call: CallInfo | undefined, toolName: string): string {
  if (!call) return toolName;
  const path = pathOf(call.args);
  if (call.name === "bash" && typeof call.args.command === "string") return `bash \`${clip(normaliseCommand(call.args.command), 160)}\``;
  if (path) {
    const range = call.name === "read" && (call.args.offset !== undefined || call.args.limit !== undefined) ? ` (offset ${call.args.offset ?? 1}, limit ${call.args.limit ?? "-"})` : "";
    return `${call.name} ${path}${range}`;
  }
  return call.name;
}

/** The stub a tool result is replaced with. */
export function stubFor(result: ToolResultMessage, call: CallInfo | undefined, reason: string, tailLines: number): string {
  const text = textOf(result);
  const lines = text.split("\n");
  const head = `[${reason}: ${describeCall(call, result.toolName)}${result.isError ? " (error)" : ""}; ${lines.length} lines, ${text.length} chars]`;
  if (tailLines <= 0 || call?.name === "read" || reason.startsWith("superseded")) return head;
  const tail = lines
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "")
    .slice(-tailLines)
    .map((l) => clip(l, 200));
  return tail.length ? `${head}\n…\n${tail.join("\n")}` : head;
}

function withText<T extends Message>(message: T, text: string): T {
  return { ...message, content: [{ type: "text", text }] } as T;
}

interface Plan {
  /** Index -> stub reason, for tool results. */
  reasons: Map<number, string>;
}

function indexCalls(messages: readonly Message[]): Map<string, CallInfo> {
  const calls = new Map<string, CallInfo>();
  messages.forEach((m, at) => {
    if (m.role !== "assistant") return;
    for (const b of m.content) if (b.type === "toolCall") calls.set((b as ToolCallBlock).id, { name: (b as ToolCallBlock).name, args: (b as ToolCallBlock).arguments ?? {}, at });
  });
  return calls;
}

/** Which tool results are superseded by later ones, independent of any window. */
function supersessions(messages: readonly Message[], calls: Map<string, CallInfo>, options: Required<Pick<PrepOptions, "supersedeReadsOnEdit" | "collapseRepeatedCommands">>): Map<number, string> {
  const reasons = new Map<number, string>();
  // Walk backwards, remembering what later calls covered.
  const laterWholeRead = new Set<string>();
  const laterRangeRead = new Set<string>();
  const laterWrite = new Set<string>();
  const laterEdit = new Set<string>();
  const laterCommand = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "toolResult") continue;
    const call = calls.get(m.toolCallId);
    if (!call) continue;
    const path = pathOf(call.args);
    if (call.name === "read" && path) {
      const ranged = call.args.offset !== undefined || call.args.limit !== undefined;
      const rangeKey = `${path}\u0000${call.args.offset ?? ""}\u0000${call.args.limit ?? ""}`;
      if (!m.isError) {
        if (laterWrite.has(path) || laterWholeRead.has(path) || laterRangeRead.has(rangeKey)) reasons.set(i, "superseded by a later read or write of the same file");
        else if (options.supersedeReadsOnEdit && laterEdit.has(path)) reasons.set(i, "superseded: the file was edited later");
        if (ranged) laterRangeRead.add(rangeKey);
        else laterWholeRead.add(path);
      }
    } else if (call.name === "write" && path && !m.isError) laterWrite.add(path);
    else if (call.name === "edit" && path && !m.isError) laterEdit.add(path);
    else if (call.name === "bash" && typeof call.args.command === "string" && options.collapseRepeatedCommands) {
      const key = normaliseCommand(call.args.command);
      if (laterCommand.has(key)) reasons.set(i, "superseded by a later run of the same command");
      laterCommand.add(key);
    }
  }
  return reasons;
}

function lastUserIndex(messages: readonly Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") return i;
  return -1;
}

function applyPlan(messages: readonly Message[], calls: Map<string, CallInfo>, plan: Plan, tailLines: number): Message[] {
  return messages.map((m, i) => {
    const reason = plan.reasons.get(i);
    if (!reason || m.role !== "toolResult") return m;
    return withText(m, stubFor(m, calls.get(m.toolCallId), reason, tailLines));
  });
}

const SHRINK_CHARS = 600;

function shrinkArgs(message: AssistantMessage): { message: AssistantMessage; shrunk: number } {
  let shrunk = 0;
  const content = message.content.map((b) => {
    if (b.type !== "toolCall") return b;
    const call = b as ToolCallBlock;
    const args = call.arguments ?? {};
    if (call.name === "write" && typeof args.content === "string" && args.content.length > SHRINK_CHARS) {
      shrunk++;
      const lines = args.content.split("\n");
      return { ...call, arguments: { ...args, content: `${lines.slice(0, 3).join("\n")}\n[... ${lines.length - 3} more lines, ${args.content.length} chars written in full here; elided]` } };
    }
    if (call.name === "edit" && Array.isArray(args.edits)) {
      let changed = false;
      const edits = (args.edits as Array<Record<string, unknown>>).map((e) => {
        const out: Record<string, unknown> = { ...e };
        for (const key of ["oldText", "newText"]) {
          const v = e[key];
          if (typeof v === "string" && v.length > SHRINK_CHARS) {
            changed = true;
            out[key] = `${v.slice(0, 200)}\n[... ${v.length} chars; elided]`;
          }
        }
        return out;
      });
      if (changed) {
        shrunk++;
        return { ...call, arguments: { ...args, edits } };
      }
    }
    return b;
  });
  return { message: { ...message, content }, shrunk };
}

/**
 * Shrink `messages` deterministically. See the module comment for what is kept and in what order things go.
 */
export function prepContext(input: readonly Message[], options: PrepOptions): PrepResult {
  const o = { ...DEFAULT_PREP_OPTIONS, ...options };
  const estimate = options.estimate ?? estimateMessageTokens;
  const tokensBefore = input.reduce((sum, m) => sum + estimate(m), 0);
  const stats: PrepStats = { tokensBefore, tokensAfter: tokensBefore, keepRecentTokens: o.keepRecentTokens, thinkingDropped: 0, superseded: 0, repeated: 0, elided: 0, argsShrunk: 0, messagesDropped: 0 };

  // 1. Old reasoning.
  let messages: Message[] = [...input];
  if (o.dropOldThinking) {
    const lastUser = lastUserIndex(messages);
    messages = messages.map((m, i) => {
      if (m.role !== "assistant" || i >= lastUser) return m;
      const kept = m.content.filter((b) => b.type !== "thinking");
      if (kept.length === m.content.length) return m;
      stats.thinkingDropped += m.content.length - kept.length;
      return { ...m, content: kept };
    });
  }

  const calls = indexCalls(messages);
  const protect = Math.max(0, o.protectRecentTokens ?? 0);
  const superseded = supersessions(messages, calls, { supersedeReadsOnEdit: o.supersedeReadsOnEdit, collapseRepeatedCommands: o.collapseRepeatedCommands });
  const sizes = messages.map((m) => estimate(m));

  // Token distance from the end of the conversation to the end of each message.
  const fromEnd: number[] = new Array(messages.length);
  let acc = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    fromEnd[i] = acc;
    acc += sizes[i];
  }

  const planFor = (window: number): Plan => {
    const reasons = new Map<number, string>();
    messages.forEach((m, i) => {
      if (m.role !== "toolResult" || sizes[i] <= o.minElideTokens) return;
      if (fromEnd[i] < protect || o.frozen?.has(i)) return;
      const s = superseded.get(i);
      if (s) reasons.set(i, s);
      else if (fromEnd[i] + sizes[i] > window) reasons.set(i, "older tool output elided");
    });
    return { reasons };
  };

  const total = (list: readonly Message[]) => list.reduce((sum, m) => sum + estimate(m), 0);

  let sources = messages.map((_, i) => i);
  let window = Math.max(o.keepRecentTokens, protect);
  let plan = planFor(window);
  let out = applyPlan(messages, calls, plan, o.stubTailLines);
  let size = total(out);

  // 2. Budget: shrink the window (binary search on tokens; the output is monotone in the window).
  if (o.budgetTokens !== undefined && size > o.budgetTokens) {
    let lo = protect;
    let hi = window;
    let best: { window: number; out: Message[]; size: number; plan: Plan } | undefined;
    while (hi - lo > 256) {
      const mid = Math.floor((lo + hi) / 2);
      const p = planFor(mid);
      const candidate = applyPlan(messages, calls, p, o.stubTailLines);
      const s = total(candidate);
      if (s <= o.budgetTokens) {
        best = { window: mid, out: candidate, size: s, plan: p };
        lo = mid;
      } else hi = mid;
    }
    if (best) ({ window, out, size, plan } = best);
    else {
      window = protect;
      plan = planFor(protect);
      out = applyPlan(messages, calls, plan, o.stubTailLines);
      size = total(out);
    }
  }

  // 3. Still over: cut big arguments of old write/edit calls, oldest first, outside the (now minimal) window.
  if (o.shrinkArgs !== false && o.budgetTokens !== undefined && size > o.budgetTokens) {
    const fromEndOut: number[] = new Array(out.length);
    let a = 0;
    for (let i = out.length - 1; i >= 0; i--) {
      fromEndOut[i] = a;
      a += estimate(out[i]);
    }
    for (let i = 0; i < out.length && size > o.budgetTokens; i++) {
      const m = out[i];
      if (m.role !== "assistant" || fromEndOut[i] < Math.max(window, 4096)) continue;
      const before = estimate(m);
      const { message, shrunk } = shrinkArgs(m);
      if (!shrunk) continue;
      out[i] = message;
      stats.argsShrunk += shrunk;
      size += estimate(message) - before;
    }
  }

  // 4. Still over: drop the oldest messages after the first user turn, whole assistant turns at a time (an assistant
  // message together with its tool results), and say so where they were.
  if (o.dropMessages !== false && o.budgetTokens !== undefined && size > o.budgetTokens) {
    const first = out.findIndex((m) => m.role === "user");
    let end = first + 1;
    let dropped = 0;
    while (end < out.length - 1 && size > o.budgetTokens) {
      // Advance past one unit: a message, plus the tool results that answer it.
      const unitStart = end;
      end++;
      while (end < out.length && out[end].role === "toolResult") end++;
      for (let k = unitStart; k < end; k++) size -= estimate(out[k]);
      dropped += end - unitStart;
    }
    if (dropped > 0) {
      const marker: UserMessage = { role: "user", content: [{ type: "text", text: droppedMarker(dropped) }] };
      out = [...out.slice(0, first + 1), marker, ...out.slice(end)];
      sources = [...sources.slice(0, first + 1), -1, ...sources.slice(end)];
      size += estimate(marker);
      stats.messagesDropped = dropped;
    }
  }

  for (const reason of plan.reasons.values()) {
    if (reason.startsWith("superseded by a later run")) stats.repeated++;
    else if (reason.startsWith("superseded")) stats.superseded++;
    else stats.elided++;
  }
  stats.keepRecentTokens = window;
  stats.tokensAfter = total(out);
  const stubbed = [...plan.reasons.entries()].sort((a, b) => a[0] - b[0]).map(([index, reason]) => ({ index, reason }));
  return { messages: out, sources, stats, stubbed };
}

export function droppedMarker(count: number): string {
  return `[${count} earlier messages were removed to fit the context budget]`;
}

/** One Pi `context_edit`: replace an entry's content in the model's view, or (`null`) leave the entry out of it. */
export interface ContextEditDraft {
  targetId: string;
  replacement: { content: Block[] | string } | null;
}

/**
 * The same prep expressed as Pi `context_edit` entries over a branch's message entries, so it can be appended to a
 * session (`sessionManager.appendContextEdit(targetId, replacement)`) rather than held as a separate message list. Pi's
 * projection applies the edits, the session file keeps the originals, and the result is the same bytes every time.
 *
 * A dropped stretch cannot insert a marker message, so its first entry is replaced by the marker text and the rest are
 * left out; an assistant entry replaced that way loses its tool calls, and their results are among those left out.
 */
export function prepContextEdits(entries: ReadonlyArray<{ id: string; message: Message }>, options: PrepOptions): { edits: ContextEditDraft[]; stats: PrepStats } {
  const result = prepContext(
    entries.map((e) => e.message),
    options,
  );
  const kept = new Map<number, Message>();
  result.sources.forEach((source, i) => source >= 0 && kept.set(source, result.messages[i]));
  const markerAt = result.sources.indexOf(-1);
  const firstDropped = markerAt >= 0 ? result.sources[markerAt - 1] + 1 : -1;
  const edits: ContextEditDraft[] = [];
  entries.forEach((entry, i) => {
    const out = kept.get(i);
    if (out) {
      if (JSON.stringify(out.content) !== JSON.stringify(entry.message.content)) edits.push({ targetId: entry.id, replacement: { content: out.content } });
    } else if (i === firstDropped) edits.push({ targetId: entry.id, replacement: { content: [{ type: "text", text: droppedMarker(result.stats.messagesDropped) }] } });
    else edits.push({ targetId: entry.id, replacement: null });
  });
  return { edits, stats: result.stats };
}
