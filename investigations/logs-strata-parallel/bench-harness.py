#!/usr/bin/env python3
"""pi-ed 2026-12-12: measure --parallel on rustingstrata, isolated on port 8087.

The driver restarts the server per --parallel value, so S1 is genuinely cold each time.

Scenarios:
  S1 cold       one ~7k-token prompt, first request on a fresh instance (prefill cost)
  S2 warm       same prompt again immediately (expect ~100% cached)
  S3 concurrent N=parallel clients fire the same prompt together (batching vs queueing)
  S4 displace   A sends 7k; B sends a 40k prompt; A sends 7k again -> does another
                session's park displace A's state?
  S5 decode     short prompt, 128 tokens (pure decode rate; MTP on/off shows here)

CPU and GPU sampled every 0.5 s, summarised per scenario.
"""
import json, os, sys, time, hashlib, threading, subprocess, urllib.request

PORT = int(os.environ.get("BENCH_PORT", "8087"))
PAR = os.environ.get("BENCH_PARALLEL", "?")
URL = "http://127.0.0.1:%d/v1/chat/completions" % PORT
KEY = os.environ["STRATA_API_KEY"]
LOG = os.environ.get("BENCH_LOG", "/tmp/bench.log")

def words(n):
    return " ".join(hashlib.sha256(str(i).encode()).hexdigest()[:6] for i in range(n))

P8K = words(1150)
P40K = words(6500)
SHORT = "Say the single word: ready."
ASK = "\n\nIn three words, what is this text?"

def call(text, max_tokens=48, timeout=900):
    body = json.dumps({"model": "qwen4",
                       "messages": [{"role": "user", "content": text}],
                       "max_tokens": max_tokens, "temperature": 0}).encode()
    req = urllib.request.Request(URL, data=body, headers={
        "Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            d = json.loads(r.read())
    except Exception as e:
        return {"error": "%s: %s" % (type(e).__name__, str(e)[:120]),
                "wall": round(time.time() - t0, 2)}
    wall = time.time() - t0
    u = d.get("usage") or {}
    pt = u.get("prompt_tokens") or 0
    cached = (u.get("prompt_tokens_details") or {}).get("cached_tokens") or 0
    ct = u.get("completion_tokens") or 0
    return {"wall": round(wall, 2), "prompt": pt, "cached": cached,
            "cache_pct": round(100.0 * cached / pt, 1) if pt else 0.0,
            "completion": ct,
            "decode_tps": round(ct / wall, 1) if wall > 0 and ct else None}

_samples = []
_stop = threading.Event()

def _cpu_times():
    with open("/proc/stat") as f:
        v = [int(x) for x in f.readline().split()[1:]]
    idle = v[3] + (v[4] if len(v) > 4 else 0)
    return sum(v), idle

def _gpu_use():
    try:
        out = subprocess.run(["/opt/rocm/bin/rocm-smi", "--showuse"],
                             capture_output=True, text=True, timeout=5).stdout
        for line in out.splitlines():
            if "GPU use" in line:
                return float(line.split(":")[-1].strip().rstrip("%"))
    except Exception:
        pass
    return None

def sampler():
    while not _stop.is_set():
        t0, i0 = _cpu_times()
        g = _gpu_use()
        time.sleep(0.5)
        t1, i1 = _cpu_times()
        dt, di = t1 - t0, i1 - i0
        _samples.append((round(100.0 * (dt - di) / dt, 1) if dt else 0.0, g))

def begin():
    _samples.clear()

def end():
    c = sorted(s[0] for s in _samples)
    g = sorted(s[1] for s in _samples if s[1] is not None)
    if not c:
        return {}
    return {"cpu_med": c[len(c) // 2], "cpu_max": c[-1],
            "gpu_med": g[len(g) // 2] if g else None,
            "gpu_max": g[-1] if g else None, "samples": len(c)}

def log_mark():
    try:
        return sum(1 for _ in open(LOG, errors="ignore"))
    except FileNotFoundError:
        return 0

def log_since(mark):
    out = {}
    try:
        lines = open(LOG, errors="ignore").readlines()[mark:]
    except Exception:
        return out
    for ln in lines:
        if "expert hit rate" in ln:
            out["expert_hit_rate"] = ln.split("expert hit rate")[-1].strip().split()[0]
        if "expert traffic:" in ln:
            out["expert_traffic"] = ln.split("expert traffic:")[-1].strip()[:80]
    return out

results = []

def run(name, fn):
    begin(); mark = log_mark()
    try:
        res = fn()
    except Exception as e:
        res = {"error": "%s: %s" % (type(e).__name__, e)}
    time.sleep(0.4)
    rec = {"scenario": name, "result": res}
    rec.update(end()); rec.update(log_since(mark))
    results.append(rec)
    print("  %-16s cpu_med=%s gpu_med=%s hit=%s" % (
        name, rec.get("cpu_med"), rec.get("gpu_med"), rec.get("expert_hit_rate")), flush=True)
    print("      %s" % json.dumps(res)[:400], flush=True)

def s1(): return [call(P8K + ASK)]
def s2(): return [call(P8K + ASK)]

def s3():
    n = max(1, int(PAR))
    out = [None] * n
    peak = {"cpu": 0.0, "gpu": 0.0}
    def worker(i):
        out[i] = call(P8K + ASK)
    th = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
    t0 = time.time()
    for t in th: t.start()
    for t in th: t.join()
    return {"clients": n, "total_wall": round(time.time() - t0, 2), "each": out}

def s4():
    a1 = call(P8K + ASK)
    b = call(P40K + ASK)
    a2 = call(P8K + ASK)
    return {"A_first": a1, "B_other_session": b, "A_after_B": a2}

def s5(): return [call(SHORT, max_tokens=128)]

print("=== parallel=%s port=%d ===" % (PAR, PORT), flush=True)
threading.Thread(target=sampler, daemon=True).start()
for name, fn in (("S1_cold_7k", s1), ("S2_warm_7k", s2), ("S3_concurrent", s3),
                 ("S4_displacement", s4), ("S5_decode", s5)):
    run(name, fn)
_stop.set()
out = "/tmp/bench-p%s.json" % PAR
json.dump(results, open(out, "w"), indent=1)
print("wrote", out, flush=True)
