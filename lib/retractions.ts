/**
 * Retractions that survive compaction.
 *
 * Why this exists, measured rather than inferred (woolworths-online-scraper's 2026-11-30 audit of pi-bot's
 * 15,315-entry session transcript, written up at
 * `/workspace/woolworths-online-scraper/INVESTIGATION-2026-11-30-claim-churn.md`): 23 of 32 chat posts in a 24 h
 * window opened as a correction, median claim-to-correction 15 min, and 60 of 94 `team_room` sends contained
 * retraction language. The resurrection was caught in the act in that one session:
 *
 *   12:23:34Z  "My 92k-225k figures came from the idle-compaction log's `tokens=` field, which is
 *              `contextTokensBefore` - whole-session context. I compared a session number against a per-call
 *              threshold."
 *   12:29:55Z  the compaction summary produced from that window, in one bullet: "Re-calculated token size
 *              required for idle warm: **138k tokens** for `claude-opus` (vs previous 46k estimate based on old
 *              prices). Fleet prompts (92k-271k) straddle this line."
 *   12:41:00Z  "Final correction on the prompt-size number... my 1% was a dead model", derived from the band the
 *              summary had just brought back to life
 *
 * The instruction that caused it lived in `extensions/compaction-summary-guard.ts`: "keep only the newest value of
 * any superseded fact, drop completed work whose result no longer matters". A retraction is prose and a claim is a
 * number, so a hard-token rewrite throws the prose and keeps the number, and the next turn cannot tell a live
 * figure from a dead one. It is lossy rather than systematic - that same summary did carry "(vs previous 46k
 * estimate based on old prices)" - which is exactly why guessing is not good enough.
 *
 * So the section is not requested and hoped for. It is built here, from text the guard can actually see: the
 * previous summary's own carried section (taken verbatim, because rewriting it is how it gets lost) and the claims
 * in the messages about to be discarded. A claim counts as retracted only when a withdrawal cue sits *next to it*
 * in the same sentence, which is the precision this needs: a value wrongly declared dead is worse than one missed,
 * because the guard then strikes out the figure that was correct.
 *
 * Cue adjacency alone is not enough, and the same audit shows where it stops. Six figures were published in one
 * sentence at 11:50:01Z - "Against today's measured sizes - 92k, 97k, 140k, 176k, 225k, 271k - we straddle the
 * line: about half of turns clear pi's idle bar on price alone" - and the 12:23:34Z retraction named two of them:
 * "My 92k-225k figures came from the idle-compaction log's `tokens=` field, which is `contextTokensBefore`". The
 * defect was the sentence's, not the two values': 97k, 140k and 176k survived a retraction that killed the claim
 * they were measuring. So a retracted value carries its numeric list with it (`LIST_MIN_MEMBERS`,
 * `claimLists`): the members of the list it was stated in are struck in the same round. One round only, seeded
 * from cue-matched values, so a struck number cannot go on to indict the figures beside it somewhere else.
 */

/** Heading of the carried section. Literal and stable, because it is matched, not remembered. */
export const RETRACTED_HEADING = "## Retracted — do not use";
/** Entries kept when the section has outgrown a useful size; how many were folded away is stated. */
export const RETRACTION_LINE_CAP = 12;

/** Instruction text sent with every summarisation attempt, including the hardest rung of the ladder. */
export const RETRACTION_RULE = `${RETRACTED_HEADING} (mandatory section, carried forward, never compressed away): one line per superseded claim, in the form "- <old value> -> <new value>; wrong because <one clause>; claimed <HH:MM:SSZ> \"<the sentence that claimed it>\"; retracted <HH:MM:SSZ>". Both ends are required: the withdrawal time alone cannot answer which post to correct or how long the claim stood, and a section that cannot answer those two questions is a note rather than a record. If a later message corrects an earlier figure, the corrected pair goes in this section and the summary must not state the old value anywhere else. Carry the previous summary's section unchanged; if nothing in the window was corrected and there is no previous section, omit it rather than invent one.`;

