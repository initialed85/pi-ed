/**
 * Write the summaries the `pi` and `prepsum` variants need, on the compactor box (one request at a time), and cache
 * them: `<out>/<case>.<variant>.json`. Re-running skips what is already there.
 *
 *   node bench/compaction/summarise.ts --cases cases/ --out summaries/ [--compactor http://192.168.11.146:8088]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Case } from "./cases.ts";
import { loadPi } from "./pi.ts";
import { entriesFor, llmMessages, piSummary } from "./variants.ts";
import { prepContext } from "../../lib/context-prep.ts";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

export const PREPSUM_OPTIONS = { keepRecentTokens: 20_000 };

const pi = await loadPi();
const casesDir = arg("--cases", "cases");
const out = arg("--out", "summaries");
const only = arg("--variants", "pi,prepsum").split(",");
const compactor = { baseUrl: `${arg("--compactor", "http://192.168.11.146:8088")}/v1`, apiKey: arg("--key", "Password1"), modelId: arg("--model", "Qwen4-35B-A3B-UD-Q3_K_XL") };
mkdirSync(out, { recursive: true });

const cases = readdirSync(casesDir)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(casesDir, f), "utf8")) as Case);
// Variant-major, so every case has its `pi` summary before any `prepsum` one is started.
for (const variant of only) {
  for (const c of cases) {
    const path = join(out, `${c.id}.${variant}.json`);
    if (existsSync(path)) continue;
    const entries = variant === "pi" ? c.entries : entriesFor(prepContext(llmMessages(pi, c.entries), PREPSUM_OPTIONS).messages);
    const started = new Date().toISOString();
    try {
      const run = await piSummary(pi, entries, compactor);
      writeFileSync(path, JSON.stringify({ case: c.id, variant, started, compactor: compactor.baseUrl, ...run, entries: variant === "pi" ? undefined : entries }));
      console.log(`${c.id} ${variant}: ${run.summary.length} chars in ${(run.ms / 1000).toFixed(1)}s, usage ${JSON.stringify(run.usage)}`);
    } catch (error) {
      if (variant === "prepsum" && String(error).includes("found nothing to compact")) {
        // The prepped context already fits Pi's keepRecentTokens: Pi would not compact it, so prepsum is just prep.
        writeFileSync(path, JSON.stringify({ case: c.id, variant, started, noop: true, entries }));
        console.log(`${c.id} ${variant}: nothing to summarise after prep; prepsum = prep`);
        continue;
      }
      console.log(`${c.id} ${variant}: FAILED ${String(error).slice(0, 300)}`);
    }
  }
}
