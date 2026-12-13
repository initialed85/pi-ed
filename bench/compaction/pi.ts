/**
 * Pi's own code, loaded from an installed release rather than from this repo's devDependencies, so the bench uses the
 * same cut point, summary prompt, message conversion and request rendering as the Pi that produced the sessions.
 *
 * PI_NODE_MODULES names the release's node_modules; by default the managed install's current version.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

type AnyRecord = Record<string, any>;

export function piNodeModules(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PI_NODE_MODULES) return env.PI_NODE_MODULES;
  const root = join(homedir(), ".pi", "agent", "install");
  const version = readFileSync(join(root, "current-version"), "utf8").trim();
  return join(root, "releases", version, "node_modules");
}

async function load(rel: string): Promise<AnyRecord> {
  const path = join(piNodeModules(), rel);
  if (!existsSync(path)) throw new Error(`Pi module not found: ${path} (set PI_NODE_MODULES)`);
  return (await import(pathToFileURL(path).href)) as AnyRecord;
}

export interface Pi {
  version: string;
  agent: AnyRecord; // @earendil-works/pi-coding-agent
  compaction: AnyRecord; // dist/core/compaction/compaction.js (prepareCompaction is not exported by the package)
  utils: AnyRecord; // dist/core/compaction/utils.js
  systemPrompt: AnyRecord; // dist/core/system-prompt.js
  completions: AnyRecord; // @earendil-works/pi-ai/api/openai-completions
}

let cached: Promise<Pi> | undefined;

export function loadPi(): Promise<Pi> {
  cached ??= (async () => {
    const base = "@earendil-works/pi-coding-agent";
    const pkg = JSON.parse(readFileSync(join(piNodeModules(), base, "package.json"), "utf8"));
    return {
      version: pkg.version as string,
      agent: await load(`${base}/dist/index.js`),
      compaction: await load(`${base}/dist/core/compaction/compaction.js`),
      utils: await load(`${base}/dist/core/compaction/utils.js`),
      systemPrompt: await load(`${base}/dist/core/system-prompt.js`),
      completions: await load("@earendil-works/pi-ai/dist/api/openai-completions.js"),
    };
  })();
  return cached;
}
