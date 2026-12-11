#!/bin/bash
# pi-ed 2026-12-12: is unpark_clipped SOUND?
#
# Method: identical request sequence, twice. Once with STRATA_FORCE_CLIP unset (the shipped guard
# refuses to clip a state carrying recurrent buffers, so the engine re-prefills), once with it set
# (the parked state is clipped to the shared prefix and restored). Temperature is pinned to 0 per
# request because the server's own defaults are --temp 1.0 --top-p 0.95, and determinism was
# verified at temp 0 only (3/3 identical runs, cold==warm on an 8k prompt).
#
# If clipping is sound the two arms must agree byte-for-byte. Any difference is evidence the guard
# is right to refuse, i.e. that restoring a truncated recurrent state corrupts the continuation.
set -u
cd /home/edward

BIN=./src/RustingStrata/target/release/rustingstrata
MODEL=/home/edward/.local/share/rusting_strata/models/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf
MMPROJ=/home/edward/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/85a51187d937d87d799be9a10fa30732ee31432c/mmproj-F16.gguf

start() { # $1 = log tag, $2 = "clip" or "noclip"
  pkill -f "rustingstrata serve"; sleep 3
  [ -f /tmp/strata-8088.log ] && cp -a /tmp/strata-8088.log "/tmp/strata-8088.log.$(date +%Y%m%d-%H%M%S)"
  local extra=""
  [ "$2" = "clip" ] && extra="STRATA_FORCE_CLIP=1"
  setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
    STRATA_VISION_CPU=1 STRATA_VERBOSE=1 $extra \
    $BIN serve --addr 0.0.0.0:8088 --api-key ${STRATA_API_KEY:?set STRATA_API_KEY} --backend hip --gpu \
    --ctx 131072 --kv turbo3 --mtp 2 --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.01 \
    --presence-penalty 1.5 --repeat-penalty 1.0 --chunk 2048 --vram-margin 64 --cache-ram 32768 \
    --prompt-cache /tmp/strata-inst-pc --model $MODEL --mmproj $MMPROJ \
    > /tmp/strata-8088.log 2>&1 &
  for i in $(seq 1 60); do
    code=$(curl -s -m 5 -o /dev/null -w "%{http_code}" localhost:8088/v1/models \
      -H "Authorization: Bearer ${STRATA_API_KEY}" 2>/dev/null || true)
    [ "$code" = "200" ] && pgrep -f "rustingstrata serve" >/dev/null \
      && { echo "UP($2) after ${i}s pid $(pgrep -f 'rustingstrata serve' | head -1)"; return 0; }
    sleep 2
  done
  echo "DID NOT COME UP ($2)"; tail -8 /tmp/strata-8088.log; return 1
}

echo "=== arm A: guard as shipped (clip refused) ==="
start A noclipped || exit 1
python3 /tmp/clip-probe.py /tmp/armA.json
cp /tmp/strata-8088.log /tmp/armA.log

echo "=== arm B: STRATA_FORCE_CLIP=1 (clip allowed) ==="
start B clip || exit 1
python3 /tmp/clip-probe.py /tmp/armB.json
cp /tmp/strata-8088.log /tmp/armB.log

echo "=== compare ==="
python3 - <<'PY'
import json,hashlib
def load(p):
    d=json.load(open(p)); return d
a=load('/tmp/armA.json'); b=load('/tmp/armB.json')
print("  step  identical?  charsA charsB   shaA           shaB")
allsame=True
for x,y in zip(a,b):
    same = x['text']==y['text']
    allsame &= same
    print("  %-5s  %-10s  %5d   %5d   %s   %s"%(
        x['step'], "YES" if same else "*** NO ***", len(x['text']),len(y['text']),
        hashlib.sha256(x['text'].encode()).hexdigest()[:14],
        hashlib.sha256(y['text'].encode()).hexdigest()[:14]))
    if not same:
        t1,t2=x['text'],y['text']
        d=next((i for i in range(min(len(t1),len(t2))) if t1[i]!=t2[i]),min(len(t1),len(t2)))
        print("        first diff at char %d"%d)
        print("        noclipped: %r"%t1[max(0,d-60):d+60])
        print("        clipped  : %r"%t2[max(0,d-60):d+60])
print("\n  VERDICT: %s"%("clipping is SOUND on these sequences (outputs identical)"
      if allsame else "clipping CHANGED THE OUTPUT - the guard is right to refuse it"))
PY

echo "=== did arm B actually clip? (evidence from its log) ==="
python3 - <<'PY'
import re
def clean(s): return ''.join(c if 32<=ord(c)<127 else '?' for c in s)
for tag,p in [("A(noclip)",'/tmp/armA.log'),("B(clip)",'/tmp/armB.log')]:
    try: lines=[clean(l) for l in open(p,errors='replace')]
    except Exception as e: print(tag,"no log",e); continue
    reuse=[clean(l) for l in lines if 'cache_begin: reused' in l]
    part=[l for l in reuse if re.search(r'reused (\d+)',l)]
    print("  %s: %d cache_begin lines"%(tag,len(reuse)))
    for l in reuse[-6:]: print("     "+l.split('] ',1)[-1][:120])
PY
echo "=== DONE ==="