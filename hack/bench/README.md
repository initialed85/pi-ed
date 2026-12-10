# bench: one task, one private pi, one compactor

The bench exists to answer one question per run: *does this compactor cost more, or produce worse work, than the one
we run today?* Everything else is instrumented so the answer is a number rather than a feeling.

## Shape

```
bootstrap.sh          vendor/pi-ed = this repository under the installed commit, minus extensions/graphiti.ts
agent-dir/            PI_CODING_AGENT_DIR for a run: settings.json (one package, the vendored one) + models.json
drive.py              starts pi in RPC mode in a fresh workspace, sends the task prompt, logs every record
tasks/<name>/         prompt.md and an optional workspace/ seed, copied per run
runs/<name>/          workspace/, records.jsonl, summary.json - gitignored
```

Memory is removed rather than configured off because it cannot be rolled back between runs and would put fleet-wide
facts in a benchmark; every other extension stays, so goals, todos, plan, schedules, background jobs and search
behave as they do in production. `PI_ED_COMPACTION_EXPERIMENTS` is unset and `CACHE_WARM_MODE=observe`, so none of
pi-ed's compaction experiments can load; the compactor under test is whatever `settings.json` installs.

The smoke task proves the harness end to end: 8.7 s, `hello.py` and `test_hello.py` written, both commands run,
exit 0. Its `records.jsonl` also proves the tool set - `auto_resume, background, bash, edit, queue_reload, read,
schedule_jobs, todos, web_search, write` - with no `memory_*`, no `team_room`, no `vcc_recall`.
