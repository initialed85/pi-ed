#!/usr/bin/env python3
"""pi-ed 2026-12-12: parking behaviour under --parallel, and fork-workflow reuse.

Part 1 - parking (Ed: "establish parking behaviour", 4 sessions, parallel 2):
  P1 four distinct sessions park sequentially
  P2 each re-requests -> which still hit? (owner is the SLOT, so 4 sessions on 2 slots
     means two sessions share an owner)
  P3 the four fire concurrently (saturating the slots), then P4 re-request again
  I1 does an IMAGE request drop another session's parked state? This is the PR #332
     bug class (forget_saved used to clear the process-wide parked list)

Part 2 - fork workflow (Ed: big context in cache, fork into two live sessions, prompt
each separately, and both should ride the shared prefix, prefilling only the delta):
  F1 park big context C, then two separate forks C+tail_a / C+tail_b
  F2 both forks live at once (concurrent)
  F3 re-send C alone (SHORTER than the parked state: on a hybrid model clip_safe
     refuses to clip recurrent state, so this is the case to watch)
"""
import json, os, sys, time, base64, zlib, struct, hashlib, threading, urllib.request

PORT = int(os.environ.get("BENCH_PORT", "8087"))
PAR = os.environ.get("BENCH_PARALLEL", "?")
URL = "http://127.0.0.1:%d/v1/chat/completions" % PORT
KEY = os.environ["STRATA_API_KEY"]
LOG = os.environ.get("BENCH_LOG", "/tmp/park.log")
OUT = "/tmp/park-p%s.json" % PAR

def words(n, seed="x"):
    return " ".join(hashlib.sha256((seed + str(i)).encode()).hexdigest()[:6] for i in range(n))

# distinct sessions, all the same size so a miss is unmistakable
S = [words(1150, "sess%d" % i) for i in range(4)]
FORK = words(2200, "fork")          # ~13k tokens: "the big context already in KV"
TAILS = [ "\n\nName the FIRST word of the text above.",
          "\n\nName the LAST word of the text above.",
          "\n\nIn exactly three words, what kind of text is this?",
          "\n\nReply with the single word: yes." ]

def png(w, h, rgb):
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))

IMG_B64 = base64.b64encode(png(192, 192, (200, 40, 40))).decode()

def call(text=None, image=False, max_tokens=48, timeout=900):
    if image:
        content = [{"type": "text", "text": "In three words, what colour is this image?"},
                   {"type": "image_url", "image_url": {"url": "data:image/png;base64," + IMG_B64}}]
    else:
        content = text
    body = json.dumps({"model": "qwen4",
                       "messages": [{"role": "user", "content": content}],
                       "max_tokens": max_tokens, "temperature": 0}).encode()
    req = urllib.request.Request(URL, data=body, headers={
        "Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            d = json.loads(r.read())
    except Exception as e:
        return {"error": "%s: %s" % (type(e).__name__, str(e)[:100]),
                "wall": round(time.time() - t0, 2)}
    wall = time.time() - t0
    u = d.get("usage") or {}
    pt = u.get("prompt_tokens") or 0
    cached = (u.get("prompt_tokens_details") or {}).get("cached_tokens") or 0
    return {"wall": round(wall, 2), "prompt": pt, "cached": cached,
            "cache_pct": round(100.0 * cached / pt, 1) if pt else 0.0}

def log_mark():
    try: return sum(1 for _ in open(LOG, errors="ignore"))
    except FileNotFoundError: return 0

def log_since(mark, want="cache_begin"):
    try: lines = open(LOG, errors="ignore").readlines()[mark:]
    except Exception: return []
    return [ln.rstrip()[:220] for ln in lines if want in ln]

results = []
def rec(name, fn):
    mark = log_mark()
    try:
        val = fn()
    except Exception as e:
        val = {"error": "%s: %s" % (type(e).__name__, e)}
    time.sleep(0.3)
    entry = {"scenario": name, "result": val, "begin": log_since(mark)}
    results.append(entry)
    print("  %-22s %s" % (name, json.dumps(val)[:340]), flush=True)
    for ln in entry["begin"][:6]:
        print("      | %s" % (ln[11:] if len(ln) > 11 else ln), flush=True)

def concurrent(n, fn_list):
    out = [None] * n
    def w(i): out[i] = fn_list[i]()
    th = [threading.Thread(target=w, args=(i,)) for i in range(n)]
    t0 = time.time()
    for t in th: t.start()
    for t in th: t.join()
    return {"total_wall": round(time.time() - t0, 2), "each": out}

print("=== parking/fork behaviour, parallel=%s port=%d ===" % (PAR, PORT), flush=True)

# ---------- Part 1: parking across sessions ----------
rec("P1_park_4_seq", lambda: [call(s + "\n\nIn three words, what is this?") for s in S])
rec("P2_rehit_4_seq", lambda: [call(s + "\n\nIn three words, what is this?") for s in S])
rec("P3_fire_4_concurrent", lambda: concurrent(4, [
    (lambda s=s: call(s + "\n\nIn three words, what is this?")) for s in S]))
rec("P4_rehit_4_seq", lambda: [call(s + "\n\nIn three words, what is this?") for s in S])

# ---------- Part 1b: the PR #332 class ----------
rec("I0_park_text", lambda: call(S[0] + "\n\nIn three words, what is this?"))
rec("I1_image_req", lambda: call(image=True))
rec("I2_text_after_image", lambda: call(S[0] + "\n\nIn three words, what is this?"))
rec("I3_image_again", lambda: call(image=True))

# ---------- Part 2: fork workflow ----------
rec("F0_park_big_ctx", lambda: call(FORK + "\n\nReply with the single word: yes."))
rec("F1_fork_a", lambda: call(FORK + TAILS[0]))
rec("F1_fork_b", lambda: call(FORK + TAILS[1]))
rec("F2_forks_concurrent", lambda: concurrent(2, [
    (lambda t=TAILS[2]: call(FORK + t)), (lambda t=TAILS[3]: call(FORK + t))]))
rec("F3_resend_C_alone", lambda: call(FORK))
rec("F4_forks_again", lambda: [call(FORK + TAILS[0]), call(FORK + TAILS[1])])

json.dump(results, open(OUT, "w"), indent=1)
print("wrote", OUT, flush=True)
