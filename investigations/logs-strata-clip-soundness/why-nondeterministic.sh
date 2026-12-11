#!/bin/bash
# pi-ed 2026-12-12: why does temp 0 not reproduce?
#
# The noise-floor run showed 6/6 distinct outputs for the same prompt under an identical noclipped
# config. Two candidate explanations, with opposite implications:
#   (a) the server IGNORES per-request temperature and samples at its own --temp 1.0 --top-p 0.95
#       --top-k 20 --min-p 0.01 --presence-penalty 1.5. (Plausible: it already ignores logprobs,
#       which is accepted and returns null.) Then no output-hash test can ever work per-request,
#       but a server started GREEDY would be reproducible and the instrument becomes usable.
#   (b) the server honours temp 0 but something else is nondeterministic (expert-cache eviction
#       order, MTP draft acceptance). Then greedy-at-the-server would not help either.
#
# This run: restart with --temp 0 (server-level greedy), then send the identical probe twice.
set -u
export PATH="$HOME/.cargo/bin:$PATH"
cd /home/edward
BIN=./src/RustingStrata/target/release/rustingstrata
MODEL=/home/edward/.local/share/rusting_strata/models/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf
MMPROJ=/home/edward/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/85a51187d937d87d799be9a10fa30732ee31432c/mmproj-F16.gguf
PC=/tmp/strata-inst-pc

start_greedy() {
  pkill -f "rustingstrata serve"; sleep 3
  rm -rf "$PC"
  setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
    STRATA_VISION_CPU=1 STRATA_VERBOSE=1 \
    $BIN serve --addr 0.0.0.0:8088 --api-key "${STRATA_API_KEY:?set STRATA_API_KEY}" \
    --backend hip --gpu --ctx 131072 --kv turbo3 --mtp 2 \
    --temp 0 --top-p 1.0 --top-k 1 --min-p 0 \
    --presence-penalty 0 --repeat-penalty 1.0 --chunk 2048 --vram-margin 64 \
    --cache-ram 32768 --prompt-cache $PC --model $MODEL --mmproj $MMPROJ \
    > /tmp/greedy.log 2>&1 &
  for i in $(seq 1 60); do
    code=$(curl -s -m 5 -o /dev/null -w "%{http_code}" localhost:8088/v1/models \
      -H "Authorization: Bearer ${STRATA_API_KEY}" 2>/dev/null || true)
    [ "$code" = "200" ] && pgrep -f "rustingstrata serve" >/dev/null && { echo "greedy server up after ${i}s"; return 0; }
    sleep 2
  done
  echo "*** greedy server did NOT come up"; tail -6 /tmp/greedy.log; return 1
}

echo "=== does the server echo back the sampling params it used? ==="
start_greedy || exit 1
grep -a "temp\|top_p\|sampling" /tmp/greedy.log | head -5
echo "--- probe run 1 ---"
python3 /tmp/clip-probe2.py /tmp/g1.json
echo "--- probe run 2 (same server, cache now warm) ---"
python3 /tmp/clip-probe2.py /tmp/g2.json
echo "--- probe run 3 after a cold restart of the SAME greedy config ---"
start_greedy || exit 1
python3 /tmp/clip-probe2.py /tmp/g3.json

echo "=== verdict ==="
python3 - <<'PY'
import json,collections
try:
    g=[json.load(open('/tmp/g%d.json'%i)) for i in (1,2,3)]
except Exception as e:
    print("  missing data:",e); raise SystemExit
for step,name in [(0,'W-park'),(1,'P-target')]:
    shas=[d[step]['sha'] for d in g]
    print("  %-9s: %s"%(name, shas))
    if len(set(shas))==1:
        print("     -> REPRODUCIBLE under server-level greedy: output hashing IS a usable")
        print("        instrument, but only when the server is started greedy. Per-request")
        print("        temperature:0 was being ignored.")
    else:
        print("     -> STILL VARIES even with --temp 0 at the server: per-request or")
        print("        server-level greedy does not buy determinism, so no output-hash")
        print("        soundness test is available on this deployment.")
PY

echo "=== restore the production config (--temp 1.0 etc) ==="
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
  [ "$code" = "200" ] && { echo "8088 restored to production sampling after ${i}s"; exit 0; }
  sleep 2
done
echo "*** restore FAILED"; tail -6 /tmp/strata-8088.log