#!/usr/bin/env python3
"""Is Pi's thinking flag part of the prompt prefix rustingstrata renders?

The claim under test: a request re-sent with the conversation it continues but *without* the
live turn's `chat_template_kwargs.enable_thinking` renders a different prompt, so the engine
finds no saved prefix and pays a full prefill (`cache_begin: reused 0`).

One conversation, four requests, only the flag (or the appended turn) differs:

  R1  system + user                                        think=on   parks the state
  A   R1 + assistant(reply) + user(instruction)            think=on   expect: nearly all cached
  B   same messages as A                                   think=off  expect: 0 cached
  C   same messages as A                                   think=on   expect: nearly all cached again

A and C prove the continuation is cacheable; B isolates the flag, because the only difference
between A/B/C is `chat_template_kwargs`.

    ./thinking-prefix-proof.py [base-url] [server-log]

Reads usage.cached_tokens from each response and prints the server's own cache_begin lines.
"""
import json
import sys
import time
import urllib.request

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8091/v1").rstrip("/")
LOG = sys.argv[2] if len(sys.argv) > 2 else ""
KEY = "Password1"

WORDS = (
    "prefill reuse state slot cache prefix token render template think history compaction summary "
    "anchor session window parked saved engine kernel expert router draft accept decode stream "
).split()


def filler(n):
    """n words of deterministic, distinct-ish text: the prompt has to be big enough that a rate
    and a reuse share mean something, and identical between the requests that share it."""
    out = []
    for i in range(n):
        out.append(f"{WORDS[i % len(WORDS)]}{i}")
    return " ".join(out)


def models():
    req = urllib.request.Request(BASE + "/models", headers={"Authorization": "Bearer " + KEY})
    with urllib.request.urlopen(req, timeout=60) as r:
        return [m["id"] for m in json.loads(r.read())["data"]]


def call(model, messages, kwargs, max_tokens, label):
    body = {"model": model, "messages": messages, "max_tokens": max_tokens, "stream": False}
    if kwargs is not None:
        body["chat_template_kwargs"] = kwargs
    req = urllib.request.Request(
        BASE + "/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + KEY},
    )
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=3600) as r:
        d = json.loads(r.read())
    wall = time.time() - t0
    u = d.get("usage") or {}
    cached = u.get("cached_tokens") or (u.get("prompt_tokens_details") or {}).get("cached_tokens") or 0
    prompt = u.get("prompt_tokens") or 0
    msg = d["choices"][0]["message"]
    print(
        f"{label:<26} prompt={prompt:>6} cached={cached:>6} ({(100.0 * cached / prompt) if prompt else 0:5.1f}%)  "
        f"out={u.get('completion_tokens')!s:>4}  {wall:6.1f}s"
    )
    return msg, cached, prompt


def assistant_turn(msg):
    """Echo the reply as Pi sends it back: content, plus reasoning_content when the box emitted
    thinking (Pi replays it, and `preserve_thinking: true` is what makes it part of the render)."""
    turn = {"role": "assistant", "content": msg.get("content") or ""}
    if msg.get("reasoning_content"):
        turn["reasoning_content"] = msg["reasoning_content"]
    return turn


def main():
    model = models()[0]
    on = {"enable_thinking": True, "preserve_thinking": True}
    off = {"enable_thinking": False, "preserve_thinking": True}

    system = {"role": "system", "content": "You are a terse assistant. Answer in one short sentence."}
    user = {"role": "user", "content": "Read this log and say what it is about:\n\n" + filler(1200)}

    print(f"model {model} at {BASE}")
    msg, _, _ = call(model, [system, user], on, 200, "R1 park (think=on)")

    tail = [{"role": "user", "content": "Now summarise that log in one line."}]
    cont = [system, user, assistant_turn(msg)] + tail

    call(model, [dict(m) for m in cont], on, 160, "A continue (think=on)")
    call(model, [dict(m) for m in cont], off, 160, "B continue (think=off)")
    call(model, [dict(m) for m in cont], on, 160, "C continue (think=on)")

    if LOG:
        print(f"\n--- {LOG}: cache_begin lines ---")
        with open(LOG, errors="replace") as f:
            lines = [l.rstrip() for l in f if "cache_begin" in l or "prefill_image" in l]
        for l in lines[-12:]:
            print(l[:240])

    print(
        "\nverdict: A and C cached, B not -> `enable_thinking` is part of the rendered prefix.\n"
        "         all three cached        -> the flag is not the divergence; look elsewhere.\n"
        "         none cached             -> the continuation itself is not a prefix; check the echoed reply."
    )


if __name__ == "__main__":
    main()
