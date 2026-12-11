#!/bin/bash
# pi-ed 2026-12-12: verify the RUNNING artifact reflects current source.
#
# Why: a background job (rebuild-clean.sh) printed "build_exit=0" and
# "absent from binary: good, artifact matches source" -- but its own log shows
# "cargo: command not found", i.e. no build ran at all. The script had the exact
# bug documented in my investigation write-up: `cargo build ... | tail -4; echo $?`
# reports TAIL's exit status, so a failed build looks like success.
#
# So the claim "artifact matches source" was never actually tested. This checks it
# for real: does any FORCE_CLIP remain in source, is the binary newer than every
# .rs file, and does the live process's executable match that binary?
set -u
cd /home/edward/src/RustingStrata

echo "=== cargo reachable in this shell? ==="
command -v cargo || echo "*** no cargo on PATH here"

echo "=== FORCE_CLIP left in source? ==="
hits=$(grep -rn 'FORCE_CLIP' --include=*.rs src/ 2>/dev/null | wc -l)
echo "  matches in src/: $hits"
[ "$hits" -gt 0 ] && grep -rn 'FORCE_CLIP' --include=*.rs src/ | head -5

echo "=== artifact vs source freshness ==="
BIN=target/release/rustingstrata
if [ ! -e "$BIN" ]; then echo "*** NO BINARY at $BIN"; exit 1; fi
stat -c '  binary mtime: %y' "$BIN"
newer=$(find src -name '*.rs' -newer "$BIN" 2>/dev/null)
if [ -n "$newer" ]; then
  echo "*** SOURCE IS NEWER THAN THE BINARY (binary is stale):"
  echo "$newer" | head -5
else
  echo "  binary is newer than every .rs under src/ -> artifact reflects current source"
fi

echo "=== does the built binary still carry the test flag? ==="
n=$(strings "$BIN" 2>/dev/null | grep -cx 'STRATA_FORCE_CLIP')
echo "  STRATA_FORCE_CLIP occurrences: ${n:-0}  (0 = clean)"

echo "=== is the LIVE process running that binary? ==="
pid=$(pgrep -f 'rustingstrata serve' | head -1)
if [ -z "$pid" ]; then echo "*** nothing running"; exit 1; fi
live=$(readlink -f "/proc/$pid/exe" 2>/dev/null)
built=$(readlink -f "$BIN")
echo "  pid $pid exe : $live"
echo "  built binary: $built"
if [ "$live" = "$built" ]; then echo "  -> SAME FILE, live process is the verified artifact"
else echo "*** DIFFERENT: live process is not $built"; fi

echo "=== and does that file still contain the flag? (checks the loaded image, not a rebuild) ==="
if [ -n "$live" ] && [ -e "$live" ]; then
  m=$(strings "$live" 2>/dev/null | grep -cx 'STRATA_FORCE_CLIP')
  echo "  STRATA_FORCE_CLIP in the RUNNING image: ${m:-0}  (0 = clean)"
fi

echo "=== did the stale job's build actually happen? ==="
echo "  binary mtime vs the rebuild-clean.sh run (~01:31 server time tonight):"
stat -c '  %y' "$BIN"