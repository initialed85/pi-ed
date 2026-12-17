import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createFakePi } from "./harness.ts";
import { COMPACTION_EXPERIMENTS_ENV, compactionExperimentsEnabled } from "../lib/compaction-experiments.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GUARD = path.join(ROOT, "extensions/compaction-summary-guard.ts");
const IDLE = path.join(ROOT, "extensions/idle-compaction.ts");
const WARM = path.join(ROOT, "extensions/cache-warm-policy.ts");

/** The value the suite runs under, restored after each case: the switch is read from `process.env` at load. */
const SUITE_VALUE = process.env[COMPACTION_EXPERIMENTS_ENV];

async function loadWith(module: string, value: string | undefined) {
  vi.resetModules();
  if (value === undefined) delete process.env[COMPACTION_EXPERIMENTS_ENV];
  else process.env[COMPACTION_EXPERIMENTS_ENV] = value;
  const mod = await import(module);
  const pi = createFakePi();
  // The stand-down line goes to stderr; capturing it keeps the suite's output readable and proves the extension
  // said something rather than dying.
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  let said = "";
  try {
    mod.default(pi as any);
    // Read before restoring: `mockRestore` also clears the recorded calls.
    said = stderr.mock.calls.map((call) => String(call[0])).join("");
  } finally {
    stderr.mockRestore();
  }
  return { pi, said };
}

describe("compaction experiments switch", () => {
  afterEach(() => {
    if (SUITE_VALUE === undefined) delete process.env[COMPACTION_EXPERIMENTS_ENV];
    else process.env[COMPACTION_EXPERIMENTS_ENV] = SUITE_VALUE;
  });

  it("is on unless the variable says off", () => {
    expect(compactionExperimentsEnabled({})).toBe(true);
    expect(compactionExperimentsEnabled({ [COMPACTION_EXPERIMENTS_ENV]: "" })).toBe(true);
    expect(compactionExperimentsEnabled({ [COMPACTION_EXPERIMENTS_ENV]: "1" })).toBe(true);
    expect(compactionExperimentsEnabled({ [COMPACTION_EXPERIMENTS_ENV]: " TRUE " })).toBe(true);
    expect(compactionExperimentsEnabled({ [COMPACTION_EXPERIMENTS_ENV]: "0" })).toBe(false);
    expect(compactionExperimentsEnabled({ [COMPACTION_EXPERIMENTS_ENV]: "false" })).toBe(false);
    expect(compactionExperimentsEnabled({ [COMPACTION_EXPERIMENTS_ENV]: " OFF " })).toBe(false);
    expect(compactionExperimentsEnabled({ [COMPACTION_EXPERIMENTS_ENV]: "no" })).toBe(false);
  });

  it("registers no hooks at all when it is off, and says so", async () => {
    for (const [module, name] of [
      [GUARD, "compaction-summary-guard"],
      [IDLE, "idle-compaction"],
      [WARM, "cache-warm-policy"],
    ] as const) {
      const { pi, said } = await loadWith(module, "0");
      // Not "registers no compaction hook": no hook of any kind, no command, no tool. `session_before_compact`
      // here replaces Pi's summary, and on a pod running another compactor that is the hook it would fight for.
      expect(pi.lifecycleEvents, name).toEqual([]);
      expect([...pi.commands.keys()], name).toEqual([]);
      expect([...pi.tools.keys()], name).toEqual([]);
      expect(said, name).toContain(name);
      expect(said, name).toContain(COMPACTION_EXPERIMENTS_ENV);
    }
  });

  it("registers its hooks when it is on", async () => {
    const guard = await loadWith(GUARD, "1");
    expect(guard.pi.lifecycleEvents).toContain("session_before_compact");
    expect(guard.said).toBe("");

    const idle = await loadWith(IDLE, "1");
    expect(idle.pi.lifecycleEvents).toContain("session_before_compact");
    expect(idle.said).toBe("");

    const warm = await loadWith(WARM, "1");
    expect(warm.pi.lifecycleEvents).toContain("session_before_compact");
    expect(warm.said).toBe("");
  });
});
