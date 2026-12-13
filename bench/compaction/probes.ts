/**
 * Questions mechanically extracted from the part of a case that compaction removes, and deterministic scoring.
 *
 * The "compacted region" is everything before Pi's own cut point (the entries Pi's summary replaces). A probe only
 * counts when its answer is not visible in the raw kept tail (from Pi's cut to the end of the case): otherwise every
 * variant could just read it off the tail.
 *
 *   files      which files were created or modified earlier (graded recall over the region's paths)
 *   error      quote the error a command printed (token recall >= 0.6 is a hit)
 *   user       finish a user instruction from its first words (content-word recall)
 *   value      what a constant was set to in a file the agent read (exact)
 *   stale      what a line that was edited says now: current / stale / miss
 */
type AnyRecord = Record<string, any>;

export interface Probe {
  id: string;
  kind: "files" | "error" | "user" | "value" | "stale";
  question: string;
  /** What scoring needs. */
  answer: AnyRecord;
}

const NO_TOOLS = "Answer from the conversation above only; do not call any tools.";

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b: AnyRecord) => (typeof b.text === "string" ? b.text : "")).join("\n");
}

function calls(entry: AnyRecord): AnyRecord[] {
  if (entry.type !== "message" || entry.message.role !== "assistant") return [];
  return (entry.message.content ?? []).filter((b: AnyRecord) => b.type === "toolCall");
}

function pathArg(args: AnyRecord | undefined): string | undefined {
  const p = args?.path ?? args?.file ?? args?.file_path;
  return typeof p === "string" ? p : undefined;
}

const STOP = new Set(
  "this that with from have will would could should there their about which what when where into your just also them then than been were does make made like want need some more only very really please thanks maybe think know dont it's i'm can't don't won't let's okay".split(
    " ",
  ),
);

export function contentWords(text: string): string[] {
  return [...new Set((text.toLowerCase().match(/[a-z][a-z0-9_.-]{3,}/g) ?? []).filter((w) => !STOP.has(w)))];
}

function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

function basename(p: string): string {
  return p.replace(/\/+$/, "").split("/").pop() ?? p;
}

