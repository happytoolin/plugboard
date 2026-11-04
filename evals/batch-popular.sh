#!/bin/bash
# The popular-servers comparison: Plugboard trees against the same servers connected directly.
#   evals/batch-popular.sh <out dir> <reps> name=src [name=src …]
# Claude Code also runs native-all (every tool loaded) and native-search (ToolSearch defers them);
# Pi runs native-codemode (its default) and native-direct.
set -u
OUT=$1; REPS=$2; shift 2
V=()
for v in "$@"; do V+=(--variant "$v"); done
E="$(dirname "$0")/run.ts"
mkdir -p "$OUT"
CLAUDE=("${V[@]}" --variant native-all=native-all --variant native-search=native-search)
bun "$E" --taskset popular --harness claude --model sonnet "${CLAUDE[@]}" --reps "$REPS" --parallel 4 --out "$OUT/claude-sonnet" > "$OUT/claude-sonnet.log" 2>&1 &
bun "$E" --taskset popular --harness claude --model haiku "${CLAUDE[@]}" --reps "$REPS" --parallel 3 --out "$OUT/claude-haiku" > "$OUT/claude-haiku.log" 2>&1 &
bun "$E" --taskset popular --harness pi --exposure direct "${V[@]}" --variant native-codemode=native-codemode --variant native-direct=native-direct --reps "$REPS" --parallel 3 --out "$OUT/pi" > "$OUT/pi.log" 2>&1 &
wait
echo done > "$OUT/DONE"
