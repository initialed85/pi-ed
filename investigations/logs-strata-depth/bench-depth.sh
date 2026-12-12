#!/bin/bash
# pi-ed 2026-12-12: how far does --parallel scale, and what does depth cost?
# Sweep parallel 2/4/6/8: capture KV per slot + resident experts + whether it loads.
# Then at parallel 2 and 4, run the deep-context test (4 sessions, ~110k each).
# MTP is dropped per Ed's decision, so --mtp 0 throughout: that isolates the parallel knob.
set -u
export PATH="$HOME/.cargo/bin:$PATH"
cd /home/edward
BIN=./src/RustingStrata/target/release/rustingstrata
MODEL=/home/edward/.local/share/rusting_strata/models/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf
MMPROJ=/home/edward/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/85a51187d937d87d799be9a10fa30732ee31432c/mmproj-F16.gguf
PC=/tmp/strata-bench-pc
SAVE=/tmp/depth-results; mkdir -p "$SAVE"

restore_8088() {
  pkill -f 'rustingstrata serve'; sleep 3
  rm -rf "$PC"
  setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
    STRATA_VISION_CPU=1 STRATA_VERBOSE=1 \
    $BIN serve --addr 0.0.0.0:8088 --api-key "${STRATA_API_KEY:?}" \
    --backend hip --gpu --ctx 131072 --kv turbo3 --mtp 2 --temp 1.0 --top-p 0.95 --top-k 20 \
    --min-p 0.01 --presence-penalty 1.5 --repeat-penalty 1.0 --chunk 2048 --vram-margin 64 \
    --cache-ram 32768 --prompt-cache /tmp/strata-inst-pc --model $MODEL --mmproj $MMPROJ \
    >> /tmp/strata-8088.log 2>&1 &
  for i in $(seq 1 90); do
    [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' localhost:8088/v1/models -H "Authorization: Bearer $STRATA_API_KEY")" = 200 ] && {
      echo "8088 restored at $(date -u +%FT%TZ)"; return 0; }
    sleep 2
  done
  echo "*** restore failed"; return 1
}

pkill -f 'rustingstrata serve'; sleep 3
echo "window start $(date -u +%FT%TZ)"

for P in 2 4 6 8; do
  pkill -f 'rustingstrata serve'; sleep 3
  rm -f "$PC"
  LOG=/tmp/depth-p$P.log; : > "$LOG"
  DEEP=0; [ "$P" = "2" ] || [ "$P" = "4" ] && DEEP=1
  echo
  echo "########## --parallel $P (mtp 0) $([ "$DEEP" = 1 ] && echo '+ DEEP depth test') ##########"
  setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
    STRATA_VISION_CPU=1 STRATA_VERBOSE=1 \
    $BIN serve --addr 0.0.0.0:8087 --api-key "${STRATA_API_KEY:?}" \
    --backend hip --gpu --ctx 131072 --kv turbo3 --mtp 0 --parallel "$P" \
    --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.01 --presence-penalty 1.5 --repeat-penalty 1.0 \
    --chunk 2048 --vram-margin 64 --cache-ram 32768 --prompt-cache "$PC" \
    --model $MODEL --mmproj $MMPROJ >> "$LOG" 2>&1 &

  up=no
  for i in $(seq 1 150); do
    if [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' localhost:8087/v1/models -H "Authorization: Bearer $STRATA_API_KEY")" = 200 ]; then up=yes; break; fi
    pgrep -f 'rustingstrata serve' >/dev/null || { echo "*** parallel $P: process DIED"; grep -aiE 'error|vram|memory|too little' "$LOG" | tail -5; break; }
    sleep 2
  done
  if [ "$up" != yes ]; then echo "parallel $P: FAILED TO START - this is the ceiling"; continue; fi
  for i in $(seq 1 180); do grep -aq "GPU memory:" "$LOG" && break; sleep 2; done

  echo "--- budget at parallel=$P ---"
  grep -a "GPU memory:" "$LOG" | head -1
  BENCH_PORT=8087 BENCH_TAG="p$P" BENCH_PARALLEL="$P" BENCH_DEEP="$DEEP" \
    python3 /tmp/bench-depth.py 2>&1 | tee "$SAVE/p$P.txt"
  cp "$LOG" "$SAVE/p$P-server.log" 2>/dev/null || true
  cp "/tmp/depth-p$P.json" "$SAVE/" 2>/dev/null || true
done

echo
echo "=== restoring 8088 ==="
restore_8088
echo "window end $(date -u +%FT%TZ)"