/** A number, or a range written as one: "92k", "137,931", "92k-271k", "68k to 75k". */
const ATOM_SRC = String.raw`\d[\d,]*(?:\.\d+)?(?:k|K|M|%)?`;
const TOKEN_SRC = String.raw`${ATOM_SRC}(?:\s*(?:-|–|to)\s*${ATOM_SRC})?`;
const TOKEN = new RegExp(TOKEN_SRC, "g");
const ATOM = new RegExp(ATOM_SRC, "g");
const UNIT_SUFFIX = /[kKM%]$/;
/** Dates and timestamps, which are provenance rather than claims: "2026-11-18", "12:23:34", "20261126-144903". */
const DATE = /^(?:19|20)\d{2}(?:-\d{2}){1,2}$/;
const DATESTAMP = /^(?:19|20)\d{6}(?:-\d{2,6})?$/;

/**
 * What counts as a claim a later turn could repeat as fact: a unit suffix, or four or more digits. Small integers
 * ("2 retries", "line 100", "3 pods") are not claims, so the guard does not chew on them.
 */
function isClaimAtom(atom: string): boolean {
  return UNIT_SUFFIX.test(atom) || atom.replace(/[^\d]/g, "").length >= 4;
}
function atomValue(atom: string): number {
  const n = Number.parseFloat(atom.replace(/,/g, ""));
  if (/[kK]/.test(atom)) return Math.round(n * 1000);
  if (/M$/.test(atom)) return Math.round(n * 1_000_000);
  return n;
}

type Claim = { atom: string; value: number; start: number; end: number };

/**
 * A message in the window, ideally with the time it was written.
 *
 * An object rather than a timestamp baked into the text, because a long message can quote several other times and
 * scanning for "the nearest HH:MM" then dates a claim by whichever timestamp happened to sit closest.
 */
export type WindowMessage = string | { time?: string; text: string };

function asMessage(source: WindowMessage): { time?: string; text: string } {
  return typeof source === "string" ? { text: source } : source;
}

/** Every claim-shaped number in a piece of text, with dates and clock fragments left out. */
export function findClaims(text: string): Claim[] {
  const out: Claim[] = [];
  const tokens = new RegExp(TOKEN_SRC, "g");
  const atoms = new RegExp(ATOM_SRC, "g");
  let token: RegExpExecArray | null;
  while ((token = tokens.exec(text)) !== null) {
    if (DATE.test(token[0]) || DATESTAMP.test(token[0])) continue;
    const atomsInToken = token[0].match(atoms) ?? [];
    let offset = 0;
    for (const atom of atomsInToken) {
      const start = token.index + offset;
      offset += atom.length;
      if (!isClaimAtom(atom)) continue;
      const before = text[start - 1] ?? "";
      const after = text[start + atom.length] ?? "";
      // A fragment of "12:23:34Z", "T2026" or "a732-658ba94f99bb": not a figure anyone is claiming.
      if (
        before === ":" ||
        before === "T" ||
        after === ":" ||
        /[0-9a-fA-F]/.test(after) ||
        /[0-9a-fA-F]/.test(before)
      )
        continue;
      out.push({
        atom,
        value: atomValue(atom),
        start,
        end: start + atom.length,
      });
    }
  }
  return out;
}

/** A claim is dead only if the withdrawal is in the same sentence, next to it. */
const CUE_BEFORE_SRC = String.raw`(?:retract(?:ed|ion|s)?|supersed(?:ed|es|ing)|withdrawn?|no longer (?:true|correct|valid|live|available)|wrong(?:ly)?|incorrect|invalid|deprecated|obsolete|dead model|previous|earlier|former|\bold\b|discontinued|amendment|correction|corrected)`;
const CUE_AFTER_SRC = String.raw`(?:(?:figures?|numbers?|estimates?|values?|counts?|ranges?|band|figure)?\s*(?:was wrong|is wrong|was a dead model|is a dead model|came from|was the wrong|measured the wrong|is not |isn'?t |no longer|does not (?:hold|apply|count)|invalid|superseded|retracted|withdrawn)|is replaced by|replaced by|corrected to|should be)`;
/** How far from the number a cue may sit and still be about it. A whole sentence, not a paragraph. */
const CUE_WINDOW = 90;

