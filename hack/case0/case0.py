#!/usr/bin/env python3
"""Drive one compaction through pi in RPC mode and log everything it says.

Case 0: a real 114,943-token branch, resumed in a throwaway project, compacted once by our own extension, with the
provider pointed straight at strata so the only variable is the compaction itself (no rooter routing in the way).

    python3 case0.py --session <file> [--custom "text"] [--prompt "say ok"]

Every protocol record is timestamped and appended to case0.log, because the interesting parts (compaction start,
provider usage, handler timing) arrive asynchronously and out of order.
"""
import argparse
import json
import os
import shlex
import subprocess
import sys
import time

ap = argparse.ArgumentParser()
ap.add_argument("--session", required=True)
ap.add_argument("--project", default=os.path.join(os.path.dirname(__file__), "project"))
ap.add_argument("--custom")
ap.add_argument("--prompt")
ap.add_argument("--provider", default="strata")
ap.add_argument("--model", default="Qwen4-35B-A3B-UD-Q3_K_XL")
ap.add_argument("--budget", type=float, default=600)
ap.add_argument("--no-compact", action="store_true", help="skip the manual /compact and only send --after")
ap.add_argument("--trigger", action="store_true", help="touch .pi/reverse-compaction/trigger-now before the turn")
args = ap.parse_args()

env = dict(os.environ)
env["PATH"] = "/root/.nvm/versions/node/v26.14.0/bin:" + env.get("PATH", "")
env["PI_ED_COMPACTION_EXPERIMENTS"] = "1"
enverbose = env.pop("DEBUG", None)

argv = [
    "pi", "--mode", "rpc",
    "--session", os.path.abspath(args.session),
    "--provider", args.provider,
    "--model", args.model,
]
log_path = os.path.join(os.path.dirname(os.path.abspath(args.session)), "case0.log")
log = open(log_path, "a")

started = time.time()
proc = subprocess.Popen(argv, cwd=args.project, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT, text=True, bufsize=1)

def send(payload):
    proc.stdin.write(json.dumps(payload) + "\n")
    proc.stdin.flush()

def emit(record):
    line = json.dumps(record)
    log.write(line + "\n")
    log.flush()
    stamp = time.time() - started
    kind = record.get("type") or record.get("event") or "?"
    interesting = kind in {
        "response", "compactStart", "compaction_started", "compaction_end", "compaction",
        "agent_settled", "agent_end", "error", "notice", "retry", "session_event",
    } or "compact" in kind.lower() or "usage" in json.dumps(record)[:200]
    if interesting:
        print(f"[{stamp:7.2f}s] {line[:1200]}", flush=True)

if args.trigger:
    trigger_path = os.path.join(args.project, ".pi", "reverse-compaction", "trigger-now")
    os.makedirs(os.path.dirname(trigger_path), exist_ok=True)
    open(trigger_path, "w").close()
    print(f"touched {trigger_path}", flush=True)

send({"id": "state", "type": "get_state"})
if args.trigger:
    # The turn has to reach the model at full size: Pi compacts on the threshold *before* the first request, so an
    # auto-compaction would hand the reverse path a 27k context instead of the 114,943-token branch under test.
    send({"id": "auto", "type": "set_auto_compaction", "enabled": False})
if not args.no_compact:
    send({"id": "compact", "type": "compact", **({"customInstructions": args.custom} if args.custom else {})})

deadline = started + args.budget
done = False
while time.time() < deadline and not done:
    line = proc.stdout.readline()
    if not line:
        break
    line = line.strip()
    if not line:
        continue
    if line.startswith("{"):
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            print(line[:400], flush=True)
            continue
        emit(record)
        if record.get("id") == "compact" and record.get("type") == "response":
            done = True
    else:
        print(f"[{time.time() - started:7.2f}s] {line[:400]}", flush=True)

# The reverse path runs from `agent_settled`, so it needs a turn: send one and then keep reading until it settles.
if args.prompt:
    send({"id": "turn", "type": "prompt", "message": args.prompt})
    settled = False
    turn_deadline = time.time() + 420
    while time.time() < turn_deadline:
        line = proc.stdout.readline()
        if not line:
            break
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            continue
        emit(record)
        if record.get("type") == "agent_settled":
            settled = True
    if settled:
        print("turn settled", flush=True)

if done and args.prompt:
    wait_until = time.time() + 300
    proc.stdin.write(json.dumps({"id": "done", "type": "get_state"}) + "\n")
    proc.stdin.flush()
    while time.time() < wait_until:
        line = proc.stdout.readline()
        if not line:
            break
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            continue
        emit(record)

proc.terminate()
try:
    proc.wait(timeout=15)
except subprocess.TimeoutExpired:
    proc.kill()
print(f"finished in {time.time() - started:.1f}s; log {log_path}", flush=True)
