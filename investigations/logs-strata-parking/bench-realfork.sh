#!/bin/bash
# pi-ed 2026-12-12: faithful fork test, in the production sampling config (parallel 1, mtp 2)
# and the MTP-off control.
set -u
export PATH="$HOME/.cargo/bin:$PATH"
cd /home/edward
BIN=./src/RustingStrata/target/release/rustingstrata
MODEL=/home/edward/.local/share/rusting_strata/models/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf
MMPROJ=/home/edward/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/85a51187d937d87d799be9a10fa30732ee31432c/mmproj-F16.gguf
PC=/tmp/strata-bench-pc
SAVE=/tmp/realfork-results; mkdir -p "$SAVE"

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

run_one() {
  local TAG="$1" PAR="$2" MTP="$3"
  pkill -f 'rustingstrata serve'; sleep 3
  rm -f "$PC"
  local LOG=/tmp/realfork-$TAG.log; : > "$LOG"
  echo
  echo "########## $TAG (parallel=$PAR mtp=$MTP) - production-like ##########"
  setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
    STRATA_VISION_CPU=1 STRATA_VERBOSE=1 \
    $BIN serve --addr 0.0.0.0:8087 --api-key "${STRATA_API_KEY:?}" \
    --backend hip --gpu --ctx 131072 --kv turbo3 --mtp "$MTP" --parallel "$PAR" \
    --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.01 --presence-penalty 1.5 --repeat-penalty 1.0 \
    --chunk 2048 --vram-margin 64 --cache-ram 32768 --prompt-cache "$PC" \
    --model $MODEL --mmproj $MMPROJ >> "$LOG" 2>&1 &
  for i in $(seq 1 120); do
    [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' localhost:8087/v1/models -H "Authorization: Bearer $STRATA_API_KEY")" = 200 ] && break
    pgrep -f 'rustingstrata serve' >/dev/null || { echo "*** died"; return 1; }
    sleep 2
  done
  for i in $(seq 1 150); do grep -aq "GPU memory:" "$LOG" && break; sleep 2; done
  grep -a "settings:" "$LOG" | head -1
  BENCH_PORT=8087 BENCH_TAG="$TAG" BENCH_LOG="$LOG" python3 /tmp/bench-realfork.py 2>&1 | tee "$SAVE/$TAG.txt"
  cp "$LOG" "$SAVE/$TAG-server.log" 2>/dev/null || true
  cp "/tmp/realfork-$TAG.json" "$SAVE/" 2>/dev/null || true
}

run_one prod_p1mtp2 1 2
run_one ctrl_p1mtp0 1 0

echo
echo "=== restoring 8088 ==="
restore_8088
echo "window end $(date -u +%FT%TZ)"