/**
 * Claims the text withdraws, each with the cue that withdraws it.
 *
 * Deliberately narrow, and narrowed twice by measurement on pi-bot's real 65-minute window. The first version
 * matched any line containing correction language and took the numbers on it, which produced 16 "dead" values
 * including the message ids inside `eb8344ff-2ca3-47e8-a732-658ba94f99bb`, the date 2026, and - the one that
 * mattered - `138k`, which was the correction. The second version matched cues anywhere in a sentence and per atom,
 * which killed `7.667` because "thresh**old**" contains `old` and missed `92k` because the cue sat after the range
 * `92k–225k` rather than after its first atom. So: cues are word-bounded, and a range is judged as one unit with
 * its cue read on either side of the whole range.
 *
 * Striking a correct figure out of a summary is a worse failure than letting a dead one stand.
 */
export function findRetractedClaims(text: string): {
  token: string;
  values: number[];
  atoms: string[];
  cue: string;
  replacement?: string;
  at: number;
}[] {
  const beforeCue = new RegExp(
    `${CUE_BEFORE_SRC}[^\\d]{0,${CUE_WINDOW}}$`,
    "i",
  );
  const afterCue = new RegExp(
    `^[^\\d\\-–]{0,${CUE_WINDOW}}(?:${CUE_AFTER_SRC})`,
    "i",
  );
  const replacement = new RegExp(
    `(?:->|→|replaced by|corrected to|is now|should be|=|is)\\s*(${TOKEN_SRC})`,
    "i",
  );
  const out: {
    token: string;
    values: number[];
    atoms: string[];
    cue: string;
    replacement?: string;
    at: number;
  }[] = [];
  const tokens = new RegExp(TOKEN_SRC, "g");
  let token: RegExpExecArray | null;
  while ((token = tokens.exec(text)) !== null) {
    const claims = findClaims(token[0]);
    if (claims.length === 0) continue;
    const start = token.index;
    const end = start + token[0].length;
    const prefix = text.slice(Math.max(0, start - CUE_WINDOW), start);
    const suffix = text.slice(end, end + CUE_WINDOW);
    const before = beforeCue.exec(prefix);
    const after = afterCue.exec(suffix);
    if (!before && !after) continue;
    const cue = (before?.[0] ?? after?.[0] ?? "").replace(/\s+/g, " ").trim();
    const found = replacement.exec(text.slice(end, end + 120));
    out.push({
      token: token[0],
      values: claims.map((claim) => claim.value),
      atoms: claims.map((claim) => claim.atom),
      cue,
      replacement: found?.[1]?.trim(),
      at: start,
    });
  }
  return out;
}

/** Separators that mean "these belong to one list": a connector and nothing else between the numbers. */
const LIST_SEPARATOR = /^\s*(?:[,;/]|[-\u2013\u2014]|\b(?:and|or|to)\b)\s*$/i;
/** Below this, a "list" is a comparison and a retraction of one side says nothing about the other. */
export const LIST_MIN_MEMBERS = 3;

/**
 * The numeric lists in one line, in order: runs of claims separated only by list punctuation.
 *
 * `findClaims` already flattens a written range, so "92k-271k" arrives as one two-member list and "92k, 97k, 140k"
 * as a three-member one - which is the difference the rule needs.
 */
export function claimLists(line: string): Claim[][] {
  const claims = findClaims(line);
  const lists: Claim[][] = [];
  let run: Claim[] = [];
  for (const claim of claims) {
    if (run.length > 0) {
      const gap = line.slice(run[run.length - 1]!.end, claim.start);
      if (LIST_SEPARATOR.test(gap)) {
        run.push(claim);
        continue;
      }
    }
    if (run.length > 0) lists.push(run);
    run = [claim];
  }
  if (run.length > 0) lists.push(run);
  return lists;
}

/** Where a value was asserted before it was withdrawn: the first message in the window that states it, quoted. */
type ClaimRecord = { time?: string; quote: string };

/** The sentence a position falls in, quoted short enough to grep for in a session log. */
function claimQuote(line: string, at: number): string {
  const sentence = sentenceAt(line, at).replace(/\s+/g, " ").trim();
  return sentence.length > 170 ? `${sentence.slice(0, 167)}...` : sentence;
}

/**
 * The claim side of every value in the window, oldest occurrence first.
 *
 * Occurrences that are themselves withdrawals are skipped: a retraction restating `92k-225k` is not evidence of
 * when 92k was claimed, and on the real window it would date the claim by the correction that killed it.
 */
