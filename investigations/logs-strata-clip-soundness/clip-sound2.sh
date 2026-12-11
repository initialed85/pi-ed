#!/bin/bash
# pi-ed 2026-12-12: clip-soundness A/B, take 2 -- confound removed.
#
# Three arms, identical prompt sequence each time:
#   A1 = guard as shipped (clip refused), prompt cache CLEARED  -> ground truth for P
#   A2 = guard as shipped (clip refused), prompt cache CLEARED  -> control: does a cold re-run
#        reproduce A1? If A1 != A2 the comparison is meaningless regardless of clipping, and this
#        says so instead of blaming clip. (This is the control the first run lacked.)
#   B  = STRATA_FORCE_CLIP=1, prompt cache CLEARED              -> clipped restore of the same P
#
# The first run's flaw: --prompt-cache persists to /tmp/strata-inst-pc across restarts, so arm B
# started warm (cached=2613) where arm A started cold (cached=0), and its reuse was an exact match
# that needed no clip. Removing that comparison entirely is the point of this run.
set -u
cd /home/edward

BIN=./src/RustingStrata/target/release/rustingstrata
MODEL=/home/edward/.local/share/rusting_strata/models/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf
MMPROJ=/home/edward/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/85a51187d937d87d799be9a10fa30732ee31432c/mmproj-F16.gguf
PC=/tmp/strata-inst-pc

start() { # $1 label, $2 clip|noclip
  pkill -f "rustingstrata serve"; sleep 3
  rm -rf "$PC"                       # cold prompt cache every arm: no cross-arm warming
  local extra=""; [ "$2" = "clip" ] && extra="STRATA_FORCE_CLIP=1"
  setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
    STRATA_VISION_CPU=1 STRATA_VERBOSE=1 $extra \
    $BIN serve --addr 0.0.0.0:8088 --api-key ${STRATA_API_KEY:?set STRATA_API_KEY} --backend hip --gpu \
    --ctx 131072 --kv turbo3 --mtp 2 --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.01 \
    --presence-penalty 1.5 --repeat-penalty 1.0 --chunk 2048 --vram-margin 64 --cache-ram 32768 \
    --prompt-cache $PC --model $MODEL --mmproj $MMPROJ > /tmp/strata-8088.log 2>&1 &
  for i in $(seq 1 60); do
    code=$(curl -s -m 5 -o /dev/null -w "%{http_code}" localhost:8088/v1/models \
      -H "Authorization: Bearer ${STRATA_API_KEY}" 2>/dev/null || true)
    [ "$code" = "200" ] && pgrep -f "rustingstrata serve" >/dev/null \
      && { echo "UP($1) after ${i}s pid $(pgrep -f 'rustingstrata serve'|head -1) clip=$2"; return 0; }
    sleep 2
  done
  echo "DID NOT COME UP ($1)"; tail -8 /tmp/strata-8088.log; return 1
}

run_arm() { # $1 label, $2 clip|noclip, $3 outjson
  start "$1" "$2" || exit 1
  python3 /tmp/clip-probe2.py "$3" || exit 1
  cp /tmp/strata-8088.log "/tmp/arm$1.log"
}

echo "=== A1: shipped guard, cold cache ==="; run_arm A1 noclipped /tmp/armA1.json
echo "=== A2: shipped guard, cold cache (reproducibility control) ==="; run_arm A2 noclipped /tmp/armA2.json
echo "=== B : STRATA_FORCE_CLIP=1, cold cache ==="; run_arm B clip /tmp/armB.json

python3 - <<'PY'
import json,hashlib
L=lambda p: json.load(open(p))
a1,a2,b=L('/tmp/armA1.json'),L('/tmp/armA2.json'),L('/tmp/armB.json')
def row(n,x,y):
    same=x['text']==y['text']
    print("  %-14s %s  (%d vs %d chars, sha %s / %s)"%(n,"IDENTICAL" if same else "*** DIFFERS ***",
          len(x['text']),len(y['text']),x['sha'],y['sha']))
    if not same:
        t1,t2=x['text'],y['text']
        d=next((i for i in range(min(len(t1),len(t2))) if t1[i]!=t2[i]),min(len(t1),len(t2)))
        print("     first diff @%d"%d)
        print("     1: %r"%t1[max(0,d-70):d+70])
        print("     2: %r"%t2[max(0,d-70):d+70])
    return same
print("\n=== P (the prompt under test) ===")
ctrl=row("A1 vs A2",a1[1],a2[1])
test=row("A1 vs B ",a1[1],b[1])
print("\n=== cache evidence for P ===")
for tag,d in [("A1",a1),("A2",a2),("B ",b)]:
    print("  %s P: ptok=%s cached=%s"%(tag,d[1]['ptok'],d[1]['cached']))
print()
if not ctrl:
    print("  VERDICT: INCONCLUSIVE. The shipped-guard arm does not even reproduce itself across")
    print("  two cold restarts (A1 != A2), so no claim about clipping can be drawn from this run.")
    print("  Something else is non-deterministic; output hashing is not a sound instrument here.")
elif test:
    print("  VERDICT: clipping produced the SAME output as full re-prefill for P, and the control")
    print("  reproduces. Evidence that clipping is sound on this sequence (one sequence only).")
else:
    print("  VERDICT: control reproduces (A1==A2) but forcing the clip CHANGED P's output.")
    print("  That is evidence unpark_clipped corrupts a state carrying recurrent buffers, i.e.")
    print("  clip_safe (615e254) is right to refuse it.")
PY

echo "=== did arm B actually clip P? ==="
python3 - <<'PY'
import re
def clean(s): return ''.join(c if 32<=ord(c)<127 else '?' for c in s)
for tag,p in [("A1",'/tmp/armA1.log'),("B ",'/tmp/armB.log')]:
    try: lines=[clean(l) for l in open(p,errors='replace')]
    except Exception as e: print(tag,"no log",e); continue
    print("  %s:"%tag)
    for l in lines:
        if 'cache_begin: reused' in l or 'reused' in l and 'prompt cache' in l:
            print("     "+l.split('] ',1)[-1][:130])
PY

echo "=== RESTORE: shipped guard, no test flag ==="
pkill -f "rustingstrata serve"; sleep 3
rm -rf "$PC"
setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
  STRATA_VISION_CPU=1 STRATA_VERBOSE=1 \
  $BIN serve --addr 0.0.0.0:8088 --api-key ${STRATA_API_KEY:?set STRATA_API_KEY} --backend hip --gpu \
  --ctx 131072 --kv turbo3 --mtp 2 --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.01 \
  --presence-penalty 1.5 --repeat-penalty 1.0 --chunk 2048 --vram-margin 64 --cache-ram 32768 \
  --prompt-cache $PC --model $MODEL --mmproj $MMPROJ > /tmp/strata-8088.log 2>&1 &
for i in $(seq 1 60); do
  code=$(curl -s -m 5 -o /dev/null -w "%{http_code}" localhost:8088/v1/models -H "Authorization: Bearer ${STRATA_API_KEY}" 2>/dev/null || true)
  [ "$code" = "200" ] && { echo "8088 restored, guard as shipped, no STRATA_FORCE_CLIP (after ${i}s)"; exit 0; }
  sleep 2
done
echo "8088 DID NOT COME UP"; tail -8 /tmp/strata-8088.log