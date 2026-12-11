#!/bin/bash
# pi-ed 2026-12-12: measure the NOISE FLOOR of the output-hash instrument.
#
# Why this run exists: in clip-sound2.sh I reported "A1 vs A2 IDENTICAL" for the P-target step and
# treated that as a reproducing control, which licensed the claim "forcing the clip changed the
# output". But in that same run the W-park step -- identical prompt, identical noclipped config,
# cold cache in both arms, and NO clip involved at all since cached=0 -- produced three different
# outputs (shas 2e53419e / 8e16fb0f / 107eaafa).
#
# So the engine is not reliably deterministic run-to-run even at temperature 0. If two arms that
# differ by nothing but luck can disagree, then A1 != B proves nothing about clipping.
#
# This run measures that directly: N replicates of the noclipped arm alone, cold cache each time,
# and reports how often the P-target output repeats. If it varies, the instrument is noise-dominated
# and the earlier clip verdict must be downgraded to inconclusive.
set -u
export PATH="$HOME/.cargo/bin:$PATH"
cd /home/edward

BIN=./src/RustingStrata/target/release/rustingstrata
MODEL=/home/edward/.local/share/rusting_strata/models/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf
MMPROJ=/home/edward/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/85a51187d937d87d799be9a10fa30732ee31432c/mmproj-F16.gguf
PC=/tmp/strata-inst-pc
N=${1:-6}

for i in $(seq 1 "$N"); do
  pkill -f "rustingstrata serve"; sleep 3
  rm -rf "$PC"                                  # cold every replicate
  setsid nohup env -u STRATA_EXPERT_MB ROCM_PATH=/opt/rocm STRATA_KV_HOST=all STRATA_KV_GROW_MOE=1 \
    STRATA_VISION_CPU=1 STRATA_VERBOSE=1 \
    $BIN serve --addr 0.0.0.0:8088 --api-key "${STRATA_API_KEY:?set STRATA_API_KEY}" \
    --backend hip --gpu --ctx 131072 --kv turbo3 --mtp 2 --temp 1.0 --top-p 0.95 --top-k 20 \
    --min-p 0.01 --presence-penalty 1.5 --repeat-penalty 1.0 --chunk 2048 --vram-margin 64 \
    --cache-ram 32768 --prompt-cache $PC --model $MODEL --mmproj $MMPROJ \
    > /tmp/noise-$i.log 2>&1 &
  up=no
  for k in $(seq 1 60); do
    code=$(curl -s -m 5 -o /dev/null -w "%{http_code}" localhost:8088/v1/models \
      -H "Authorization: Bearer ${STRATA_API_KEY}" 2>/dev/null || true)
    [ "$code" = "200" ] && pgrep -f "rustingstrata serve" >/dev/null && { up=yes; break; }
    sleep 2
  done
  [ "$up" = yes ] || { echo "replicate $i: SERVER DID NOT COME UP"; tail -5 /tmp/noise-$i.log; continue; }
  echo -n "replicate $i (noclip, cold): "
  python3 /tmp/clip-probe2.py "/tmp/noise-$i.json" >/dev/null 2>&1 || { echo "probe failed"; continue; }
  python3 - "$i" <<'PY'
import json,sys
i=sys.argv[1]
d=json.load(open('/tmp/noise-%s.json'%i))
for r in d:
    print("  %-9s chars=%4d sha=%s cached=%s"%(r['step'],r['chars'],r['sha'],r['cached']))
PY
done

echo "=== noise floor summary ==="
python3 - <<'PY'
import json,glob,collections
rows=[]
for f in sorted(glob.glob('/tmp/noise-*.json')):
    try: d=json.load(open(f))
    except Exception: continue
    if len(d)<2: continue
    rows.append((f.split('noise-')[1].split('.')[0], d[0]['sha'], d[1]['sha'], d[1]['chars'], d[1]['cached']))
if not rows:
    print("  no replicates collected"); raise SystemExit
print("  n=%d replicates, identical config (noclip), cold cache each time"%len(rows))
# rows are (label, W_sha, P_sha, chars, cached): index 1 = W-park, 2 = P-target.
# This block originally unpacked (step, idx, name) as (0,'W-park',...) and then did r[idx],
# indexing a TUPLE with the string 'W-park' -> TypeError. Data collection was fine; only the
# summary died, which is the worst place for it because that summary is the verdict.
for col,name in ((1,'W-park'),(2,'P-target')):
    shas=[r[col] for r in rows]
    c=collections.Counter(shas)
    top,ct=c.most_common(1)[0]
    print("  %-9s: %d distinct outputs, most common %s x%d of %d -> %s"%(
        name,len(c),top,ct,len(shas),
        "STABLE (instrument usable)" if ct==len(shas) else "*** VARIES (cannot support a verdict) ***"))
print()
w=[r[1] for r in rows]; p=[r[2] for r in rows]
print("  detail W-park : %s"%w)
print("  detail P-targt: %s"%p)
PY

echo "=== leave service up on shipped guard ==="
pgrep -f "rustingstrata serve" >/dev/null && echo "running pid $(pgrep -f 'rustingstrata serve'|head -1)" || echo "*** not running"