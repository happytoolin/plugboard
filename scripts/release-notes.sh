#!/bin/sh
# Print a version's section of CHANGELOG.md, without its heading. Fails when there is none.
#   scripts/release-notes.sh 0.2.0
set -eu
cd "$(dirname "$0")/.."
version=${1:?usage: scripts/release-notes.sh X.Y.Z}
notes=$(awk -v heading="## $version" '/^## / { on = ($0 == heading || index($0, heading " ") == 1); next } on' CHANGELOG.md)
if [ -z "$(printf '%s' "$notes" | tr -d '[:space:]')" ]; then
	echo "CHANGELOG.md has nothing under \"## $version\". Write what changed there first." >&2
	exit 1
fi
printf '%s\n' "$notes" | sed '/./,$!d'
