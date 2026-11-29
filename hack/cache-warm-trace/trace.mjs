#!/usr/bin/env node
// Reproduce why `cache_warming_decision` is never dispatched on a session that loads
// extensions which append transcript entries. See UPSTREAM.md in this directory.
//
//   node hack/cache-warm-trace/trace.mjs --short 60 --quiet 70
//   node hack/cache-warm-trace/trace.mjs --short 60 --quiet 70 --packages '[]'
//
// It copies the installed Pi release into a scratch directory, adds unconditional logging to
// core/cache-warmer.js and core/sdk.js, builds a scratch PI_CODING_AGENT_DIR from the live
// one, and drives one request over --mode rpc while
// keeping the session quiet long enough for the idle ask to fire. Nothing is written to
// the live agent directory or the release; the scratch directory is removed at exit.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const has = (name) => argv.includes(`--${name}`);

const liveAgent = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const release = arg("release", "/root/.pi/agent/install/releases/1.7.0");
const short = Number(arg("short", "60"));
const quiet = Number(arg("quiet", String(short + 10)));
const mode = arg("mode", "idle");
const liveSettings = JSON.parse(fs.readFileSync(path.join(liveAgent, "settings.json"), "utf8"));
const packages = arg("packages", JSON.stringify(liveSettings.packages ?? []));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cache-warm-trace-"));
const rel = path.join(scratch, "release");
const agent = path.join(scratch, "agent");
const cwd = path.join(scratch, "cwd");
const pkgDir = path.join(rel, "node_modules", "@earendil-works", "pi-coding-agent");

// node_modules: symlink everything, copy only the package whose dist we patch.
fs.mkdirSync(path.join(rel, "node_modules", "@earendil-works"), { recursive: true });
fs.writeFileSync(path.join(rel, "package.json"), '{"name":"trace","private":true}\n');
for (const entry of fs.readdirSync(path.join(release, "node_modules"))) {
  if (entry === "@earendil-works") continue;
  fs.symlinkSync(path.join(release, "node_modules", entry), path.join(rel, "node_modules", entry));
}
for (const entry of fs.readdirSync(path.join(release, "node_modules", "@earendil-works"))) {
  const link = path.join(rel, "node_modules", "@earendil-works", entry);
  if (entry === "pi-coding-agent") continue;
  fs.symlinkSync(path.join(release, "node_modules", "@earendil-works", entry), link);
}
fs.mkdirSync(pkgDir, { recursive: true });
const srcPkg = path.join(release, "node_modules", "@earendil-works", "pi-coding-agent");
for (const entry of fs.readdirSync(srcPkg)) {
  const link = path.join(pkgDir, entry);
  if (entry === "dist") fs.cpSync(path.join(srcPkg, entry), link, { recursive: true });
  else fs.symlinkSync(path.join(srcPkg, entry), link);
}

const trace = (expr) => 'console.error("[warm] " + (' + expr + '));';
const patch = (file, edits) => {
  const p = path.join(pkgDir, "dist", "core", file);
  let src = fs.readFileSync(p, "utf8");
  for (const [from, to] of edits) {
    if (!src.includes(from)) throw new Error(`${file}: anchor not found:\n${from}`);
    src = src.replace(from, to);
  }
  fs.writeFileSync(p, src);
};

patch("cache-warmer.js", [
  [
    "    async refresh(run) {\n        run.timer = undefined;\n        if (!this.validateRun(run))\n            return;",
    "    async refresh(run) {\n        run.timer = undefined;\n        " + trace('"refresh entered"') + "\n        if (!this.validateRun(run))\n            return;",
  ],
  [
    "        const reason = this.getModeStopReason(run) ?? (!run.isCurrent() ? \"conversation context changed\" : undefined);",
    "        const reason = this.getModeStopReason(run) ?? (!run.isCurrent() ? \"conversation context changed\" : undefined);\n        " + trace('"validateRun reason=" + (reason ?? "none") + " phase=" + run.phase + " delayMs=" + run.delayMs + " ttlMs=" + run.ttlMs') + ";",
  ],
  [
    "        run.timer = setTimeout(() => void this.refresh(run), Math.max(0, run.nextWarmAt - Date.now()));",
    trace('"schedule fire_in_ms=" + (run.nextWarmAt - Date.now()) + " delayMs=" + run.delayMs + " ttlMs=" + run.ttlMs + " phase=" + run.phase') + ";\n        run.timer = setTimeout(() => void this.refresh(run), Math.max(0, run.nextWarmAt - Date.now()));",
  ],
  [
    "    onAgentSettled() {\n        const run = this.run;",
    "    onAgentSettled() {\n        " + trace('"agent settled"') + "\n        const run = this.run;",
  ],
  [
    "    start(request, isCurrent) {\n        this.clearRun();",
    "    start(request, isCurrent) {\n        " + trace('"start mode=" + this.getMode() + " isCurrent=" + isCurrent() + " model=" + request.model.id') + "\n        this.clearRun();",
  ],
  [
    "    stop(reason, stopped) {\n        this.clearRun();",
    "    stop(reason, stopped) {\n        " + trace('"stop " + reason') + "\n        this.clearRun();",
  ],
]);

