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
MODELS_TEMPLATE = os.path.join(AGENT_DIR, "models.json.template")
USER_MODELS = os.path.join(os.path.expanduser("~"), ".pi", "agent", "models.json")


def materialise_models(agent_dir):
    """Write the bench's models.json, taking the live rooter key from outside the repository.

    `agent-dir/models.json` used to be committed, and it carried a real rooter API key: a 58-character credential
    sat in that file from 32cde45 until this was caught (rooter, 2026-12-11). The key's prefix is deliberately not
    written here either - a tree whose blobs are permanent should not have a grep hit to explain, and "is a key in
    this repository" has to stay a question `git grep` can answer with "no".
    It has to be readable by name for `git check-ignore` to be a real guard and for a `git grep` of the tree to be
    able to answer "is a key in the repo" with "no".

    Resolution order, and no fallback past it: ROOTER_API_KEY in the environment, else `providers.rooter.apiKey`
    from the user's own `~/.pi/agent/models.json`. A run with neither is refused with the reason rather than
    started into a 401 twenty seconds later: `strata` (a llama.cpp `--api-key` on the LAN) and `sentiment` (no key)
    do not need rooter at all, so this is only fatal when a run actually routes through rooter.
    """
    template = json.load(open(MODELS_TEMPLATE))
    providers = template.get("providers") or {}
    provider = providers.get("rooter")
    if provider is not None:
        key = os.environ.get("ROOTER_API_KEY", "").strip()
        if not key and os.path.exists(USER_MODELS):
            try:
                key = str(((json.load(open(USER_MODELS)).get("providers") or {}).get("rooter") or {}).get("apiKey") or "")
            except json.JSONDecodeError:
                key = ""
        if key:
            provider["apiKey"] = key
        else:
            # Not an error on its own: the bench's own runs go straight at `strata` over the LAN, and a box with no
            # rooter key must still be able to measure that. The provider is dropped rather than written blank, so
            # a `--provider rooter` run fails on "no such provider" instead of on a 401 halfway through a task.
            providers.pop("rooter")
    path = os.path.join(agent_dir, "models.json")
    json.dump(template, open(path, "w"), indent=2)
    open(path, "a").write("\n")
    return path

ap = argparse.ArgumentParser()
ap.add_argument("--task", required=True)
ap.add_argument("--run", required=True)
ap.add_argument("--provider", default="strata")
ap.add_argument("--model", default="Qwen4-35B-A3B-UD-Q3_K_XL")
ap.add_argument("--budget", type=float, default=3600, help="wall-clock ceiling for the whole run")
ap.add_argument("--keep", action="store_true", help="reuse the run directory instead of wiping it")
ap.add_argument("--probe-plan-tool", action="store_true",
                help="create and then grow a plan through the todos tool, so the block genuinely renders, and compare")
ap.add_argument("--probe-plan-change", action="store_true",
                help="turn, then write a plan file (goal + todo), then turn again: measures what a plan change costs the KV cache")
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

materialise_models(AGENT_DIR)
if args.provider == "rooter" and "rooter" not in (json.load(open(os.path.join(AGENT_DIR, "models.json"))).get("providers") or {}):
    sys.exit(
        "no rooter key: set ROOTER_API_KEY or keep providers.rooter.apiKey in ~/.pi/agent/models.json. "
        "The bench no longer carries one in the repository."
    )

env = dict(os.environ)
env["PATH"] = "/root/.nvm/versions/node/v26.14.0/bin:" + env.get("PATH", "")
env["PI_CODING_AGENT_DIR"] = AGENT_DIR
# The switch stays off: this bench measures Pi's own compaction (and later another compactor), never pi-ed's.
# Explicitly "0": since 2026-12-17 the experiments are on when the variable is unset.
env["PI_ED_COMPACTION_EXPERIMENTS"] = "0"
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


def send_turn(turn_id, text):
    send({"id": turn_id, "type": "prompt", "message": text})


