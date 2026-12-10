#!/usr/bin/env bash
# Materialise the bench's private package: pi-ed as it ships, minus the memory extension.
#
# The bench needs "our extensions, without memory", and pi-ed ships them as one package with no per-extension switch,
# so the package is copied and `extensions/graphiti.ts` is dropped. A copy is honest about what it is: the same files
# under the same commit, with one file absent, and `MANIFEST` records the commit it came from so a run can be tied
# back to a build.
set -euo pipefail
cd "$(dirname "$0")"
SRC=${SRC:-/root/.pi/agent/git/github.com/initialed85/pi-ed}
SHA=$(git -C "$SRC" rev-parse HEAD)
rm -rf vendor/pi-ed
mkdir -p vendor
cp -r "$SRC" vendor/pi-ed
rm -rf vendor/pi-ed/.git vendor/pi-ed/node_modules vendor/pi-ed/scratch vendor/pi-ed/hack/vcc-replay/cases vendor/pi-ed/hack/case0/sessions
rm -f vendor/pi-ed/extensions/graphiti.ts
printf '%s\n' "$SHA" > MANIFEST
echo "vendor/pi-ed from $SHA, memory extension removed"