patch("sdk.js", [
  [
    "            if (options?.sessionId === sessionManager.getSessionId()) {\n                cacheWarmer.start(",
    "            " + trace('"streamFn sessionId_guard=" + (options?.sessionId === sessionManager.getSessionId()) + " options_sessionId=" + String(options?.sessionId) + " current_sessionId=" + sessionManager.getSessionId()') + ";\n            if (options?.sessionId === sessionManager.getSessionId()) {\n                cacheWarmer.start(",
  ],
  [
    "            const currentMessages = agent.state.messages;\n            return (currentModel.provider === requestModel.provider &&",
    `            const currentMessages = agent.state.messages;
            if (true) {
              const roles = (list) => list.map((m) => m.role).join(",");
              let firstDiff = -1;
              messages.every((m, i) => currentMessages[i] === m || ((firstDiff = i), false));
              console.error(\`[warm] identity model_match=\${currentModel.provider === requestModel.provider && currentModel.id === requestModel.id} captured=\${messages.length} [\${roles(messages)}] current=\${currentMessages.length} [\${roles(currentMessages)}] firstDiffIndex=\${firstDiff}\`);
            }
            return (currentModel.provider === requestModel.provider &&`,
  ],
]);

// Scratch agent directory: same settings and catalogue as the live one, with the knobs
// under test. auth.json is copied so the request can reach rooter; it never leaves /tmp.
fs.mkdirSync(agent, { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
const settings = { ...liveSettings, packages: JSON.parse(packages), cacheWarming: mode };
fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify(settings, null, 2));
const models = JSON.parse(fs.readFileSync(path.join(liveAgent, "models.json"), "utf8"));
const model = models.providers.rooter.models[0];
model.promptCache = { short };
fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify(models, null, 2));
for (const secret of ["auth.json"]) {
  if (fs.existsSync(path.join(liveAgent, secret))) fs.copyFileSync(path.join(liveAgent, secret), path.join(agent, secret));
}

const cli = path.join(pkgDir, "dist", "cli.js");
const errLog = path.join(scratch, "trace.log");
const errFd = fs.openSync(errLog, "w");
const child = spawn(process.execPath, [cli, "--mode", "rpc", "--model", `rooter/${model.id}`], {
  cwd,
  // A deliberately small environment: the scratch must behave the same on any machine, and a
  // stray PI_* variable from the calling session must not change what the run proves.
  env: { PATH: process.env.PATH, HOME: process.env.HOME, PI_CODING_AGENT_DIR: agent, CACHE_WARM_MODE: arg("gateMode", "observe") },
  stdio: ["pipe", "pipe", errFd],
});
child.stdout.on("data", (d) => process.stdout.write(d));
child.stdin.write(JSON.stringify({ id: "trace-1", type: "prompt", message: "Reply with exactly the single word: ok" }) + "\n");
await new Promise((resolve) => setTimeout(resolve, quiet * 1000));
child.kill("SIGTERM");
await new Promise((resolve) => child.on("close", resolve));
fs.closeSync(errFd);

const rows = path.join(cwd, ".pi", "cache-warm", "log.jsonl");
console.error(fs.readFileSync(errLog, "utf8"));
console.log("\n--- decision rows written by the pi-ed gate ---");
if (fs.existsSync(rows)) {
  for (const line of fs.readFileSync(rows, "utf8").split("\n").filter(Boolean)) console.log(line);
} else {
  console.log("(none)");
}
if (!has("keep")) fs.rmSync(scratch, { recursive: true, force: true });
else console.log(`scratch kept at ${scratch}`);
