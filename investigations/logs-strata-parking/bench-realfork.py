#!/usr/bin/env python3
"""pi-ed 2026-12-12: the FAITHFUL fork test.

The previous attempt concatenated the branch tail onto the ancestor's user message
("<context>\n\n<tail>"), so the tokenizer merged across the join and the ancestor
matched only 13254 of 13256 tokens - 2 short - which clip_safe then refused. That is a
bug in the experiment, not necessarily in the server.

A real fork keeps the ancestor's messages verbatim and appends a new user message:
    ancestor: [user: C]
    branch A: [user: C, assistant: <the real reply>, user: tail_a]
    branch B: same, with tail_b
So the ancestor's tokens are a strict prefix of each branch. This measures what Ed
actually wants: do both branches prefill only their delta?
"""
import json, os, time, hashlib, threading, urllib.request

PORT = int(os.environ.get("BENCH_PORT", "8087"))
TAG = os.environ.get("BENCH_TAG", "?")
URL = "http://127.0.0.1:%d/v1/chat/completions" % PORT
KEY = os.environ["STRATA_API_KEY"]
LOG = os.environ.get("BENCH_LOG", "/tmp/realfork.log")
OUT = "/tmp/realfork-%s.json" % TAG

def words(n, seed):
    return " ".join(hashlib.sha256((seed + str(i)).encode()).hexdigest()[:6] for i in range(n))

C = words(2200, "anc")
T = ["Name the FIRST word of the text above.",
     "Name the LAST word of the text above."]

def call(messages, max_tokens=48, timeout=900):
    body = json.dumps({"model": "qwen4", "messages": messages,
                       "max_tokens": max_tokens, "temperature": 0}).encode()
    req = urllib.request.Request(URL, data=body, headers={
        "Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            d = json.loads(r.read())
    except Exception as e:
        return {"error": "%s: %s" % (type(e).__name__, str(e)[:90]), "wall": round(time.time() - t0, 2)}
    wall = time.time() - t0
    u = d.get("usage") or {}
    pt = u.get("prompt_tokens") or 0
    ca = (u.get("prompt_tokens_details") or {}).get("cached_tokens") or 0
    reply = ""
    try: reply = d["choices"][0]["message"]["content"] or ""
    except Exception: pass
    return {"wall": round(wall, 2), "prompt": pt, "cached": ca,
            "pct": round(100.0 * ca / pt, 1) if pt else 0.0, "reply": reply[:60]}

def mark():
    try: return sum(1 for _ in open(LOG, errors="ignore"))
    except FileNotFoundError: return 0

def since(m):
    try: lines = open(LOG, errors="ignore").readlines()[m:]
    except Exception: return []
    return [l.rstrip()[:230] for l in lines if "cache_begin" in l]

res = []
def rec(name, fn):
    m = mark()
    val = fn()
    time.sleep(0.3)
    e = {"scenario": name, "result": val, "begin": since(m)}
    res.append(e)
    print("  %-26s %s" % (name, json.dumps(val)[:300]), flush=True)
    for l in e["begin"][:3]:
        print("      | %s" % l[11:], flush=True)

print("=== faithful fork, tag=%s port=%d ===" % (TAG, PORT), flush=True)

def run_fork_cycle(cycle):
    # 1. ancestor turn
    a = call([{"role": "user", "content": C}])
    reply = a.get("reply") or ""
    base = [{"role": "user", "content": C},
            {"role": "assistant", "content": reply}]
    rec("V%d_ancestor" % cycle, lambda: a)
    # 2. branch A extends the ancestor exactly
    rec("V%d_branch_A" % cycle, lambda: call(base + [{"role": "user", "content": T[0]}]))
    # 3. branch B, a sibling with a different new message
    rec("V%d_branch_B" % cycle, lambda: call(base + [{"role": "user", "content": T[1]}]))
    # 4. branch A again (identical to step 2)
    rec("V%d_branch_A_again" % cycle, lambda: call(base + [{"role": "user", "content": T[0]}]))
    # 5. both branches live at once
    def conc():
        out = [None, None]
        def w(i, t):
            out[i] = call(base + [{"role": "user", "content": t}])
        th = [threading.Thread(target=w, args=(0, T[0])), threading.Thread(target=w, args=(1, T[1]))]
        t0 = time.time()
        for x in th: x.start()
        for x in th: x.join()
        return {"total_wall": round(time.time() - t0, 2), "each": out}
    rec("V%d_branches_concurrent" % cycle, conc)

run_fork_cycle(1)
json.dump(res, open(OUT, "w"), indent=1)
print("wrote", OUT, flush=True)
