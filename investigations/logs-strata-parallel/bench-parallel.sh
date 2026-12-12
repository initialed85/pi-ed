#!/bin/bash
# pi-ed 2026-12-12: isolated --parallel benchmark on edward@192.168.11.128.
# Authorisation: Ed - "alright, can you please isolate rustingstrata for your own use
# (edward@192.168.11.128) e.g. re-run it on port 8087 or something". home-ops auto-swaps to
# sushi via rooter/auto while 8088 is down, so stopping it does not strand them.
#
# Isolation is real this time: my own port (8087), my own prompt-cache file, my own log in
# append mode, and NOTHING else running on the GPU.
set -u
export PATH="$HOME/.cargo/bin:$PATH"
cd /home/edward
BIN=./src/RustingStrata/target/release/rustingstrata
MODEL=/home/edward/.local/share/rusting_strata/models/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf
MMPROJ=/home/edward/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/85a51187d937d87d799be9a10fa30732ee31432c/mmproj-F16.gguf
PC=/tmp/strata-bench-pc          # mine, not theirs
SAVE=/tmp/bench-results; mkdir -p "$SAVE"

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
      echo "8088 restored after ${i}s (pid $(pgrep -f 'rustingstrata serve'|head -1))"; return 0; }
    sleep 2
  done
  echo "*** 8088 RESTORE FAILED"; return 1
}

pkill -f 'rustingstrata serve'; sleep 3
echo "=== GPU before my runs ==="
/opt/rocm/bin/rocm-smi --showmeminfo vram 2>/dev/null | grep -i used | head -2

for P in 1 2 4; do
  pkill -f 'rustingstrata serve'; sleep 3
  rm -f "$PC"
  LOG=/tmp/bench-p$P.log; : > "$LOG"
  echo
  echo "##################### --parallel $P #####################"
  setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
    STRATA_VISION_CPU=1 STRATA_VERBOSE=1 \
    $BIN serve --addr 0.0.0.0:8087 --api-key "${STRATA_API_KEY:?}" \
    --backend hip --gpu --ctx 131072 --kv turbo3 --mtp 2 --parallel "$P" \
    --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.01 --presence-penalty 1.5 --repeat-penalty 1.0 \
    --chunk 2048 --vram-margin 64 --cache-ram 32768 --prompt-cache "$PC" \
    --model $MODEL --mmproj $MMPROJ >> "$LOG" 2>&1 &

  up=no
  for i in $(seq 1 120); do
    if [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' localhost:8087/v1/models -H "Authorization: Bearer $STRATA_API_KEY")" = 200 ] && pgrep -f 'rustingstrata serve' >/dev/null; then
      up=yes; echo "parallel $P: up after ${i}s"; break
    fi
    pgrep -f 'rustingstrata serve' >/dev/null || { echo "*** parallel $P: process DIED - VRAM limit?"; grep -aiE 'error|vram|out of memory|too little' "$LOG" | tail -6; break; }
    sleep 2
  done
  if [ "$up" != yes ]; then echo "parallel $P: SKIPPED (did not start)"; continue; fi

  echo "--- startup budget lines (KV per slot, experts resident, notices) ---"
  grep -aE 'GPU memory:|settings:|--parallel|--mtp' "$LOG" | head -6
  echo "--- VRAM with parallel $P ---"
  /opt/rocm/bin/rocm-smi --showmeminfo vram 2>/dev/null | grep -i used | head -2

  BENCH_PORT=8087 BENCH_PARALLEL="$P" BENCH_LOG="$LOG" \
    python3 /tmp/bench-harness.py 2>&1 | tee "$SAVE/p$P.txt"

  echo "--- VRAM after bench ---"
  /opt/rocm/bin/rocm-smi --showmeminfo vram 2>/dev/null | grep -i used | head -2
  cp "$LOG" "$SAVE/p$P-server.log" 2>/dev/null || true
done

echo
echo "=== restoring 8088 for the fleet ==="
restore_8088
echo "=== done ==="