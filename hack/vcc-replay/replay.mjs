#!/usr/bin/env node
/**
 * Replay a real compaction and score what the summary kept.
 *
 * The case is a session file from a live pod. Every `compaction` entry in it is a real moment where the context was
 * rewritten, and the entries that follow it are what the session actually went on to need. That makes an oracle we
 * do not have to invent: an identifier (file path, command, error string) that appears in the turns *after* a
 * compaction is a fact the post-compaction context had to carry. Three places can carry it - the kept tail (which
 * survives verbatim), the summary, or nowhere - and the last of those is a silent loss.
 *
 * Run the same branch through pi-vcc and through the summary that was actually stored, and compare. pi-vcc is pure
 * functions over entries, so this costs milliseconds and no model call.
 *
 *   node replay.mjs cases/mcbot.jsonl --all
 *   node replay.mjs cases/mcbot.jsonl --index 12
 *   node replay.mjs cases/mcbot.jsonl --index 12 --show   # the summary pi-vcc would write, in full
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";

const require = createRequire(import.meta.url);
const JITI = "/root/.pi/agent/install/releases/1.8.0/node_modules/jiti/lib/jiti.cjs";
const VCC = "/root/.pi/agent/npm/node_modules/@sting8k/pi-vcc/index.ts";

const { createJiti } = require(JITI);
// pi-vcc ships no node_modules of its own: pi resolves its peer deps from the install tree at load time. Standalone,
// that resolution starts at `/root/.pi/agent/npm/node_modules`, so the harness relies on the two symlinks there
// (`typebox`, `@earendil-works/pi-coding-agent`) rather than re-implementing pi's loader.
const jiti = createJiti(import.meta.url);
const vcc = jiti(VCC);

const path = process.argv[2];
const all = process.argv.includes("--all");
const onlyIndex = process.argv.includes("--index") ? Number(process.argv[process.argv.indexOf("--index") + 1]) : undefined;
// The score says how much survived; --show says whether what survived reads like a handover. Both matter, and the
// second one is the only way to answer "do pi-vcc's summaries read well" without compacting a live session.
const show = process.argv.includes("--show");
if (!path) {
  console.error("usage: node replay.mjs <session.jsonl> [--all|--index N]");
  process.exit(2);
}

const entries = readFileSync(path, "utf8")
  .split("\n")
  .filter((line) => line.trim())
  .map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return undefined;
    }
  })
  .filter(Boolean);

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => [part?.text, part?.thinking, part?.content, part?.output].filter((v) => typeof v === "string").join(" ").trim())
    .join("\n");
};

const messageText = (entry) => (entry?.type === "message" ? textOf(entry.message?.content) : "");

/** File ops the way pi-vcc's own section builder wants them: what the prefix read, what it wrote. */
function fileOpsOf(branch) {
  const read = new Set();
  const written = new Set();
  for (const entry of branch) {
    if (entry.type !== "message" || !Array.isArray(entry.message?.content)) continue;
    for (const part of entry.message.content) {
      const name = part?.name ?? part?.toolName;
      const args = part?.arguments ?? part?.input;
      if (!name || !args) continue;
      const file = args.path ?? args.file_path ?? args.file;
      if (typeof file !== "string") continue;
      if (name === "read") read.add(file);
      if (name === "write" || name === "edit") written.add(file);
    }
  }
  // pi's own `preparation.fileOps` carries Sets, and pi-vcc spreads them (`[...fileOps.read]`): the shape is the
  // contract, so this reproduces it rather than a friendlier object.
  return { read, written, edited: new Set() };
}

/** A pi-vcc-shaped fake: it only ever calls `on`, and this harness only ever emits one event. */
function fakePi() {
  const handlers = new Map();
  const api = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== handler));
    },
    emit(event, payload, ctx) {
      return Promise.all((handlers.get(event) ?? []).map((handler) => handler(payload, ctx)));
    },
    registerCommand() {},
    registerTool() {},
    registerShortcut() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    appendEntry() {},
    sendMessage() {},
    sendUserMessage() {},
    setFlag() {},
    events: { on() {}, emit() {} },
  };
  return api;
}

/**
 * Identifiers the post-compaction turns actually used: paths, commands and distinctive strings. Chosen so they are
 * greppable and stable, and so a summary *can* carry them if it tries (a path or a command verbatim costs a few tokens).
 */
