#!/usr/bin/env python3
"""pi-ed 2026-12-12: is the parked-state boundary set by MTP, not by --parallel?

The parallel 1/2 comparison was confounded: resolve_flags forces mtp=0 whenever
parallel>1, so "parallel=1 parks prompt+reply, parallel=2 parks prompt-only" could be
either variable. This run holds parallel=1 and turns MTP OFF explicitly, which is the
missing cell.

Also fixes the fork test. The earlier F0 sent C *plus a tail*, so it parked C+tail0 and
no branch could match it. A real fork parks C itself, then branches append different
messages:
  R2  send C alone           (parks the shared ancestor)
  R3  C + tail_a             (should ride C, prefilling only tail_a)
  R4  C + tail_b             (does the ancestor survive R3's park?)
  R5  C + tail_a again
  R6  two branches concurrent
"""
import json, os, time, hashlib, threading, urllib.request

PORT = int(os.environ.get("BENCH_PORT", "8087"))
TAG = os.environ.get("BENCH_TAG", "?")
URL = "http://127.0.0.1:%d/v1/chat/completions" % PORT
KEY = os.environ["STRATA_API_KEY"]
LOG = os.environ.get("BENCH_LOG", "/tmp/fork.log")
OUT = "/tmp/fork-%s.json" % TAG

def words(n, seed):
    return " ".join(hashlib.sha256((seed + str(i)).encode()).hexdigest()[:6] for i in range(n))

P = words(1150, "same")          # one prompt, ~7k, for the repeat test
C = words(2200, "anc")           # the shared ancestor context, ~13k
T = ["\n\nName the FIRST word of the text above.",
     "\n\nName the LAST word of the text above."]

def call(text, max_tokens=48, timeout=900):
    body = json.dumps({"model": "qwen4", "messages": [{"role": "user", "content": text}],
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
    return {"wall": round(wall, 2), "prompt": pt, "cached": ca,
            "pct": round(100.0 * ca / pt, 1) if pt else 0.0}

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
    try: val = fn()
    except Exception as e: val = {"error": str(e)}
    time.sleep(0.3)
    e = {"scenario": name, "result": val, "begin": since(m)}
    res.append(e)
    print("  %-24s %s" % (name, json.dumps(val)[:300]), flush=True)
    for l in e["begin"][:4]:
        print("      | %s" % l[11:], flush=True)

def conc(fns):
    out = [None] * len(fns)
    def w(i): out[i] = fns[i]()
    th = [threading.Thread(target=w, args=(i,)) for i in range(len(fns))]
    t0 = time.time()
    for t in th: t.start()
    for t in th: t.join()
    return {"total_wall": round(time.time() - t0, 2), "each": out}

print("=== tag=%s port=%d : repeat + corrected fork ===" % (TAG, PORT), flush=True)

rec("R1_first_P", lambda: call(P + "\n\nIn three words, what is this?"))
rec("R1_repeat_P", lambda: call(P + "\n\nIn three words, what is this?"))
rec("R1_repeat_P_again", lambda: call(P + "\n\nIn three words, what is this?"))

rec("R2_park_ancestor_C", lambda: call(C))
rec("R3_C_plus_tail_a", lambda: call(C + T[0]))
rec("R4_C_plus_tail_b", lambda: call(C + T[1]))
rec("R5_C_plus_tail_a_again", lambda: call(C + T[0]))
rec("R6_two_branches_concurrent", lambda: conc([
    (lambda: call(C + T[0])), (lambda: call(C + T[1]))]))

json.dump(res, open(OUT, "w"), indent=1)
print("wrote", OUT, flush=True)
