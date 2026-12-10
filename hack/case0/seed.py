#!/usr/bin/env python3
"""Cut a real session branch just before one of its compactions and write it as a resumable session.

The branch is the session's own entries up to (not including) the chosen compaction, so the context under test is a
context that really existed, at the token count the compaction row recorded.

    python3 seed.py ~/sessions/mcbot.jsonl 974 /tmp/case0/sessions --cwd /tmp/case0/project
"""
import json
import os
import sys
import uuid

src, cut, outdir = sys.argv[1], int(sys.argv[2]), sys.argv[3]
cwd = sys.argv[sys.argv.index("--cwd") + 1] if "--cwd" in sys.argv else os.getcwd()
rows = [line for line in open(src) if line.strip()]
keep = rows[:cut]
session_id = str(uuid.uuid4())
header = json.loads(keep[0])
header["id"] = session_id
header["cwd"] = cwd
os.makedirs(outdir, exist_ok=True)
path = os.path.join(outdir, f"2026-01-01T00-00-00-000Z_{session_id}.jsonl")
with open(path, "w") as handle:
    handle.write(json.dumps(header) + "\n")
    handle.writelines(line if line.endswith("\n") else line + "\n" for line in keep[1:])
print(path, len(keep), "entries")