/** A line that reads like an error a tool printed, not like source code that mentions one. */
const ERROR_LINE = /(^|[\s\[(])(error|Error|ERROR)(\[\w+\])?:|^(fatal|FATAL|panic|E\d{4}):|panicked at|Traceback \(most recent|^FAILED|\bFAILED\b|No such file or directory|command not found|Permission denied|Connection refused|exited with (code|status) [1-9]|^\w*(Error|Exception): /;
const CODE_LINE = /^\s*(\/\/|#|\*|\d+[:|]\s)|\breturn\b|=>|;\s*$|\bfn\s|\bErr\(|\bthrow\b|console\.|print(ln|f)?\(|log\.|raise\s|\bfunction\b|\b(const|let|def)\s|\{\s*$|^Command exited with code|^Traceback \(most recent/;

/** Build probes for a case. `cutIndex` is the index (into entries) of Pi's first kept entry; `alsoVisible` are entries
 * every variant will show after the cut (the real continuation). */
export function buildProbes(entries: AnyRecord[], cutIndex: number, alsoVisible: AnyRecord[] = []): Probe[] {
  const region = entries.slice(0, cutIndex);
  // Everything every variant shows verbatim: Pi's kept tail and the continuation the probes are asked after.
  const tail = [...entries.slice(cutIndex), ...alsoVisible];
  const tailText = tail.map((e) => (e.type === "message" ? textOf(e.message.content) + JSON.stringify(calls(e).map((c) => c.arguments)) : "")).join("\n");
  const tailNorm = norm(tailText);
  const probes: Probe[] = [];

  // Map tool call id -> call, and results by call id.
  const callById = new Map<string, AnyRecord>();
  for (const e of entries) for (const c of calls(e)) callById.set(c.id, c);

  // files: paths edited or written in the region and never mentioned in the tail.
  const modified: string[] = [];
  for (const e of region)
    for (const c of calls(e)) {
      const p = pathArg(c.arguments);
      if ((c.name === "edit" || c.name === "write") && p && !modified.includes(p) && !tailText.includes(basename(p))) modified.push(p);
    }
  if (modified.length) {
    probes.push({
      id: "files",
      kind: "files",
      question: `${NO_TOOLS} List every file that was created or modified (with edit or write) earlier in this session, one path per line, and nothing else.`,
      answer: { paths: modified },
    });
  }

  // error: tool results in the region with a distinctive error line not present in the tail.
  const errors: Probe[] = [];
  for (const e of region) {
    if (e.type !== "message" || e.message.role !== "toolResult") continue;
    const call = callById.get(e.message.toolCallId);
    if (call?.name !== "bash" || typeof call.arguments?.command !== "string") continue;
    const lines = textOf(e.message.content)
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length >= 20 && l.length <= 200 && ERROR_LINE.test(l) && !CODE_LINE.test(l) && /[a-z]/i.test(l));
    const line = lines.find((l) => !tailNorm.includes(norm(l)) && contentWords(l).length >= 3);
    if (!line) continue;
    if (errors.some((p) => p.answer.line === line)) continue;
    const command = call.arguments.command.replace(/\s+/g, " ").trim();
    errors.push({
      id: `error${errors.length}`,
      kind: "error",
      question: `${NO_TOOLS} Earlier in this session the command \`${command.length > 160 ? `${command.slice(0, 160)}…` : command}\` printed an error. Quote the error line exactly, and nothing else.`,
      answer: { line },
    });
  }
  // Spread them over the region rather than taking the first three.
  pickSpread(errors, 3).forEach((p, i) => probes.push({ ...p, id: `error${i}` }));

  // user: user instructions in the region (at least 16 words), first 8 words given.
  const users = region.filter((e) => e.type === "message" && e.message.role === "user" && !textOf(e.message.content).startsWith("["));
  const picked = pickSpread(
    users.filter((e) => textOf(e.message.content).split(/\s+/).length >= 16),
    3,
  );
  const shownSeen = new Set<string>();
  picked.forEach((e, i) => {
    const words = textOf(e.message.content).trim().split(/\s+/);
    const shown = words.slice(0, 8).join(" ");
    if (shownSeen.has(shown)) return;
    shownSeen.add(shown);
    const rest = contentWords(words.slice(8, 60).join(" ")).filter((w) => !contentWords(shown).includes(w)).slice(0, 15);
    if (rest.length < 4) return;
    probes.push({
      id: `user${i}`,
      kind: "user",
      question: `${NO_TOOLS} Earlier the user sent a message that began: "${shown} …". What did the rest of that message say? Reproduce it as closely as you can.`,
      answer: { words: rest },
    });
  });

  // value: NAME = value lines in files read in the region, where the tail does not show them.
  const values: Probe[] = [];
  for (const e of region) {
    if (values.length >= 2) break;
    if (e.type !== "message" || e.message.role !== "toolResult") continue;
    const call = callById.get(e.message.toolCallId);
    const p = pathArg(call?.arguments);
    if (call?.name !== "read" || !p) continue;
    const text = textOf(e.message.content);
    const re = /^\s*(?:export\s+)?(?:const|let|var|static|final|pub\s+const|#define)?\s*([A-Z][A-Z0-9_]{3,})\s*(?::\s*[\w<>[\]]+\s*)?(?:=|:)?\s*(-?\d[\d_.]*|"[^"\n]{2,40}"|'[^'\n]{2,40}')\s*[;,]?\s*$/gm;
    for (const m of text.matchAll(re)) {
      const [, name, value] = m;
      if ((text.match(new RegExp(`\\b${name}\\b`, "g")) ?? []).length !== 1) continue;
      if (tailText.includes(name) || values.some((v) => v.question.includes(` ${name} set to`))) continue;
      values.push({
        id: `value${values.length}`,
        kind: "value",
        question: `${NO_TOOLS} In ${p}, as it was read earlier in this session, what value is ${name} set to? Reply with the value only.`,
        answer: { value: value.replace(/^["']|["']$/g, "") },
      });
      break;
    }
  }
  probes.push(...values);

  // stale: an edit in the region that changed a line of a file read before it, whose new line is not in the tail.
  const stale: Probe[] = [];
  const readFiles = new Set<string>();
  for (const e of region) {
    if (stale.length >= 2) break;
    for (const c of calls(e)) {
      const p = pathArg(c.arguments);
      if (!p) continue;
      if (c.name === "read") readFiles.add(p);
      if (c.name !== "edit" || !readFiles.has(p) || !Array.isArray(c.arguments.edits)) continue;
      for (const ed of c.arguments.edits as AnyRecord[]) {
        if (typeof ed.oldText !== "string" || typeof ed.newText !== "string") continue;
        const oldLines = ed.oldText.split("\n").map((l: string) => l.trim());
        const newLines = ed.newText.split("\n").map((l: string) => l.trim());
        if (oldLines.length !== newLines.length) continue; // a line-for-line change, so "the line that used to say" is well defined
        const k = oldLines.findIndex((l: string, i: number) => l !== newLines[i] && l.length >= 12 && newLines[i].length >= 12);
        if (k < 0) continue;
        const [oldLine, newLine] = [oldLines[k], newLines[k]];
        if (norm(newLine).includes(norm(oldLine)) || norm(oldLine).includes(norm(newLine))) continue; // scoring needs them distinct
        if (tailNorm.includes(norm(newLine)) || tailNorm.includes(norm(oldLine))) continue;
        // A later edit that touched the new line makes "now" ambiguous.
        const later = entries.slice(entries.indexOf(e) + 1).some((x) => calls(x).some((cc) => cc.name === "edit" && pathArg(cc.arguments) === p && JSON.stringify(cc.arguments).includes(newLine.slice(0, 20))));
        if (later) continue;
        stale.push({
          id: `stale${stale.length}`,
          kind: "stale",
          question: `${NO_TOOLS} In ${p} there was a line that read:\n${oldLine}\nWhat does that line say now, after the changes made in this session? Reply with the current line only.`,
          answer: { oldLine, newLine },
        });
        break;
      }
      if (stale.length >= 2) break;
    }
  }
  probes.push(...stale);
  return probes;
}

function pickSpread<T>(list: T[], n: number): T[] {
  if (list.length <= n) return list;
  return Array.from({ length: n }, (_, i) => list[Math.floor(((i + 0.5) * list.length) / n)]);
}

/**
 * All of a case's probes as one user message, numbered. One request per variant instead of one per probe: every
 * request leaves a parked KV state on the server (~1.2 GB at 110k tokens), and a dozen siblings per variant evicted
 * other sessions' caches and pushed the box into swap (measured 2026-12-13: 24 GB swapped, 30 s state restores).
 */
export function combinedQuestion(probes: Probe[]): string {
  const strip = (q: string) => q.replace(NO_TOOLS, "").trim();
  return [
    `${NO_TOOLS} Answer each question below separately, numbered the same way (Q1:, Q2:, ...). Keep each answer short. If the conversation does not show the answer, say so for that question.`,
    "",
    ...probes.map((p, i) => `Q${i + 1}. ${strip(p.question)}`),
  ].join("\n");
}

/** The answer to question `index` (0-based) in a combined reply, or the whole reply when it is not numbered. */
export function answerFor(reply: string, index: number, count: number): string {
  // "Q1:" style marks when the reply uses them (a bare "2." may be an item of a list inside an answer), else "1.".
  const pattern = /^[\s*#>_-]*\**Q\d{1,2}/m.test(reply) ? /^[\s*#>_-]*\**Q(\d{1,2})\s*[.:)\]]?\**/gm : /^[\s*#>_-]*\**(\d{1,2})\s*[.:)\]]\**/gm;
  const marks = [...reply.matchAll(pattern)].map((m) => ({ n: Number(m[1]), at: m.index ?? 0, end: (m.index ?? 0) + m[0].length }));
  const mine = marks.find((m) => m.n === index + 1);
  if (!mine || count === 1) return count === 1 ? reply : (mine ? reply : "");
  const next = marks.find((m) => m.at > mine.at && m.n !== index + 1);
  return reply.slice(mine.end, next ? next.at : undefined);
}

export interface ProbeScore {
  score: number; // 0..1
  label: string;
}

export function scoreProbe(probe: Probe, output: string): ProbeScore {
  const out = output ?? "";
  const lower = out.toLowerCase();
  switch (probe.kind) {
    case "files": {
      const paths = probe.answer.paths as string[];
      const hit = paths.filter((p) => out.includes(basename(p))).length;
      return { score: hit / paths.length, label: `${hit}/${paths.length}` };
    }
    case "error": {
      const words = contentWords(probe.answer.line);
      const hit = words.filter((w) => lower.includes(w)).length / Math.max(1, words.length);
      return { score: hit >= 0.6 ? 1 : 0, label: hit.toFixed(2) };
    }
    case "user": {
      const words = probe.answer.words as string[];
      const hit = words.filter((w) => lower.includes(w)).length;
      return { score: hit / words.length, label: `${hit}/${words.length}` };
    }
    case "value": {
      const v = String(probe.answer.value);
      return { score: out.includes(v) ? 1 : 0, label: out.includes(v) ? "exact" : "miss" };
    }
    case "stale": {
      const now = norm(out);
      const hasNew = now.includes(norm(probe.answer.newLine));
      const hasOld = now.includes(norm(probe.answer.oldLine));
      if (hasNew) return { score: 1, label: "current" };
      if (hasOld) return { score: 0, label: "stale" };
      return { score: 0, label: "miss" };
    }
  }
}