function claimIndex(messages: { time?: string; text: string }[], skipSpans: Map<number, Set<number>>): Map<number, ClaimRecord> {
  const out = new Map<number, ClaimRecord>();
  for (const [index, message] of messages.entries()) {
    const skip = skipSpans.get(index);
    const claims = findClaims(message.text);
    const seenInMessage = new Set<number>();
    for (const claim of claims) {
      if (skip?.has(claim.start)) continue;
      if (seenInMessage.has(claim.value) || out.has(claim.value)) continue;
      seenInMessage.add(claim.value);
      const lineStart = message.text.lastIndexOf("\n", claim.start) + 1;
      const lineEnd = message.text.indexOf("\n", claim.start);
      const line = message.text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
      out.set(claim.value, {
        time: message.time ?? nearbyTime(message.text, claim.start),
        quote: claimQuote(line, claim.start - lineStart),
      });
    }
  }
  return out;
}

/** The sentence a position falls in, for judging whether the figures around it stand on their own. */
function sentenceAt(line: string, at: number): string {
  let offset = 0;
  for (const part of line.split(/(?<=[.!?])\s+/)) {
    if (at < offset + part.length) return part;
    offset += part.length + 1;
  }
  return line;
}

export type Retractions = {
  /** Carried section entries, oldest first, already in the carried format. */
  lines: string[];
  /** Values those entries declare dead. Numbers, not strings: `92k-271k` states 92000 whether or not the
   *  summary writes the same range. */
  dead: number[];
  /** The same values as written, for telling a person what was struck out. */
  deadLabels: string[];
};

/**
 * Sourcing strong enough to protect a figure from being struck as a sibling.
 *
 * Strictly narrower than `lineHasProvenance`, and the reason is the retracted sentence itself: "Against today's
 * *measured* sizes - 92k, 97k, 140k, 176k, 225k, 271k" was measured, and measuring is what made it wrong (a
 * whole-session number read as a per-call one). "I measured it" is a claim about provenance, not provenance; a
 * path, a commit, a quoted command output or a dated window is.
 */
export function hasHardProvenance(text: string): boolean {
  return HARD_PROVENANCE.some((pattern) => pattern.test(text));
}

export function lineHasProvenance(line: string): boolean {
  return PROVENANCE.some((pattern) => pattern.test(line));
}

/** Whether a line is the carried section's heading, with or without its `## `. */
function isRetractionHeading(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed === RETRACTED_HEADING ||
    trimmed.replace(/^#+\s*/, "") === RETRACTED_HEADING.replace(/^#+\s*/, "")
  );
}

/** The entries of an existing `## Retracted` section, if the text has one. */
export function extractRetractionSection(text: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex(isRetractionHeading);
  if (start < 0) return [];
  const entries: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) break;
    if (trimmed.startsWith("-")) entries.push(trimmed);
    else if (trimmed === "" && entries.length > 0) break;
  }
  return entries;
}

/**
 * When a message was written, preferring a time the writer stated beside the claim.
 *
 * A message timestamp is authoritative but coarse - one message can correct three things written at different
 * times, and a body that says "retracted 12:23:34Z" beside the value is saying something more specific than "this
 * message was sent at 12:24Z".
 */
function messageTime(message: { time?: string; text: string }, at: number): string | undefined {
  return textTime(message.text, at, 60) ?? message.time ?? nearbyTime(message.text, at);
}

/** A `HH:MM`, `HH:MM:SS` or `HH:MM:SSZ` clock within `radius` characters of a position. */
function textTime(text: string, at: number, radius: number): string | undefined {
  const window = text.slice(Math.max(0, at - radius), at + radius);
  return window.match(/\b\d{1,2}:\d{2}(?::\d{2})?Z\b/)?.[0];
}

/** The time of a retraction, if the text near it states one. */
function nearbyTime(text: string, at: number): string | undefined {
  const window = text.slice(Math.max(0, at - 300), at + 300);
  return window.match(/\b\d{1,2}:\d{2}(?::\d{2})?Z\b/)?.[0];
}