function factsUsedAfter(entries, from, to) {
  const facts = new Set();
  for (const entry of entries.slice(from, to)) {
    if (entry.type !== "message") continue;
    const content = entry.message?.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        const args = part?.arguments ?? part?.input;
        if (!args) continue;
        const command = args.command ?? args.cmd;
        if (typeof command === "string") {
          for (const token of command.split(/\s+/)) if (/^[\w./-]{6,}$/.test(token) && /\//.test(token)) facts.add(token);
        }
        const file = args.path ?? args.file_path ?? args.file;
        if (typeof file === "string" && /\//.test(file)) facts.add(file);
      }
    }
    const text = messageText(entry);
    for (const match of text.matchAll(/[\w./-]*\/[\w./-]+\.(?:ts|tsx|js|mjs|py|go|yaml|yml|json|md|sql|sh)\b/g)) facts.add(match[0]);
  }
  return facts;
}

const contains = (haystack, needle) => haystack.includes(needle);

function score(summaryText, keptText, facts) {
  let inSummary = 0;
  let inKept = 0;
  const lost = [];
  for (const fact of facts) {
    const s = contains(summaryText, fact);
    const k = contains(keptText, fact);
    if (s) inSummary += 1;
    else if (k) inKept += 1;
    else lost.push(fact);
  }
  return { facts: facts.size, inSummary, inKept, lost };
}

const compactionIndices = entries.flatMap((entry, index) => (entry.type === "compaction" ? [index] : []));
// `--index N` is the Nth compaction in the session, not a line number: line numbers are useless when the answer is
// "run it again on compaction 12" and the file is 20k lines long.
const chosen =
  onlyIndex !== undefined
    ? compactionIndices.filter((_, ordinal) => ordinal === onlyIndex)
    : all
      ? compactionIndices
      : [compactionIndices.at(-1)];

for (const index of chosen) {
  const stored = entries[index];
  const branch = entries.slice(0, index);
  const nextCompaction = entries.findIndex((entry, i) => i > index && entry.type === "compaction");
  const futureEnd = nextCompaction < 0 ? entries.length : nextCompaction;
  // Each arm keeps its own tail, so each arm is scored against the tail it would actually have kept: comparing a
  // small tail against the other arm's large one would credit the summary with facts the tail was carrying.
  const keptTextFrom = (firstKeptEntryId) => {
    const from = branch.findIndex((entry) => entry.id === firstKeptEntryId);
    return (from >= 0 ? entries.slice(from, futureEnd) : entries.slice(index + 1, futureEnd)).map(messageText).join("\n");
  };
  const previousSummary = [...branch].reverse().find((entry) => entry.type === "compaction")?.summary;

  const tokensBefore = stored.tokensBefore ?? 0;
  const started = performance.now();
  let result;
  try {
    const pi = fakePi();
    vcc.default(pi);
    const [r] = await pi.emit(
      "session_before_compact",
      {
        preparation: { tokensBefore, previousSummary, fileOps: fileOpsOf(branch) },
        branchEntries: branch,
        customInstructions: undefined,
      },
      { sessionManager: undefined, model: { provider: "rooter" }, ui: undefined },
    );
    result = r;
  } catch (error) {
    result = { error: String(error?.stack ?? error).slice(0, 400) };
  }
  const ms = performance.now() - started;
  const produced = result?.compaction?.summary ?? "";
  if (show) {
    console.log(`\n===== pi-vcc summary for compaction ${index} (${produced.length} chars, ${ms.toFixed(0)} ms) =====\n`);
    console.log(produced || `(none: ${JSON.stringify(result).slice(0, 300)})`);
    console.log(`\n===== end =====\n`);
  }
  const storedSummary = stored.summary ?? "";
  const facts = factsUsedAfter(entries, index, futureEnd);
  const storedKept = keptTextFrom(stored.firstKeptEntryId);
  const vccKept = keptTextFrom(result?.compaction?.firstKeptEntryId);

  console.log(
    JSON.stringify(
      {
        at: stored.timestamp,
        tokensBefore,
        messagesInBranch: branch.filter((entry) => entry.type === "message").length,
        stored: {
          fromHook: stored.fromHook ?? undefined,
          chars: storedSummary.length,
          ms: undefined,
          firstKeptEntryId: stored.firstKeptEntryId,
          score: score(storedSummary, storedKept, facts),
        },
        vcc: {
          chars: produced.length,
          ms: Math.round(ms),
          firstKeptEntryId: result?.compaction?.firstKeptEntryId,
          sections: result?.compaction?.details?.sections,
          error: result?.error,
          score: score(produced, vccKept, facts),
        },
      },
      null,
      1,
    ),
  );
}
