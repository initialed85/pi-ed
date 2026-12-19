/**
 * Context prep: shrink a live session's context deterministically, without a model call, before Pi has to compact.
 *
 * At a turn boundary (`turn_end`, `agent_before_settle`), once the context passes `triggerTokens` (default 64k model
 * tokens), it stubs old and superseded tool output (`lib/context-prep.ts`) until the context is about `budgetTokens`
 * (default 40k), and returns the stubs as Pi `context_edit` entries. Pi's projection applies them; the session file keeps
 * the originals. Why these numbers: bench/compaction/RESULTS.md.
 *
 * - Only tool *results* are edited, and only replaced, never omitted: user turns, assistant text and every tool call
 *   stay byte for byte, and every call keeps its result.
 * - The last `recencyTokens` (default 20k, Pi's chars/4 estimate) are never edited.
 * - An entry that already has a context edit is left alone, so a second prep never stubs a stub.
 * - Once per growth step: after a prep, the next waits for a response whose usage counts the edited context, and for
 *   the context to pass the trigger again. A prep that cannot save enough raises the bar instead of retrying each turn.
 * - Pi's own compaction stays on, at its usual threshold, as the fallback.
 *
 * Installing it is the opt-in; `~/.pi/agent/context-prep.json` can turn it off or move the numbers (read at every
 * boundary). `/prep` shows status and a dry run, `/prep now` forces one at the next boundary, `/prep off|on` per session.
 * One line per prep goes to `~/.pi/agent/context-prep.log`: sizes and counts, no transcript content.
 *
 * With background-compaction on, this yields to it: it does nothing at a boundary where a compaction entry is already
 * pending, or once the context is past background-compaction's start threshold, where a background job may hold a
 * snapshot of the branch (its prefilled KV state would no longer match a context edited after the snapshot).
 */