/** One retracted claim, in the carried format, with the cue as the reason. */
function formatRetraction(
  message: { time?: string; text: string },
  found: {
    token: string;
    atoms: string[];
    cue: string;
    replacement?: string;
    at: number;
    values: number[];
  },
  claims: Map<number, ClaimRecord>,
): string {
  const replacement =
    found.replacement && found.replacement !== found.token
      ? found.replacement
      : "no replacement in this window";
  const clause = message.text
    .slice(found.at + found.token.length, found.at + found.token.length + 200)
    .match(/^\s*([^.;\n]{5,140})/)?.[1]
    ?.trim();
  const because = clause?.match(/(?:because|due to)\s+(.+)/i)?.[1];
  // "wrong because" only when the window actually says why. A clause that merely restates the withdrawal
  // ("band came from a different log") reads correctly after a colon and incorrectly after "because".
  const reason = because
    ? `wrong because ${because}`
    : clause
      ? `wrong: ${clause}`
      : `wrong: ${found.cue || "not stated in the transcript"}`;
  const at = messageTime(message, found.at);
  // The claim end, not just the withdrawal end: "retracted 12:23:34Z" cannot tell a later turn which post to
  // correct or how long the figure stood, and those are the two questions the section exists to answer. There is no
  // message id to put here - CompactionPreparation hands over message bodies and timestamps, not session entry ids -
  // so the locator is the sentence itself, which is greppable in the session log.
  const claim = claims.get(found.values[0] as number);
  const claimed = claim
    ? `; claimed ${claim.time ?? "time unknown"} "${claim.quote}"`
    : "";
  return `- ${found.token} -> ${replacement}; ${reason}${claimed}; retracted ${at ?? "time unknown"}`;
}

/**
 * The carried section plus the values it declares dead.
 *
 * Two sources, and they are not interchangeable:
 *
 * - `summaries` contributes only its carried section, verbatim. A summary is already a compressed derivative; if
 *   its prose were re-read for cues the guard would re-derive dead values from the very text that lost them, and on
 *   the real window that is how `7.667` and `138,000` - the correction - got declared dead off the word
 *   "threshold".
 * - `messages` is the record: the turns about to be discarded, read for claims whose withdrawal sits next to them.
 *
 * Dedup is by value, so the same correction seen across several compactions adds nothing.
 */
export function collectRetractions(sources: {
  summaries?: Array<string | undefined>;
  messages?: Array<WindowMessage | undefined>;
}): Retractions {
  const lines: string[] = [];
  const seenEntries = new Set<string>();
  const seenValues = new Set<number>();
  const dead = new Set<number>();
  const deadLabels = new Set<string>();
  /** When a cue-matched value was retracted, so a sibling entry carries the withdrawal's time rather than the claim's. */
  const retractedAt = new Map<number, string>();

  const add = (entry: string, values: number[], labels: string[]) => {
    if (seenEntries.has(entry)) return;
    seenEntries.add(entry);
    lines.push(entry);
    for (const value of values) dead.add(value);
    for (const label of labels) deadLabels.add(label);
  };

  for (const source of sources.summaries ?? []) {
    if (!source) continue;
    for (const entry of extractRetractionSection(source)) {
      const values: number[] = [];
      const labels: string[] = [];
      for (const claim of findClaims(entry.split(/(?:->|→)/)[0])) {
        if (seenValues.has(claim.value)) continue;
        seenValues.add(claim.value);
        values.push(claim.value);
        labels.push(claim.atom);
      }
      add(entry, values, labels);
    }
  }

  const messages = (sources.messages ?? [])
    .filter((source): source is WindowMessage => source !== undefined)
    .map(asMessage);
  // Withdrawal spans first, so the claim index can exclude them: the same number appears in the retraction that
  // killed it, and that occurrence is not when the number was claimed.
  const matches = messages.map((message) => findRetractedClaims(message.text));
  const skipSpans = new Map<number, Set<number>>();
  matches.forEach((found, index) => {
    const spans = new Set<number>();
    for (const one of found) spans.add(one.at);
    skipSpans.set(index, spans);
  });
  const claims = claimIndex(messages, skipSpans);

  matches.forEach((found, index) => {
    const source = messages[index]!;
    for (const one of found) {
      if (one.values.every((value) => seenValues.has(value))) continue;
      const fresh = one.values.filter((value) => !seenValues.has(value));
      for (const value of fresh) seenValues.add(value);
      const when = messageTime(source, one.at);
      if (when) for (const value of one.values) retractedAt.set(value, when);
      add(
        formatRetraction(source, one, claims),
        fresh,
        one.atoms.filter((_, position) =>
          fresh.includes(one.values[position] as number),
        ),
      );
    }
  });

  // One round of sibling reach, seeded only from the values cue matching actually matched. Without it the
  // 11:50:01Z sentence keeps 97k, 140k and 176k after the retraction killed the claim they were measuring; with a
  // second round, a number struck here would indict the unrelated figures listed beside it in some other sentence.
  const cueMatched = new Set(dead);
  for (const source of messages) {
    for (const line of source.text.split("\n")) {
      for (const list of claimLists(line)) {
        if (list.length < LIST_MIN_MEMBERS) continue;
        const deadMembers = list.filter((claim) => cueMatched.has(claim.value));
        if (deadMembers.length === 0) continue;
        const sentence = sentenceAt(line, list[0]!.start);
        if (hasHardProvenance(sentence)) continue;
        const fresh = list.filter((claim) => !seenValues.has(claim.value));
        if (fresh.length === 0) continue;
        for (const claim of fresh) seenValues.add(claim.value);
        // The retraction's time, not the claim's: "retracted <time>" is read as when the value died, and a
        // sibling's death is dated by the withdrawal that reached it.
        const at =
          deadMembers
            .map((claim) => retractedAt.get(claim.value))
            .find((time) => time !== undefined) ?? messageTime(source, list[0]!.start);
        // Siblings are dated by their own first appearance where it exists, and by the value that reached them
        // otherwise: what has to be answerable is how long the whole list stood.
        const claimed =
          claims.get(fresh[0]!.value) ??
          deadMembers
            .map((claim) => claims.get(claim.value))
            .find((record) => record !== undefined);
        add(
          `- ${fresh.map((claim) => claim.atom).join(", ")} -> no replacement in this window; wrong: stated in the same list as ${deadMembers.map((claim) => claim.atom).join(", ")}, whose retraction covers the list${claimed ? `; claimed ${claimed.time ?? "time unknown"} "${claimed.quote}"` : ""}; retracted ${at ?? "time unknown"}`,
          fresh.map((claim) => claim.value),
          fresh.map((claim) => claim.atom),
        );
      }
    }
  }

  return { lines, dead: [...dead], deadLabels: [...deadLabels] };
}

