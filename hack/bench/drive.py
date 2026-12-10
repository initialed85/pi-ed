#!/usr/bin/env python3
"""Drive one bench run: pi in RPC mode, a fixed workspace, every protocol record logged.

The point of separating this from `case0.py` is that a bench run is a *task*, not a compaction: the harness has to be
able to start pi from scratch, hand it a prompt, let it work until it settles, and then report the numbers that
decide anything - compaction wall time and count, prompt/reused/fresh tokens per request, tool calls, wall clock.

    python3 drive.py --task tasks/smoke --run runs/2026-12-10T15-00-smoke

The workspace is a fresh copy of the task's `workspace/` (or an empty directory when there is none), so a run cannot
see the previous run's files and cannot dirty the repository it lives in.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT_DIR = os.path.join(HERE, "agent-dir")

ap = argparse.ArgumentParser()
ap.add_argument("--task", required=True)
ap.add_argument("--run", required=True)
ap.add_argument("--provider", default="strata")
ap.add_argument("--model", default="Qwen4-35B-A3B-UD-Q3_K_XL")
ap.add_argument("--budget", type=float, default=3600, help="wall-clock ceiling for the whole run")
ap.add_argument("--keep", action="store_true", help="reuse the run directory instead of wiping it")
ap.add_argument("--compaction-model", default=None,
                help="arm B: route Pi's own compaction at provider/model via pi-compaction-model")
args = ap.parse_args()

run_dir = os.path.abspath(args.run)
workspace = os.path.join(run_dir, "workspace")
if os.path.isdir(run_dir) and not args.keep:
    shutil.rmtree(run_dir)
os.makedirs(workspace, exist_ok=True)
task_workspace = os.path.join(os.path.abspath(args.task), "workspace")
if os.path.isdir(task_workspace) and not os.path.isdir(os.path.join(run_dir, "seeded")):
    shutil.copytree(task_workspace, workspace, dirs_exist_ok=True)
    open(os.path.join(run_dir, "seeded"), "w").close()

prompt_path = os.path.join(os.path.abspath(args.task), "prompt.md")
prompt = open(prompt_path).read()

env = dict(os.environ)
env["PATH"] = "/root/.nvm/versions/node/v26.14.0/bin:" + env.get("PATH", "")
env["PI_CODING_AGENT_DIR"] = AGENT_DIR
# The switch stays off: this bench measures Pi's own compaction (and later another compactor), never pi-ed's.
env.pop("PI_ED_COMPACTION_EXPERIMENTS", None)
env["CACHE_WARM_MODE"] = "observe"

# Arms are one setting apart. `pi-compaction-model` calls Pi's own compact() with the configured model, so the
# algorithm, format, cut point and file tracking stay Pi's and only the summariser moves - which is the comparison.
settings_path = os.path.join(AGENT_DIR, "settings.json")
settings = json.load(open(settings_path))
settings["compactionModel"] = (
    {"model": args.compaction_model, "thinkingLevel": "off", "reasons": ["manual", "threshold", "overflow"]}
    if args.compaction_model
    else False
)
json.dump(settings, open(settings_path, "w"), indent=2)

argv = ["pi", "--mode", "rpc", "--provider", args.provider, "--model", args.model]
log = open(os.path.join(run_dir, "records.jsonl"), "w")
started = time.time()
proc = subprocess.Popen(argv, cwd=workspace, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT, text=True, bufsize=1)


def send(payload):
    proc.stdin.write(json.dumps(payload) + "\n")
    proc.stdin.flush()


def record(line):
    log.write(line + "\n")
    log.flush()


send({"id": "state", "type": "get_state"})
send({"id": "turn", "type": "prompt", "message": prompt})

deadline = started + args.budget
settled_at = None
while time.time() < deadline:
    line = proc.stdout.readline()
    if not line:
        break
    line = line.strip()
    if not line.startswith("{"):
        continue
    record(line)
    try:
        event = json.loads(line)
    except json.JSONDecodeError:
        continue
    kind = event.get("type")
    if kind in ("compaction_start", "compaction_end", "agent_settled", "error", "retry"):
        print(f"[{time.time() - started:7.1f}s] {kind} {event.get('reason') or ''}", flush=True)
    if kind == "agent_settled":
        settled_at = time.time()
        break

proc.terminate()
try:
    proc.wait(timeout=20)
except subprocess.TimeoutExpired:
    proc.kill()
log.close()

wall = (settled_at or time.time()) - started
summary = {"run": run_dir, "wallSeconds": round(wall, 1), "settled": settled_at is not None}
with open(os.path.join(run_dir, "summary.json"), "w") as handle:
    json.dump(summary, handle, indent=2)
print(json.dumps(summary), flush=True)
