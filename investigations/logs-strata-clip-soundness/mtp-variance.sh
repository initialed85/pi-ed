#!/bin/bash
# pi-ed 2026-12-12: is MTP the source of the run-to-run variance?
#
# Established so far: temp 0 per request does NOT reproduce (6/6 distinct), and server-level greedy
# (--temp 0 --top-k 1) does NOT reproduce either (3/3 distinct). So the variance is not sampling.
# Remaining suspects on this box: MTP speculative decoding (--mtp 2, drafts accepted ~70% of the
# time) and expert-cache residency order (STRATA_KV_GROW_MOE + CPU-offloaded experts).
#
# This isolates MTP: same greedy config, --mtp 0, three replicates. If outputs repeat, the
# instrument is restored and clip-restore soundness becomes testable again -- which unblocks t5.
# If they still vary, the suspect moves to expert-cache ordering and that is tested next.
set -u
export PATH="$HOME/.cargo/bin:$PATH"
cd /home/edward
BIN=./src/RustingStrata/target/release/rustingstrata
MODEL=/home/edward/.local/share/rusting_strata/models/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf
MMPROJ=/home/edward/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/85a51187d937d87d799be9a10fa30732ee31432c/mmproj-F16.gguf
PC=/tmp/strata-inst-pc
N=${1:-4}

for i in $(seq 1 "$N"); do
  pkill -f "rustingstrata serve"; sleep 3; rm -rf "$PC"
  setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
    STRATA_VISION_CPU=1 STRATA_VERBOSE=1 \
    $BIN serve --addr 0.0.0.0:8088 --api-key "${STRATA_API_KEY:?set STRATA_API_KEY}" \
    --backend hip --gpu --ctx 131072 --kv turbo3 --mtp 0 --temp 0 --top-p 1.0 --top-k 1 --min-p 0 \
    --presence-penalty 0 --repeat-penalty 1.0 --chunk 2048 --vram-margin 64 \
    --cache-ram 32768 --prompt-cache $PC --model $MODEL --mmproj $MMPROJ \
    > /tmp/nomtp-$i.log 2>&1 &
  up=no
  for k in $(seq 1 60); do
    code=$(curl -s -m 5 -o /dev/null -w "%{http_code}" localhost:8088/v1/models \
      -H "Authorization: Bearer ${STRATA_API_KEY}" 2>/dev/null || true)
    [ "$code" = "200" ] && pgrep -f "rustingstrata serve" >/dev/null && { up=yes; break; }
    sleep 2
  done
  [ "$up" = yes ] || { echo "replicate $i: SERVER DID NOT COME UP"; tail -5 /tmp/nomtp-$i.log; continue; }
  echo -n "replicate $i (--mtp 0, greedy, cold): "
  python3 /tmp/clip-probe2.py "/tmp/nomtp-$i.json" >/dev/null 2>&1 || { echo "probe failed"; continue; }
done

echo "=== does --mtp 0 buy determinism? ==="
python3 - <<'PY'
import json,glob,collections
rows=[]
for f in sorted(glob.glob('/tmp/nomtp-*.json')):
    try: d=json.load(open(f))
    except Exception: continue
    if len(d)>=2: rows.append((f,d[0]['sha'],d[1]['sha']))
if not rows: print("  no replicates"); raise SystemExit
for idx,name in ((1,'W-park'),(2,'P-target')):
    shas=[r[idx] for r in rows]; c=collections.Counter(shas); top,ct=c.most_common(1)[0]
    print("  %-9s: %d runs -> %d distinct (%s x%d)"%(name,len(shas),len(c),top,ct))
    if len(set(shas))==1:
        print("     -> DETERMINISTIC with --mtp 0. MTP was the variance source, and output")
        print("        hashing IS a sound instrument once speculative decoding is off.")
    else:
        print("     -> still varies; MTP is not the cause. Next suspect: expert-cache order")
print("  detail:", [r[2] for r in rows])
PY

echo "=== restore production config ==="
pkill -f "rustingstrata serve"; sleep 3; rm -rf "$PC"
setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
  STRATA_VISION_CPU=1 STRATA_VERBOSE=1 \
  $BIN serve --addr 0.0.0.0:8088 --api-key "${STRATA_API_KEY:?set STRATA_API_KEY}" \
  --backend hip --gpu --ctx 131072 --kv turbo3 --mtp 2 --temp 1.0 --top-p 0.95 --top-k 20 \
  --min-p 0.01 --presence-penalty 1.5 --repeat-penalty 1.0 --chunk 2048 --vram-margin 64 \
  --cache-ram 32768 --prompt-cache $PC --model $MODEL --mmproj $MMPROJ \
  > /tmp/strata-8088.log 2>&1 &
for i in $(seq 1 60); do
  code=$(curl -s -m 5 -o /dev/null -w "%{http_code}" localhost:8088/v1/models -H "Authorization: Bearer ${STRATA_API_KEY}" 2>/dev/null || true)
  [ "$code" = "200" ] && { echo "8088 restored to production config after ${i}s"; exit 0; }
  sleep 2
done
echo "*** restore FAILED"; tail -6 /tmp/strata-8088.log