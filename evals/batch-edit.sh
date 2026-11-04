#!/bin/bash
# Agents changing Plugboard (tasks-edit.ts), through Claude Sonnet, Claude Haiku, and Pi:
#   evals/batch-edit.sh <out dir> <reps> name=src [name=src …]
set -u
OUT=$1; REPS=$2; shift 2
V=()
for v in "$@"; do V+=(--variant "$v"); done
E="$(dirname "$0")/edit.ts"
mkdir -p "$OUT"
bun "$E" --harness claude --model sonnet "${V[@]}" --reps "$REPS" --parallel 3 --port-base 43200 --out "$OUT/sonnet" > "$OUT/sonnet.log" 2>&1 &
bun "$E" --harness claude --model haiku "${V[@]}" --reps "$REPS" --parallel 3 --port-base 43400 --out "$OUT/haiku" > "$OUT/haiku.log" 2>&1 &
bun "$E" --harness pi --exposure direct "${V[@]}" --reps "$REPS" --parallel 2 --port-base 43600 --out "$OUT/pi" > "$OUT/pi.log" 2>&1 &
wait
echo done > "$OUT/DONE"
