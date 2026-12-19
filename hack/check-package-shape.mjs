/**
 * Checks the two things that decide whether this repository is loadable by Pi at all, and which fail
 * silently rather than loudly:
 *
 * 1. `package.json` must carry a `pi.extensions` field pointing at one directory holding the extensions. Pi discovers a subdirectory package through exactly that field
 *    (docs/extensions.md, "Extension discovery"); without it the install succeeds and loads nothing, and
 *    the only symptom is that the extensions appear to be broken.
 *
 * 2. The packages Pi hands to extensions must not be bundled. A physical copy of `pi-coding-agent` under
 *    node_modules reaches the extension as a second module root, which means duplicate class registries
 *    and two copies of every global (docs/packages.md, "Declare dependencies"). Pi reports it as an
 *    extension warning, so it is easy to miss; here it is an error.
 *
 * Exit code is the verdict: 0 is fine, 1 is not.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/**
 * The extensions Pi should find after an install, pinned by name. A count would pass when a file
 * disappears and another appears; these names fail when either happens. test/packaging.test.ts holds
 * the same list next to each file's registered surface, so the two agree by being read together.
 */
const EXPECTED_EXTENSIONS = [
  "auto-resume.ts",
  "autopilot.ts",
  "background.ts",
  // Answers Pi's cache_warming_decision with a rule of its own, from rooter's per-call evidence. It is in the load
  // path alongside the warming gate because a warm that no one decided about is the failure mode this exists to stop.
  "cache-warm-policy.ts",
  "graphiti.ts",
  "compaction-summary-guard.ts",
  // The guard retries a summarisation; this is what makes the compaction happen while nobody is waiting for it.
  // Both are in the load path and the idle path depends on the guard honouring the marker the scheduler asks for.
  "idle-compaction.ts",
  // Compaction as a turn-boundary swap, with `session_before_compact` only as the fallback where Pi compacts anyway:
  // the last handler of that event wins, so a pod running pi-vcc overwrites anything answering it. Its prefill has to
  // match the live request byte for byte, which is why it also watches `context_with_system` and `before_provider_request`.
  "background-compaction.ts",
  // The two ends of a compaction's clock. `session_before_compact` stamps the start and returns nothing, so whoever
  // actually produces the summary keeps doing it; `session_compact_failed` clears the stamp so a later success is not
  // measured from a start that belonged to something else. It reports duration, which nothing else measures.
  "compaction-timing.ts",
  // Applies the deterministic prep to live sessions as `context_edit` entries, and `/prep` is its status, dry run and
  // per-session switch. Context edits can only be appended at a turn boundary, hence the same two events.
  "context-prep.ts",
  "loop-guard.ts",
  "plan.ts",
  "queue-reload.ts",
  // The only reader of rooter's response headers in the fleet. It is in the load path because the cache evidence is
  // otherwise unreadable: a backend decision, a spill or a rebind is visible in a header Pi receives and the
  // transcript does not keep, so without this file a cache observation cannot be joined to a session at all.
  "rooter-route.ts",
  "schedule.ts",
  "searxng.ts",
  "session-commands.ts",
  // Spawns child Pi sessions (clean or forked) as tmux columns or detached processes and keeps them in
  // team-room contact with the parent, with an idle/death watchdog on the parent side. It is in the load path
  // in both roles: the child carries the same extension to stamp its own activity and report done.
  "subagent.ts",
  "session-markers.ts",
  // Inside one streamed response, for the small quants that fall into a filler cycle and spend the whole output cap
  // saying "OK." - the case loop-guard cannot see, because the run never ends.
  "stream-loop-guard.ts",
  "tags.ts",
  // The other half of that: a response cut by the output limit or a provider error leaves the work unfinished, and at
  // 3am nobody is at the keyboard to type "continue".
  "truncated-continue.ts",
  "turn-stats.ts",
];
/**
 * Compiled, tested and swept against the live store, but deliberately outside the load path: Pi discovers extensions
 * through `pi.extensions` -> `./extensions`, so a file in `parked/` is not installed into anyone's session. Parked is
 * the honest word for it. `memory.ts` is here since 2026-11-10 because Ed turned Postgres memory off to make a graph
 * memory door the fleet's only memory; it was also parked briefly earlier the same day, and the measurements taken
 * while that decision was made are kept in `parked/README.md` rather than in chat. A list that does not say which
 * files are parked is a list that lets one drift out by accident.
 */
