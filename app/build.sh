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
# swift build links with the SDK version set to the minimum macOS (15.0), and macOS draws an app
# that says it was built with an old SDK in the old style: a separate title bar strip that doesn't
# line up with the sidebar. Record the SDK it was really built with, so it gets the current look.
# The 15.0 must match platforms in Package.swift.
sdk=$(xcrun --sdk macosx --show-sdk-version)
xcrun vtool -set-build-version macos 15.0 "$sdk" -replace -output build/Plugboard.versioned "$app/Contents/MacOS/Plugboard"
mv build/Plugboard.versioned "$app/Contents/MacOS/Plugboard"
cp Info.plist "$app/Contents/Info.plist"
# The icon is an Icon Composer file: SVG layers and icon.json, which Icon Composer opens. actool
# (from Xcode) compiles it into Assets.car, Liquid Glass on macOS 26 and later, and AppIcon.icns for
# earlier versions.
if xcrun --find actool >/dev/null 2>&1; then
	xcrun actool AppIcon.icon --compile "$app/Contents/Resources" --app-icon AppIcon --platform macosx \
		--minimum-deployment-target 15.0 --output-partial-info-plist build/icon-info.plist >/dev/null
else
	echo "warning: actool not found (it comes with Xcode); building without the app icon" >&2
fi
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