import { convertToLlm, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import * as background from "../lib/background-compaction.ts";
import {
  contextSize,
  loadConfig,
  logLine,
  newTriggerState,
  nextArm,
  planPrep,
  prepItems,
  shouldFire,
  worthApplying,
  type ContextPrepConfig,
  type ContextSize,
  type PrepPlan,
  type ProjectedEntry,
  type TriggerState,
} from "../lib/context-prep-live.ts";

type AnyRecord = Record<string, any>;

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

const convert = (messages: AnyRecord[]): AnyRecord[] => {
  try {
    return convertToLlm(messages as never) as AnyRecord[];
  } catch {
    return messages;
  }
};

export interface ContextPrepDeps {
  /** Read at every boundary when not given, so the file can be changed without a restart. */
  config?: () => ContextPrepConfig;
  /** Background compaction's config; undefined means it is not running here. */
  backgroundConfig?: () => background.BackgroundCompactionConfig | undefined;
  now?: () => Date;
}

/** Background compaction's start threshold for this session, or undefined when it would not run for this model. */
function backgroundStart(config: background.BackgroundCompactionConfig | undefined, ctx: AnyRecord): number | undefined {
  if (!config?.enabled) return undefined;
  const model = ctx.model as AnyRecord | undefined;
  if (!model || !background.isRooterModel(model) || !background.servesModel(config, model.baseUrl)) return undefined;
  const settings = background.resolveCompactionSettings(
    [readJson(join(background.agentDir(), "settings.json")), readJson(join(String(ctx.cwd ?? process.cwd()), ".pi", "settings.json"))],
    `${model.provider}/${model.id}`,
  );
  if (!settings.enabled) return undefined;
  const window = Number(ctx.getContextUsage?.()?.contextWindow ?? model.contextWindow ?? 0);
  if (!window) return undefined;
  return background.thresholds(config, window, settings.reserveTokens).start;
}

export function createContextPrep(deps: ContextPrepDeps = {}) {
  return function contextPrep(pi: ExtensionAPI): void {
    const getConfig = deps.config ?? (() => loadConfig());
    const getBackground =
      deps.backgroundConfig ??
      (() => {
        try {
          return background.loadConfig(process.cwd());
        } catch {
          return undefined;
        }
      });
    const now = deps.now ?? (() => new Date());
    const states = new Map<string, TriggerState>();
    const lastNote = new Map<string, string>();
    const lastApplied = new Map<string, string>();
    let warnedNoBoundary = false;

    const sessionIdOf = (ctx: AnyRecord): string => {
      try {
        return String(ctx.sessionManager?.getSessionId?.() ?? "unknown");
      } catch {
        return "unknown";
      }
    };
    const stateOf = (sid: string): TriggerState => {
      let s = states.get(sid);
      if (!s) states.set(sid, (s = newTriggerState()));
      return s;
    };
    const writeLog = (config: ContextPrepConfig, sid: string, line: string): void => {
      try {
        mkdirSync(dirname(config.logFile), { recursive: true });
        appendFileSync(config.logFile, `${now().toISOString()} [context-prep ${sid}] ${line}\n`);
      } catch {
        // Logging is not worth failing a turn for.
      }
    };
    /** Logged once until it changes. */
    const note = (config: ContextPrepConfig, sid: string, line: string): void => {
      if (lastNote.get(sid) === line) return;
      lastNote.set(sid, line);
      writeLog(config, sid, line);
    };

    const systemChars = (ctx: AnyRecord): number => {
      try {
        return String(ctx.getSystemPrompt?.() ?? "").length;
      } catch {
        return 0;
      }
    };

    /** The projected entries: the boundary's preview (which includes pending drafts) or the session's own projection. */
    const projectedEntries = (ctx: AnyRecord, event?: AnyRecord): ProjectedEntry[] | undefined => {
      const fromEvent = event?.context?.contextEntries;
      if (Array.isArray(fromEvent)) return fromEvent as ProjectedEntry[];
      try {
        const projection = ctx.sessionManager?.buildSessionProjection?.();
        if (Array.isArray(projection?.entries)) return projection.entries as ProjectedEntry[];
      } catch {
        // Fall through.
      }
      return undefined;
    };

    const plan = (config: ContextPrepConfig, ctx: AnyRecord, entries: ProjectedEntry[]): { size: ContextSize; plan: PrepPlan } => {
      const size = contextSize(entries, systemChars(ctx), convert);
      return { size, plan: planPrep(prepItems(entries, convert), size, config) };
    };

    const boundary = (event: AnyRecord, ctx: AnyRecord) => {
      const config = getConfig();
      const sid = sessionIdOf(ctx);
      const state = stateOf(sid);
      if (!config.enabled && !state.force) return undefined;
      if (!Array.isArray(event?.entries)) {
        // A Pi without boundary drafts (before context edits existed): nothing this can do.
        if (!warnedNoBoundary) writeLog(config, sid, "this Pi does not hand boundary entries to extensions; standing down");
        warnedNoBoundary = true;
        return undefined;
      }
      if (event.outcome !== undefined && event.outcome !== "completed") return undefined;
      // Someone (background-compaction) is compacting at this boundary: the edits would be against a context about to go.
      if ((event.entries as AnyRecord[]).some((entry) => entry?.type === "compaction")) return undefined;
      const entries = projectedEntries(ctx, event);
      if (!entries) return undefined;

      const size = contextSize(entries, systemChars(ctx), convert);
      const decision = shouldFire(config, state, size);
      if (!decision.fire) return undefined;

      const start = backgroundStart(getBackground(), ctx);
      const piTokens = Number(ctx.getContextUsage?.()?.tokens ?? size.tokens);
      if (start !== undefined && Math.max(piTokens, size.tokens) >= start) {
        note(config, sid, `yielding to background-compaction: ${Math.max(piTokens, size.tokens)} tokens is past its start threshold ${start}`);
        state.force = false;
        return undefined;
      }

      const how = state.force ? "now" : "auto";
      const p = planPrep(prepItems(entries, convert), size, config);
      const apply = worthApplying(p, state.force);
      state.force = false;
      state.armAbove = nextArm(p, apply, config.triggerTokens);
      if (!apply) {
        note(config, sid, `nothing worth stubbing at ${size.tokens} tokens (${p.edits.length} candidates, ~${p.tokensBefore - p.tokensAfter} tokens); next try past ${state.armAbove}`);
        return undefined;
      }
      const line = logLine(sid, p, size, how);
      lastApplied.set(sid, `${now().toISOString()}: ${line}`);
      lastNote.delete(sid);
      writeLog(config, sid, line);
      try {
        ctx.ui?.notify?.(`Context prep: stubbed ${p.edits.length} old tool outputs, ~${p.tokensBefore} -> ~${p.tokensAfter} tokens`, "info");
      } catch {
        // No UI.
      }
      return { entries: [...event.entries, ...p.edits] };
    };

    pi.on("turn_end", boundary as never);
    pi.on("agent_before_settle", boundary as never);

    pi.registerCommand("prep", {
      description: "Deterministic context prep: status and dry run; `now` to apply at the next turn boundary; `off`/`on` for this session",
      handler: async (args: string, ctx: AnyRecord) => {
        const config = getConfig();
        const sid = sessionIdOf(ctx);
        const state = stateOf(sid);
        const word = String(args ?? "").trim().toLowerCase();
        const say = (text: string) => {
          try {
            ctx.ui?.notify?.(text, "info");
          } catch {
            // No UI.
          }
        };
        if (word === "off" || word === "on") {
          state.off = word === "off";
          if (state.off) state.force = false;
          writeLog(config, sid, `turned ${word} for this session`);
          return say(`Context prep is ${word} for this session.`);
        }
        if (word === "now") {
          if (state.off) return say("Context prep is off for this session; `/prep on` first.");
          state.force = true;
          return say(
            ctx.isIdle?.()
              ? "Context prep will apply at the end of the next turn (Pi only takes context edits at a turn boundary)."
              : "Context prep will apply at the end of the current turn.",
          );
        }
        if (word && word !== "status") return say("Usage: /prep [status|now|off|on]");
        const entries = projectedEntries(ctx);
        const lines = [
          `Context prep: ${!config.enabled ? "disabled in context-prep.json" : state.off ? "off for this session" : "on"}${state.force ? " (forced at the next boundary)" : ""}`,
          `trigger ${config.triggerTokens}, budget ${config.budgetTokens}, protected tail ${config.recencyTokens} (estimated), collapse repeats ${config.collapseRepeats ? "on" : "off"}`,
        ];
        if (state.armAbove) lines.push(`waiting for growth past ${state.armAbove} before the next prep`);
        if (lastApplied.has(sid)) lines.push(`last: ${lastApplied.get(sid)}`);
        if (entries) {
          const { size, plan: p } = plan(config, ctx, entries);
          lines.push(`context now: ${size.tokens} tokens (${size.source}${size.staleAfter ? `, usage stale after a ${size.staleAfter}` : ""}), estimate ${size.estimate}`);
          lines.push(
            p.edits.length
              ? `next prep would stub ${p.edits.length} tool outputs (superseded ${p.reasons.superseded}, repeated ${p.reasons.repeated}, elided ${p.reasons.elided}): ~${p.tokensBefore} -> ~${p.tokensAfter} tokens, estimate ${p.estimateBefore} -> ${p.estimateAfter}`
              : "next prep would stub nothing",
          );
        }
        say(lines.join("\n"));
      },
    } as never);
  };
}

export default createContextPrep();