/**
 * Strike a dead value where it appears, without deleting the sentence around it.
 *
 * Deleting the whole line was the first instinct and it is wrong: in the real 12:29:55Z summary the retracted `92k`
 * sits in a 500-character bullet that also holds the `cacheWrite/cacheRead > 7.667` ratio and the corrected 138k
 * figure. Removing the line to remove the number throws out the record with it. Marking the number keeps the
 * sentence and makes the dead value impossible to read as live.
 */
function redactLine(
  line: string,
  dead: Set<number>,
): { line: string; struck: string[] } {
  const struck: string[] = [];
  const redacted = line.replace(new RegExp(TOKEN_SRC, "g"), (token) =>
    token.replace(new RegExp(ATOM_SRC, "g"), (atom) => {
      if (!isClaimAtom(atom) || !dead.has(atomValue(atom))) return atom;
      struck.push(atom);
      return "[retracted]";
    }),
  );
  return { line: redacted, struck };
}

/** A line that was nothing but a dead number, once the number is struck out. */
function isHollow(line: string): boolean {
  const stripped = line
    .replace(/\[retracted\]/g, "")
    .replace(/[^0-9a-zA-Z%]+/g, "");
  return stripped.length < 4;
}

function statesDeadValue(line: string, dead: Set<number>): boolean {
  return findClaims(line).some((claim) => dead.has(claim.value));
}

/**
 * Numbers stated as fact with nothing saying where they came from: neither a value this window retracted (those
 * lines are struck out anyway) nor sourced. That is the definition of a figure a later turn will repeat as current.
 */
export function findUncitedNumbers(
  summary: string,
  retractions: Retractions,
): string[] {
  const uncited = new Set<string>();
  const dead = new Set(retractions.dead);
  for (const line of summary.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("("))
      continue;
    if (statesDeadValue(line, dead)) continue;
    if (lineHasProvenance(line)) continue;
    for (const claim of findClaims(line)) uncited.add(claim.atom);
  }
  return [...uncited];
}

/** The retry instruction, naming the offenders so the next attempt has something concrete to fix. */
export function citeOffenders(uncited: string[]): string {
  const listed = uncited.slice(0, 12).join(", ");
  return `Validation failure: the summary stated ${listed} with no provenance. Rewrite it so every figure is either a value listed under ${RETRACTED_HEADING} as retracted or sits on a line naming where it came from (a path with a line number, a commit, a command, or a dated window). Delete a figure you cannot source.`;
}