const PARKED_EXTENSIONS = ["memory.ts"];
const HOST_PACKAGES = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];

let failed = false;
const fail = (message) => {
  failed = true;
  console.error(`FATAL ${message}`);
};

const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

// 1. The discovery manifest.
const dirs = pkg.pi?.extensions;
if (!Array.isArray(dirs) || dirs.length !== 1) {
  fail(`package.json pi.extensions must list exactly one directory, got ${JSON.stringify(dirs)}`);
} else {
  const dir = dirs[0].replace(/^\.\//, "");
  const files = readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(".ts")).sort();
  console.log(`${dir}: ${files.join(" ")}`);
  const missing = EXPECTED_EXTENSIONS.filter((name) => !files.includes(name));
  const extra = files.filter((name) => !EXPECTED_EXTENSIONS.includes(name));
  if (missing.length || extra.length) {
    fail(`expected ${EXPECTED_EXTENSIONS.join(", ")} in ${dir}, missing ${missing.join(", ") || "nothing"}, unexpected ${extra.join(", ") || "nothing"}`);
  }
  // A parked file that is also in the discovered directory would be loaded, and "parked" would be a comment in a
  // README rather than a fact about what sessions run.
  for (const name of PARKED_EXTENSIONS) {
    if (files.includes(name)) fail(`parked extension ${name} is also in ${dir}/, so Pi loads it`);
    if (!existsSync(path.join(ROOT, "parked", name))) fail(`parked extension ${name} is missing from parked/`);
  }
  const parked = readdirSync(path.join(ROOT, "parked")).filter((f) => f.endsWith(".ts")).sort();
  const strayParked = parked.filter((name) => !PARKED_EXTENSIONS.includes(name));
  if (strayParked.length) fail(`parked/ holds ${strayParked.join(", ")} which this guard does not know about`);
  if (PARKED_EXTENSIONS.length) console.log(`parked (not loaded): ${PARKED_EXTENSIONS.join(" ")}`);
}

// 2. Host packages are peers, never dependencies.
const dependencies = Object.keys(pkg.dependencies ?? {});
const peers = Object.keys(pkg.peerDependencies ?? {});
const bundled = HOST_PACKAGES.filter((name) => dependencies.includes(name));
if (bundled.length) fail(`host packages must not be in dependencies: ${bundled.join(", ")}`);
// `pg` is the one third-party runtime dependency in this repository, and it is allowed because it is not a package
// Pi hands to an extension: memory.ts needs a Postgres client, and a hand-rolled wire protocol with SCRAM auth is a
// worse answer than a mature driver. Pinned here so the next dependency added to `dependencies` is a decision rather
// than an accident - the rule that matters is "nothing that Pi already provides", and this is the exception list that
// proves the rule was still being applied.
const ALLOWED_DEPENDENCIES = ["pg"];
const unexpected = dependencies.filter((name) => !ALLOWED_DEPENDENCIES.includes(name));
if (unexpected.length) fail(`dependencies grew beyond the allowed list ${ALLOWED_DEPENDENCIES.join(", ")}: ${unexpected.join(", ")}`);
const missingPeers = HOST_PACKAGES.filter((name) => !peers.includes(name));
if (missingPeers.length) fail(`host packages not declared as peerDependencies: ${missingPeers.join(", ")}`);

// The test suite imports them too, and a fresh clone has to be able to resolve them for tsc and vitest.
const devDeps = Object.keys(pkg.devDependencies ?? {});
const unresolvable = HOST_PACKAGES.filter((name) => !devDeps.includes(name));
if (unresolvable.length) fail(`host packages missing from devDependencies, so a clone cannot typecheck: ${unresolvable.join(", ")}`);

if (!failed) console.log(`ok: ${EXPECTED_EXTENSIONS.length} extensions discovered through pi.extensions, ${PARKED_EXTENSIONS.length} parked, host packages are peers`);
process.exit(failed ? 1 : 0);