def pump_until_settle(ceiling):
    """Read records until a settle, returning the settle time. Everything read is logged."""
    while time.time() < ceiling:
        line = proc.stdout.readline()
        if not line:
            return None
        line = line.strip()
        if not line.startswith("{"):
            continue
        record(line)
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        kind = event.get("type")
        if kind in ("compaction_start", "compaction_end", "error", "retry"):
            print(f"[{time.time() - started:7.1f}s] {kind} {event.get('reason') or ''}", flush=True)
        if kind == "agent_settled":
            return time.time()
    return None


send({"id": "state", "type": "get_state"})
if args.probe_plan_tool:
    # The block renders from the extension's own record, not from the file: an externally written `.pi/plan/*.json`
    # is invisible to `before_agent_start` (measured - planAt stayed -1 for four requests). So the plan has to be
    # created the way a session creates one, through the tool.
    send_turn("t1", "Use the todos tool to add exactly one step: 'check the cache', with why 'measure one thing'. Then reply DONE.")
    print(f"[{time.time() - started:7.1f}s] turn 1 settled: {pump_until_settle(started + args.budget) is not None}", flush=True)
    send_turn("t2", "Reply with the single word OK.")
    print(f"[{time.time() - started:7.1f}s] turn 2 settled: {pump_until_settle(started + args.budget) is not None}", flush=True)
    send_turn("t3", "Use the todos tool to add exactly one more step: 'check the cache again'. Then reply DONE.")
    print(f"[{time.time() - started:7.1f}s] turn 3 settled: {pump_until_settle(started + args.budget) is not None}", flush=True)
    send_turn("t4", "Reply with the single word OK.")
    print(f"[{time.time() - started:7.1f}s] turn 4 settled: {pump_until_settle(started + args.budget) is not None}", flush=True)
elif args.probe_plan_change:
    # The plan is a *system prompt* section, re-rendered from `.pi/plan/<session>.json` on every turn. The question is
    # what changing it costs: a prefix that diverges inside the system block cannot match anything after it, which
    # would mean one new todo re-prefills the whole conversation.
    send_turn("turn1", "List the files in this directory with one line about each, then reply DONE.")
    first = pump_until_settle(started + args.budget)
    print(f"[{time.time() - started:7.1f}s] turn 1 settled: {first is not None}", flush=True)
    # Same session id Pi reported, so the plan file the extension reads is the one this session renders.
    session_id = None
    for line in open(os.path.join(run_dir, "records.jsonl")):
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event.get("id") == "state":
            session_id = event["data"].get("sessionId")
    plan_dir = os.path.join(workspace, ".pi", "plan")
    os.makedirs(plan_dir, exist_ok=True)
    plan = {
        "v": 1,
        "session_id": session_id,
        "updated_at": "2026-12-10T00:00:00.000Z",
        "goal": "prove the harness runs a turn",
        # `at` is required per todo (normalizePlan drops anything without it), so a hand-written plan has to look
        # like the extension's own output.
        "todos": [
            {"id": "t1", "text": "read the workspace", "state": "done", "at": "2026-12-10T00:00:00.000Z",
             "done_at": "2026-12-10T00:00:00.000Z"},
            {"id": "t2", "text": "report the file list", "state": "in_progress", "at": "2026-12-10T00:00:00.000Z"},
            {"id": "t3", "text": "confirm the cache survived the plan write", "state": "todo", "at": "2026-12-10T00:00:00.000Z"},
            {"id": "t4", "text": "measure what a todo change costs in fresh tokens", "state": "todo", "at": "2026-12-10T00:00:00.000Z"},
            {"id": "t5", "text": "record the finding in the bench results", "state": "todo", "at": "2026-12-10T00:00:00.000Z"},
        ],
        "goal_at": "2026-12-10T00:00:00.000Z",
    }
    json.dump(plan, open(os.path.join(plan_dir, f"{session_id}.json"), "w"), indent=2)
    print(f"[{time.time() - started:7.1f}s] wrote plan for {session_id}", flush=True)
    send_turn("turn2", "Reply with the single word OK.")
    pump_until_settle(started + args.budget)
    print(f"[{time.time() - started:7.1f}s] turn 2 settled", flush=True)
else:
    send_turn("turn", prompt)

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
