#!/bin/bash
# Re-check the flag with the UNANCHORED detector. My investigation write-up documents that
# `strings x | grep -cx 'STRATA_FORCE_CLIP'` is a FALSE NEGATIVE detector: in .rodata the name
# sits adjacent to other strings so no line equals it exactly. verify-artifact.sh used that
# broken form and printed "0 = clean", which proves nothing. Compare both forms side by side.
cd /home/edward/src/RustingStrata
BIN=target/release/rustingstrata
echo "=== detector comparison on the CURRENT binary ==="
echo "  anchored   grep -cx '^STRATA_FORCE_CLIP$' : $(strings $BIN | grep -cx 'STRATA_FORCE_CLIP')"
echo "  UNANCHORED grep -c  FORCE_CLIP            : $(strings $BIN | grep -c 'FORCE_CLIP')"
echo "  any 'STRATA_' test-only env names present : $(strings $BIN | grep -o 'STRATA_[A-Z_]*' | sort -u | tr '\n' ' ')"
echo
echo "=== control: does the detector fire on a binary that DOES contain it? ==="
ctl=$(find /home/edward -name 'rustingstrata' -type f -path '*target*' 2>/dev/null | head -5)
for f in $ctl; do
  printf '  %-70s anchored=%s unanchored=%s\n' "$(basename $(dirname $(dirname $f)))/$(basename $f)" \
    "$(strings "$f" 2>/dev/null | grep -cx 'STRATA_FORCE_CLIP')" \
    "$(strings "$f" 2>/dev/null | grep -c 'FORCE_CLIP')"
done
