#!/bin/bash
# Every screen of the Mac app in every state, light and dark, from made-up data (app/Sources/Plugboard/Gallery.swift).
# Off screen, beside a running Plugboard: the copy it opens has its own app id, and never talks to the daemon.
#
#   scripts/gallery.sh <dir>             # all of them, as <screen>--<state>.png and <screen>--<state>@dark.png
#   scripts/gallery.sh <dir> discover    # the states whose name has "discover" in it
#
# Discover shows logos when PLUGBOARD_GALLERY_ICONS is a folder of <name>.img files. They aren't in the repository: the
# logo service's terms allow caching, not keeping.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:?usage: scripts/gallery.sh <dir> [filter]}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

swift build --package-path "$root/app" -c release 2>&1 | grep -E 'error:|warning: unused|Compiling|Build complete' | tail -20
bin="$(swift build --package-path "$root/app" -c release --show-bin-path)"

work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT
app="$work/Gallery.app"
mkdir -p "$app/Contents/MacOS"
sdk="$(xcrun --sdk macosx --show-sdk-version)"
# As app/build.sh does, so macOS draws it with the current look.
xcrun vtool -set-build-version macos 15.0 "$sdk" -replace -output "$app/Contents/MacOS/Plugboard" "$bin/Plugboard" 2>/dev/null
cp "$root/app/Info.plist" "$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier dev.plugboard.gallery" "$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Delete :CFBundleURLTypes" "$app/Contents/Info.plist" 2>/dev/null || true
codesign --force --sign - "$app" 2>/dev/null

# Four at a time: the pictures are taken from one window each.
for part in 0 1 2 3; do
	PLUGBOARD_GALLERY="$out" PLUGBOARD_GALLERY_ONLY="${2:-}" PLUGBOARD_GALLERY_PART="$part/4" PLUGBOARD_DEMO_ICONS="$root/docs/screenshots/icons" \
		PLUGBOARD_GALLERY_ICONS="${PLUGBOARD_GALLERY_ICONS:-$HOME/Library/Caches/plugboard-gallery/icons}" PLUGBOARD_SNAPSHOT_SIDEBAR=hidden perl -e 'alarm 200; exec @ARGV' "$app/Contents/MacOS/Plugboard" >"$work/log.$part" 2>&1 || echo "part $part stopped early: $(grep -m1 -iE 'reason|exception|no window' "$work/log.$part" || tail -1 "$work/log.$part")" &
done
wait
cat "$work"/log.* | grep -E '^(no window|fixtures:)' || true
echo "$(find "$out" -name '*.png' | wc -l | tr -d ' ') pictures in $out"
