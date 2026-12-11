#!/usr/bin/env python3
# pi-ed 2026-12-12: drive ONE arm of the clip-soundness experiment, cleanly.
#
# Identical request sequence in every arm; only the server's env differs. The prompt cache is
# cleared between arms by the driver, because --prompt-cache persists to /tmp/strata-inst-pc across
# restarts and silently warmed arm B in the first (confounded) run.
#
# Sequence: W then P, where W shares a long prefix with P and then diverges.
#   - flag OFF: the parked state from W cannot be clipped (matched < len), so P is re-prefilled
#               in full. This is the ground-truth answer for P.
#   - flag ON : clip_safe is forced true, so the parked state IS clipped to the shared prefix and
#               restored. Same prompt P, same expected answer.
# Sound clipping => the two arms' answers for P are byte-identical.
import json, os, urllib.request, hashlib, random, sys, time

BASE = "http://127.0.0.1:8088/v1/chat/completions"
MODEL = "Qwen4-35B-A3B-UD-Q3_K_XL"

random.seed(1234)
V = "quaternion manganese zeppelin bazaar fjord pyrite waltz gimlet onyx phloem kestrel jigsaw umber vexillology cobalt".split()
BODY = " ".join(random.choice(V) for _ in range(2600))

QUESTION = "\n\nIn exactly five words: what kind of text is this?"
# W: shares the whole of BODY's first half with P, then diverges into different words.
W = BODY[:len(BODY)//2] + " apple banana cherry date elderberry fig grapefruit" + QUESTION
# P: the prompt whose answer we compare across arms. Shares BODY's first half with W, then
# continues with the real tail -- so a parked state from W matches P only part-way.
P = BODY + QUESTION

def gen(prompt, maxtok=48):
    body = json.dumps({"model": MODEL, "messages": [{"role": "user", "content": prompt}],
                       "max_tokens": maxtok, "temperature": 0}).encode()
    r = urllib.request.Request(BASE, data=body, headers={
        "Content-Type": "application/json", "Authorization": "Bearer " + os.environ["STRATA_API_KEY"]})
    with urllib.request.urlopen(r, timeout=300) as f:
        j = json.load(f)
    m = j["choices"][0]["message"]
    txt = (m.get("content") or "") + (m.get("reasoning_content") or "")
    u = j.get("usage", {}) or {}
    det = u.get("prompt_tokens_details") or {}
    return txt, u.get("prompt_tokens"), det.get("cached_tokens", u.get("cached_tokens"))

out = []
for step, p in [("W-park", W), ("P-target", P)]:
    t0 = time.time()
    txt, ptok, cached = gen(p)
    rec = {"step": step, "text": txt, "chars": len(txt),
           "sha": hashlib.sha256(txt.encode()).hexdigest()[:16],
           "secs": round(time.time()-t0, 2), "ptok": ptok, "cached": cached}
    out.append(rec)
    print("  step %-9s chars=%4d sha=%s %6.2fs ptok=%s cached=%s"
          % (step, len(txt), rec["sha"], rec["secs"], ptok, cached))
    if not txt:
        print("  *** EMPTY OUTPUT - arm is measuring nothing")

json.dump(out, open(sys.argv[1], "w"), indent=1)
print("  wrote %s" % sys.argv[1])