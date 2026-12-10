#!/usr/bin/env bash
# Start/stop a rustingstrata serve instance for prefix experiments.
#
#   ./strata-box.sh start <port> <prompt-cache-file> <log> [--verbose]
#   ./strata-box.sh stop  <port>
#   ./strata-box.sh status
#
# The flags are the live engine's own (copied from its command line), so an experiment
# renders prompts exactly as the box renders them in service. One instance only: the GPU
# holds one model, so start this after stopping whoever owns :8088.
set -uo pipefail

SRC="$HOME/src/RustingStrata"
BIN="$SRC/target/release/rustingstrata"
MODELS="$HOME/.local/share/rusting_strata/models"
GGUF="$MODELS/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf"
MMPROJ="$HOME/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/85a51187d937d87d799be9a10fa30732ee31432c/mmproj-F16.gguf"

# The API answers 401 without the key, which is still an answer: readiness is "the port
# speaks HTTP", not "the models list is readable".
up() {
	local code
	code=$(curl -s -m 2 -o /dev/null -w "%{http_code}" "http://$1/v1/models" 2>/dev/null)
	[[ "$code" != "000" && -n "$code" ]]
}

cmd="${1:-status}"

case "$cmd" in
start)
	port="${2:?port}"
	store="${3:?prompt-cache file}"
	log="${4:?log file}"
	shift 4
	verbose=0
	[[ "${1:-}" == "--verbose" ]] && verbose=1
	if up "127.0.0.1:$port"; then
		echo "already listening on :$port" >&2
		exit 1
	fi
		cd "$SRC" || exit 1
	STRATA_VERBOSE="$verbose" nohup "$BIN" serve \
		--addr "0.0.0.0:$port" --api-key Password1 --backend hip --gpu \
		--ctx 131072 --kv turbo3 --mtp 2 --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.01 \
		--presence-penalty 1.5 --repeat-penalty 1.0 --chunk 2048 --vram-margin 64 \
		--cache-ram 32768 --prompt-cache "$store" --model "$GGUF" --mmproj "$MMPROJ" \
		>"$log" 2>&1 &
	echo "pid $! on :$port, log $log, store $store"
	for _ in $(seq 1 180); do
		if up "127.0.0.1:$port"; then
			echo "ready on :$port"
			exit 0
		fi
		sleep 1
	done
	echo "did not come up, see $log" >&2
	exit 1
	;;
stop)
	port="${2:?port}"
	pids=$(ss -ltnp 2>/dev/null | grep ":$port\b" | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u)
	if [[ -z "$pids" ]]; then
		echo "nothing listening on :$port"
		exit 0
	fi
	kill $pids 2>/dev/null
	for _ in $(seq 1 60); do
		alive=0
		for p in $pids; do kill -0 "$p" 2>/dev/null && alive=1; done
		[[ $alive -eq 0 ]] && { echo "stopped :$port ($pids)"; exit 0; }
		sleep 1
	done
	kill -9 $pids 2>/dev/null
	echo "killed :$port ($pids)"
	;;
status)
	ps -o pid=,etime=,args= -C rustingstrata 2>/dev/null | cut -c1-160
	ss -ltn 2>/dev/null | grep -E ':(8088|8089|8090|8091)\b' || true
	;;
*)
	sed -n '2,12p' "$0"
	exit 2
	;;
esac
