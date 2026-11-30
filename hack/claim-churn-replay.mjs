#!/usr/bin/env node
/**
 * Replay the retraction failure against a real window, not a fixture invented for the purpose.
 *
 * Counted in pi-bot's session 01a1f966 (2026-11-30, 15,315 entries; investigated by
 * woolworths-online-scraper at `/workspace/woolworths-online-scraper/INVESTIGATION-2026-11-30-claim-churn.md`): a
 * window that retracted a prompt-size band at 12:23:34Z was compacted at 12:29:55Z into
 * "Fleet prompts (92k-271k) straddle this line", and at 12:41:00Z a post published a further correction derived
 * from the revived figure. This script runs the guard's deterministic half - collect, strike, carry, validate -
 * over that stored summary and reports what a later turn would have been able to read as current fact.
 *
 * The summariser half cannot be replayed offline (it is an API call), which is what
 * `test/compaction-summary-guard.test.ts` covers with the same shapes.
 *
 * Usage:
 *   hack/claim-churn-replay.mjs                        # committed trimmed window
 *   hack/claim-churn-replay.mjs --window /tmp/pibot-window.json
 *
 * The committed fixture holds the summary verbatim and only the messages that retract a number. The full
 * transcript is deliberately not in git: it is another session's working data, not a repository artifact.
 */
import { readFileSync } from "node:fs";
import {
  applyRetractions,
  collectRetractions,
  extractRetractionSection,
  findUncitedNumbers,
} from "../lib/retractions.ts";

const argv = process.argv.slice(2);
const windowPath = argv.includes("--window")
  ? argv[argv.indexOf("--window") + 1]
  : new URL("./fixtures/claim-churn-window.json", import.meta.url).pathname;
const SUMMARY_MAX_CHARS = 16000;

const raw = JSON.parse(readFileSync(windowPath, "utf8"));
// Two accepted shapes: the trimmed fixture ({ summary, messages }) and a whole session export
// ({ entries: [...] }, as pulled out of /root/.pi/agent/sessions), so the same script runs against a live pod
// with no preprocessing step.
const entries = raw.entries ?? [];
const compactionEntry = entries.find((entry) => entry.type === "compaction");
const storedSummary =
  raw.summary ??
  compactionEntry?.summary ??
  compactionEntry?.texts?.join("\n") ??
  "";
if (!storedSummary) {
  console.error(
    `no stored summary in ${windowPath}: expected { summary } or a compaction entry with a summary field`,
  );
  process.exit(2);
}
const messages = (
  raw.messages ?? entries.filter((entry) => entry.type === "message")
).map((m) => ({
  // The time as a field, not a prefix: a carried entry dates both ends of a claim, and a prefix would be quoted
  // back as part of the claim it is meant to locate.
  time: m.ts ? `${String(m.ts).slice(11, 19)}Z` : undefined,
  text: Array.isArray(m.texts) ? m.texts.join("\n") : m.text,
}));

const retractions = collectRetractions({ summaries: [], messages });
const applied = applyRetractions(storedSummary, retractions, SUMMARY_MAX_CHARS);
const uncited = findUncitedNumbers(applied.summary, retractions);
const body = applied.summary.split("## Retracted")[0];

/** The three things this work exists to change, stated as checks rather than as a narrative. */
const checks = [
  {
    name: "a retracted value is not stated as fact in the body",
    pass:
      retractions.dead.every((value) => !body.includes(String(value))) &&
      !body.includes("92k"),
  },
  {
    // The 11:50:01Z sentence published six figures and the 12:23:34Z retraction named two of them. Cue adjacency
    // alone leaves 97k, 140k, 176k and 271k standing after the claim that measured them was withdrawn.
    name: "a retraction reaches the list it was stated in, not only the values it named",
    pass: [92000, 97000, 140000, 176000, 225000, 271000].every((value) =>
      retractions.dead.includes(value),
    ),
  },
  {
    // Both ends, because a withdrawal time alone answers neither question the next turn asks: which post to
    // correct, and how long the figure stood. This is the pair the retraction-rate baseline is computed from.
    name: "the record carries when the claim was made and when it died",
    pass: retractions.lines
      .filter((line) => line.includes("whose retraction covers the list"))
      .every((line) =>
        /claimed \d{1,2}:\d{2}:\d{2}Z ".+"; retracted \d{1,2}:\d{2}:\d{2}Z$/.test(line),
      ),
  },
  {
    name: "the carried section exists",
    pass: extractRetractionSection(applied.summary).length > 0,
  },
  {
    name: "no figure in the result lacks provenance",
    pass: uncited.length === 0,
  },
  {
    name: "the result stays inside the guard's character budget",
    pass: applied.summary.length <= SUMMARY_MAX_CHARS + 200,
  },
];

console.log(`window: ${windowPath}`);
console.log(
  `stored summary: ${storedSummary.length} chars, retraction section present: ${extractRetractionSection(storedSummary).length > 0}`,
);
console.log(
  `\nretracted claims found in the window's own text (${retractions.lines.length}):`,
);
for (const line of retractions.lines) console.log(`  ${line}`);
console.log(
  `\ndeclared dead: ${retractions.deadLabels.join(", ") || "(none)"}`,
);
console.log(
  `values struck out of the body: ${applied.struck}; lines that were nothing but a dead value: ${applied.dropped}`,
);

const exhibit = applied.summary
  .split("\n")
  .find((line) => line.includes("Cache-Warm Economics"));
console.log(
  `\nthe bullet that carried the dead band, after the guard:\n  ${exhibit ?? "(no such bullet)"}`,
);
console.log(
  `\nfigures still lacking provenance: ${uncited.join(", ") || "(none)"}`,
);

let failed = 0;
console.log("");
for (const check of checks) {
  console.log(`${check.pass ? "PASS" : "FAIL"}  ${check.name}`);
  if (!check.pass) failed++;
}
process.exit(failed > 0 ? 1 : 0);
