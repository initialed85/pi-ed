/**
 * One switch for pi-ed's own compaction experiments: the summariser (`compaction-summary-guard`, which owns
 * `session_before_compact` and replaces Pi's summary with a ladder of its own attempts) and the scheduler
 * (`idle-compaction`, which decides when a session is quiet enough to be compacted at all). The scheduler only loads
 * under this switch; since 2026-12-17 it is off until opted in on its own (`IDLE_COMPACTION_ON=1`, or `"enabled": true`
 * in `.pi/idle-compaction.json`), so this switch never turns it on.
 *
 * On unless `PI_ED_COMPACTION_EXPERIMENTS=0` (since 2026-12-17; 856e965 had them off unless `=1`, which left the
 * summary guard a no-op on every box nobody had set it on). An experiment that cannot be switched off is a liability: a pod
 * running a third-party compactor (pi-vcc takes over both `/compact` and auto-compaction) would either be fought
 * for the same hook or pay for a summary nobody asked for, and the fleet could not be put back on Pi's defaults
 * without deleting files.
 *
 * Deliberately not folded into `IDLE_COMPACTION_OFF`: that one predates this switch and means "this scheduler does
 * not fire", which is a different statement from "these experiments do not run at all" - a pod may want the
 * summariser without the scheduler, and the reverse.
 */
export const COMPACTION_EXPERIMENTS_ENV = "PI_ED_COMPACTION_EXPERIMENTS";

/** `0`/`false`/`off`/`no` disable; anything else, including unset, enables. */
export function compactionExperimentsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[COMPACTION_EXPERIMENTS_ENV]?.trim().toLowerCase();
  return !(value === "0" || value === "false" || value === "off" || value === "no");
}

/**
 * The line an extension writes when it stands down.
 *
 * A silent no-op is indistinguishable from a crash, and both are indistinguishable from a bug in the switch: the
 * first question asked of a pod that did not compact is "was it asked to", so the answer is printed once per load
 * rather than inferred from an empty log.
 */
export function standDownLine(extension: string, env: NodeJS.ProcessEnv = process.env): string {
  return `[pi-ed] ${extension}: compaction experiments are off (${COMPACTION_EXPERIMENTS_ENV} is ${JSON.stringify(env[COMPACTION_EXPERIMENTS_ENV] ?? null)}; unset it or set it to 1 to enable)`;
}
