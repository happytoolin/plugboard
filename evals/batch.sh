#!/bin/bash
# Runs one comparison batch in the background: Claude Code (Sonnet, Haiku) and Pi (direct), each
# variant given as name=daemonSrcDir.
#   evals/batch.sh <out dir> <reps> name=src [name=src …]
set -u
OUT=$1; REPS=$2; shift 2
VARIANTS=()
for v in "$@"; do VARIANTS+=(--variant "$v"); done
E="$(dirname "$0")/run.ts"
mkdir -p "$OUT"
bun "$E" --harness claude --model sonnet "${VARIANTS[@]}" --reps "$REPS" --parallel 4 --out "$OUT/claude-sonnet" > "$OUT/claude-sonnet.log" 2>&1 &
bun "$E" --harness claude --model haiku "${VARIANTS[@]}" --reps "$REPS" --parallel 3 --out "$OUT/claude-haiku" > "$OUT/claude-haiku.log" 2>&1 &
bun "$E" --harness pi --exposure direct "${VARIANTS[@]}" --reps "$REPS" --parallel 3 --out "$OUT/pi-direct" > "$OUT/pi-direct.log" 2>&1 &
wait
echo done > "$OUT/DONE"
