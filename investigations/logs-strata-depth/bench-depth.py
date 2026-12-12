#!/usr/bin/env python3
"""pi-ed 2026-12-12: at 131k-class depth, how many parallel slots and sessions?

Two questions from Ed:
  1. how much --parallel before it hurts (VRAM / resident experts)?
  2. how many concurrent sessions, and what prefill and generation tok/s at 1, 2, 4 active?

Method: each session gets its own ~110k-token context (distinct seeds so prefixes never
overlap). Measure:
  - COLD prefill: prompt_tokens / wall, one session at a time -> prefill tok/s at depth
  - WARM generation: same request again after a small append, max_tokens=128 -> cache hit,
    so wall is roughly ttft + decode; report completion/wall as a lower bound on decode
  - CONCURRENCY: fire the warm request from 1, 2, then 4 sessions simultaneously
"""
import json, os, time, hashlib, threading, urllib.request

PORT = int(os.environ.get("BENCH_PORT", "8087"))
TAG = os.environ.get("BENCH_TAG", "?")
PAR = int(os.environ.get("BENCH_PARALLEL", "1"))
DEEP = os.environ.get("BENCH_DEEP", "0") == "1"
NSESS = 4
URL = "http://127.0.0.1:%d/v1/chat/completions" % PORT
KEY = os.environ["STRATA_API_KEY"]
OUT = "/tmp/depth-%s.json" % TAG

WORDS = int(os.environ.get("BENCH_WORDS", "18000"))   # ~110k tokens of 6-char hex

def words(n, seed):
    return " ".join(hashlib.sha256((seed + str(i)).encode()).hexdigest()[:6] for i in range(n))

SEEDS = [words(WORDS, "deep%d" % i) for i in range(NSESS)]

def call(msgs, max_tokens=128, timeout=1800):
    body = json.dumps({"model": "qwen4", "messages": msgs,
                       "max_tokens": max_tokens, "temperature": 0}).encode()
    req = urllib.request.Request(URL, data=body, headers={
        "Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            d = json.loads(r.read())
    except Exception as e:
        return {"error": "%s: %s" % (type(e).__name__, str(e)[:80]), "wall": round(time.time() - t0, 2)}
    wall = time.time() - t0
    u = d.get("usage") or {}
    pt = u.get("prompt_tokens") or 0
    ca = (u.get("prompt_tokens_details") or {}).get("cached_tokens") or 0
    ct = u.get("completion_tokens") or 0
    try: reply = d["choices"][0]["message"]["content"] or ""
    except Exception: reply = ""
    return {"wall": round(wall, 2), "prompt": pt, "cached": ca, "gen": ct,
            "pct": round(100.0 * ca / pt, 1) if pt else 0.0,
            "prefill_tok_s": round((pt - ca) / wall, 0) if wall > 0 else None,
            "gen_tok_s": round(ct / wall, 1) if wall > 0 and ct else None,
            "reply": reply}

def conc(fns):
    out = [None] * len(fns)
    def w(i): out[i] = fns[i]()
    th = [threading.Thread(target=w, args=(i,)) for i in range(len(fns))]
    t0 = time.time()
    for t in th: t.start()
    for t in th: t.join()
    return {"total_wall": round(time.time() - t0, 2), "each": out}

res = {"tag": TAG, "parallel": PAR}

# health probe only unless told to go deep
probe = call([{"role": "user", "content": "Say ready."}], max_tokens=8)
res["probe"] = probe
print("  probe: %s" % json.dumps(probe)[:160], flush=True)
if not DEEP:
    json.dump(res, open(OUT, "w"), indent=1)
    print("wrote", OUT, flush=True)
    raise SystemExit

hist = {i: [{"role": "user", "content": SEEDS[i]}] for i in range(NSESS)}

print("  --- cold prefill at depth (%d words each) ---" % WORDS, flush=True)
res["cold"] = []
for i in range(NSESS):
    r = call(hist[i])
    res["cold"].append(r)
    if "error" in r:
        print("    S%d ERROR %s" % (i, r["error"]), flush=True); continue
    print("    S%d cold prompt=%d wall=%ss prefill=%s tok/s" % (
        i, r["prompt"], r["wall"], r["prefill_tok_s"]), flush=True)
    hist[i].append({"role": "assistant", "content": r.get("reply") or ""})
    hist[i].append({"role": "user", "content": "Name the first word."})

print("  --- warm generation at depth, 1 active ---", flush=True)
res["warm_1"] = []
for i in range(NSESS):
    r = call(hist[i])
    res["warm_1"].append(r)
    print("    S%d warm %5.1f%% cached wall=%ss gen=%s tok/s" % (
        i, r.get("pct", -1), r.get("wall"), r.get("gen_tok_s")), flush=True)

print("  --- warm generation, 2 concurrent ---", flush=True)
res["warm_2"] = conc([(lambda i=i: call(hist[i])) for i in (0, 1)])
print("    total_wall=%ss each=%s" % (res["warm_2"]["total_wall"],
      [(e.get("wall"), e.get("pct"), e.get("gen_tok_s")) for e in res["warm_2"]["each"]]), flush=True)

print("  --- warm generation, 4 concurrent ---", flush=True)
res["warm_4"] = conc([(lambda i=i: call(hist[i])) for i in range(NSESS)])
print("    total_wall=%ss each=%s" % (res["warm_4"]["total_wall"],
      [(e.get("wall"), e.get("pct"), e.get("gen_tok_s")) for e in res["warm_4"]["each"]]), flush=True)

json.dump(res, open(OUT, "w"), indent=1)
print("wrote", OUT, flush=True)
