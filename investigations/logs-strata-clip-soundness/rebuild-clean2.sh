#!/bin/bash
# pi-ed 2026-12-12: actually rebuild from clean source.
# Two bugs in the previous attempt, both fixed here:
#   1. cargo was not on PATH (non-login shell) so the build never ran, yet `build_exit=$?` read the
#      exit of the pipeline's tail and printed 0. Build failure was reported as success.
#   2. the flag check used grep '^STRATA_FORCE_CLIP$'; in .rodata the name sits adjacent to other
#      strings so no line equals it exactly, and the check reported "absent" for a binary that still
#      contained it. Verified: unanchored count is 1, anchored count is 0 on the flagged binary.
set -u
export PATH="$HOME/.cargo/bin:$PATH"
cd /home/edward/src/RustingStrata

echo "=== preconditions ==="
git status --porcelain; echo END_OF_STATUS
echo "source FORCE_CLIP hits: $(grep -c FORCE_CLIP src/gpu_model/prefill.rs || true)"
echo "binary FORCE_CLIP hits (expect 1 before rebuild): $(strings target/release/rustingstrata 2>/dev/null | grep -c FORCE_CLIP || true)"
command -v cargo >/dev/null || { echo "*** NO CARGO"; exit 1; }

pkill -f "rustingstrata serve"; sleep 3
echo "=== build clean (real exit code this time) ==="
set -o pipefail
cargo build --release 2>&1 | tail -4
rc=$?
echo "build_exit=$rc"
[ $rc -ne 0 ] && { echo "*** BUILD FAILED, aborting so we do not start a stale binary"; exit 1; }

echo "=== flag check on the NEW artifact ==="
hits=$(strings target/release/rustingstrata 2>/dev/null | grep -c FORCE_CLIP || true)
echo "binary FORCE_CLIP hits: $hits"
[ "$hits" = "0" ] && echo "clean: artifact matches source" || { echo "*** FLAG STILL IN ARTIFACT"; exit 1; }
echo "artifact mtime: $(date -r target/release/rustingstrata '+%F %T')"

echo "=== start 8088 ==="
cd /home/edward
rm -rf /tmp/strata-inst-pc
setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
  STRATA_VISION_CPU=1 STRATA_VERBOSE=1 \
  ./src/RustingStrata/target/release/rustingstrata serve --addr 0.0.0.0:8088 --api-key ${STRATA_API_KEY:?set STRATA_API_KEY} \
  --backend hip --gpu --ctx 131072 --kv turbo3 --mtp 2 --temp 1.0 --top-p 0.95 --top-k 20 \
  --min-p 0.01 --presence-penalty 1.5 --repeat-penalty 1.0 --chunk 2048 --vram-margin 64 \
  --cache-ram 32768 --prompt-cache /tmp/strata-inst-pc \
  --model /home/edward/.local/share/rusting_strata/models/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf \
  --mmproj /home/edward/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/85a51187d937d87d799be9a10fa30732ee31432c/mmproj-F16.gguf \
  > /tmp/strata-8088.log 2>&1 &
up=no
for i in $(seq 1 60); do
  code=$(curl -s -m 5 -o /dev/null -w "%{http_code}" localhost:8088/v1/models -H "Authorization: Bearer ${STRATA_API_KEY}" 2>/dev/null || true)
  [ "$code" = "200" ] && pgrep -f "rustingstrata serve" >/dev/null && { up=yes; echo "8088 UP after ${i}s pid $(pgrep -f 'rustingstrata serve'|head -1)"; break; }
  sleep 2
done
[ "$up" = yes ] || { echo "*** 8088 DID NOT COME UP"; tail -10 /tmp/strata-8088.log; exit 1; }

echo "=== smoke: generate + confirm no test flag in the RUNNING process env ==="
python3 - <<'PY'
import json,urllib.request,time
b=json.dumps({"model":"Qwen4-35B-A3B-UD-Q3_K_XL","messages":[{"role":"user","content":"Say exactly: hello"}],"max_tokens":16,"temperature":0}).encode()
r=urllib.request.Request("http://127.0.0.1:8088/v1/chat/completions",data=b,
  headers={"Content-Type":"application/json","Authorization":"Bearer ${STRATA_API_KEY}"})
t0=time.time()
with urllib.request.urlopen(r,timeout=300) as f: j=json.load(f)
m=j["choices"][0]["message"]
print("  %.2fs output=%r"%(time.time()-t0,((m.get("content") or "")+(m.get("reasoning_content") or ""))[:100]))
PY
pid=$(pgrep -f "rustingstrata serve"|head -1)
echo "  running pid $pid env FORCE_CLIP: $(tr '\0' '\n' < /proc/$pid/environ 2>/dev/null | grep -c FORCE_CLIP || true) (expect 0)"
echo "=== DONE ==="