/** What this guard accepts as saying where a number came from. */
const PROVENANCE_PATTERNS = [
  /[\w./-]+\.(?:ts|tsx|js|mjs|cjs|json|jsonl|md|ya?ml|toml|sql|py|go|sh|txt|csv|log|png|jpe?g|webp|gif)\b(?::\d+)?/,
  /\b[0-9a-f]*[a-f][0-9a-f]{6,39}\b/,
  /\b\d{1,2}:\d{2}(?::\d{2})?Z?\b/,
  /\b20\d{2}-\d{2}-\d{2}\b/,
  /`[^`]{4,}`/,
  /\b(?:grep|rg|awk|sed|curl|kubectl|git log|git show|git diff|node|python3?|jq|trace|audit|probe|survey|harvest|usage|measured|observed|jsonl|configmap)\b/i,
];
const PROVENANCE = PROVENANCE_PATTERNS;

/**
 * The hard subset: a path with an optional line, a commit hash, a dated window, quoted command output. Excludes
 * the soft keywords and a bare clock time, because a figure quoted next to a timestamp is not a figure with a
 * source. Used only to decide what a sibling retraction may not touch.
 */
const HARD_PROVENANCE = [
  PROVENANCE_PATTERNS[0]!,
  PROVENANCE_PATTERNS[1]!,
  PROVENANCE_PATTERNS[3]!,
  PROVENANCE_PATTERNS[4]!,
];

/** Trim to a character allowance at a line boundary, so a kept line's tail stays intact. */
export function trimToChars(text: string, maxChars: number): string {
  let kept = "";
  for (const line of text.split("\n")) {
    if (kept.length + line.length + 1 > maxChars) break;
    kept += kept ? `\n${line}` : line;
  }
  return kept;
}

/**
 * Strike retracted values out of a summary, then attach the carried section.
 *
 * The section and the notice are mandatory overhead rather than the model's doing, which is why the guard's budget
 * check measures the summary the model wrote while this reserves its own room inside the same character budget: the
 * body is trimmed to fit alongside them, never the other way round. Idempotent - running it twice changes nothing.
 */
export function applyRetractions(
  summary: string,
  retractions: Retractions,
  maxChars: number,
): { summary: string; struck: number; dropped: number } {
  if (retractions.lines.length === 0) return { summary, struck: 0, dropped: 0 };

  const carried = new Set(extractRetractionSection(summary));
  const dead = new Set(retractions.dead);
  const bodyLines: string[] = [];
  const struckLabels = new Set<string>();
  let struck = 0;
  let dropped = 0;
  for (const line of summary.split("\n")) {
    const trimmed = line.trim();
    if (isRetractionHeading(line)) continue;
    if (carried.has(trimmed)) continue;
    const redacted = redactLine(line, dead);
    struck += redacted.struck.length;
    for (const label of redacted.struck) struckLabels.add(label);
    if (redacted.struck.length > 0 && isHollow(redacted.line)) {
      dropped++;
      continue;
    }
    bodyLines.push(redacted.line);
  }

  const kept = retractions.lines.slice(-RETRACTION_LINE_CAP);
  const folded = retractions.lines.length - kept.length;
  const section = [
    RETRACTED_HEADING,
    ...kept,
    ...(folded > 0
      ? [
          `(${folded} older retracted claims folded away by the ${RETRACTION_LINE_CAP}-entry cap)`,
        ]
      : []),
  ].join("\n");
  const note =
    struck > 0 || dropped > 0
      ? `\n(${struck} value(s) struck out as retracted${struckLabels.size ? `: ${[...struckLabels].join(", ")}` : ""}${dropped > 0 ? `; ${dropped} line(s) were nothing but the retracted value and went` : ""})`
      : "";
  const body = trimToChars(
    bodyLines.join("\n").trim(),
    Math.max(0, maxChars - section.length - note.length - 2),
  );
  return {
    summary: `${body}${body ? "\n\n" : ""}${section}${note}`,
    struck,
    dropped,
  };
}

/** The values a piece of text asserts, ranges flattened: "92k-271k" gives 92000 and 271000. */
export function claimedValues(text: string): number[] {
  return findClaims(text).map((claim) => claim.value);
}
