#!/bin/sh
# Build Plugboard.app from the Swift package: compile, wrap in a bundle, sign ad hoc.
#   ./build.sh            build app/build/Plugboard.app
#   ./build.sh --install  also put it in ~/Applications and open it
set -eu
cd "$(dirname "$0")"

swift build -c release
app=build/Plugboard.app
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$(swift build -c release --show-bin-path)/Plugboard" "$app/Contents/MacOS/Plugboard"
cp Info.plist "$app/Contents/Info.plist"
# The icon is drawn by a script, so the repo holds no image files.
[ -f build/AppIcon.icns ] && [ build/AppIcon.icns -nt scripts/make-icon.swift ] || swift scripts/make-icon.swift build
cp build/AppIcon.icns "$app/Contents/Resources/AppIcon.icns"
codesign --force --sign - --options runtime "$app"
echo "Built $app"

if [ "${1:-}" = "--install" ]; then
	mkdir -p "$HOME/Applications"
	target="$HOME/Applications/Plugboard.app"
	# Quit a running copy, then swap the bundle in with a rename (never copy over a signed app in place).
	osascript -e 'tell application id "dev.plugboard.app" to quit' >/dev/null 2>&1 || true
	rm -rf "$target.new"
	ditto "$app" "$target.new"
	rm -rf "$target"
	mv "$target.new" "$target"
	echo "Installed $target"
	open "$target"
fi
