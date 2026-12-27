#!/bin/sh
# Build Plugboard.app from the Swift package: compile, wrap in a bundle, sign.
#   ./build.sh              build app/build/Plugboard.app for this Mac's architecture
#   ./build.sh --universal  build for arm64 and x86_64 in one binary (releases)
#   ./build.sh --install    also put it in ~/Applications and open it
# The app carries the plug command (Contents/Helpers/plug) and installs it for people who only have the app. It is
# built here, with Bun; PLUG_BINARY uses a plug already built, and PLUG_BINARY=none leaves it out.
# PLUG_SIGN_IDENTITY signs with that certificate (a Developer ID for releases); ad hoc without it.
# PLUG_VERSION and PLUG_BUILD_NUMBER, when set, replace the version and build number in Info.plist.
set -eu
cd "$(dirname "$0")"

install=no
arch=""
for arg in "$@"; do
	case "$arg" in
		--install) install=yes ;;
		--universal) arch="--arch arm64 --arch x86_64" ;;
		*) echo "unknown option: $arg" >&2; exit 2 ;;
	esac
done

# shellcheck disable=SC2086 # $arch is two flags or none
swift build -c release $arch
# shellcheck disable=SC2086
bin=$(swift build -c release $arch --show-bin-path)
app=build/Plugboard.app
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$bin/Plugboard" "$app/Contents/MacOS/Plugboard"
# swift build links with the SDK version set to the minimum macOS (15.0), and macOS draws an app
# that says it was built with an old SDK in the old style: a separate title bar strip that doesn't
# line up with the sidebar. Record the SDK it was really built with, so it gets the current look.
# The 15.0 must match platforms in Package.swift.
sdk=$(xcrun --sdk macosx --show-sdk-version)
xcrun vtool -set-build-version macos 15.0 "$sdk" -replace -output build/Plugboard.versioned "$app/Contents/MacOS/Plugboard"
mv build/Plugboard.versioned "$app/Contents/MacOS/Plugboard"
# Releases go without the names of functions, which only a debugger reads: two thirds of the app's own size.
if [ -n "$arch" ]; then strip -rSTx "$app/Contents/MacOS/Plugboard" 2>/dev/null; fi
cp Info.plist "$app/Contents/Info.plist"
if [ -n "${PLUG_VERSION:-}" ]; then
	/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $PLUG_VERSION" "$app/Contents/Info.plist"
fi
if [ -n "${PLUG_BUILD_NUMBER:-}" ]; then
	/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $PLUG_BUILD_NUMBER" "$app/Contents/Info.plist"
fi
# The icon is an Icon Composer file: SVG layers and icon.json, which Icon Composer opens. actool
# (from Xcode) compiles it into Assets.car, Liquid Glass on macOS 26 and later, and AppIcon.icns for
# earlier versions.
if xcrun --find actool >/dev/null 2>&1; then
	xcrun actool AppIcon.icon --compile "$app/Contents/Resources" --app-icon AppIcon --platform macosx \
		--minimum-deployment-target 15.0 --output-partial-info-plist build/icon-info.plist >/dev/null
else
	echo "warning: actool not found (it comes with Xcode); building without the app icon" >&2
fi
case "${PLUG_BINARY:-}" in
	none) plug="" ;;
	"")
		if command -v bun >/dev/null 2>&1; then
			# shellcheck disable=SC2046 # one flag or none
			bun run --cwd ../daemon build $([ -n "$arch" ] && echo --universal) >/dev/null
			plug=../daemon/dist/plug
		else
			echo "warning: bun not found; building an app that can't install plug itself" >&2
			plug=""
		fi ;;
	*) plug=$PLUG_BINARY ;;
esac
if [ -n "$plug" ]; then
	mkdir -p "$app/Contents/Helpers"
	cp "$plug" "$app/Contents/Helpers/plug"
	# Signed by its own build, with what it needs to run JavaScript; the app's signature below seals it as it is.
	codesign --verify --strict "$app/Contents/Helpers/plug"
	# The licenses of what plug is made of; the daemon's build writes them next to it.
	cp ../LICENSE "$(dirname "$plug")/THIRD_PARTY_NOTICES.txt" "$app/Contents/Resources/"
fi
identity=${PLUG_SIGN_IDENTITY:--}
if [ "$identity" = "-" ]; then
	codesign --force --sign - --options runtime "$app"
else
	# Notarization needs a secure timestamp, which ad hoc signing can't have.
	codesign --force --sign "$identity" --options runtime --timestamp "$app"
fi
echo "Built $app"

if [ "$install" = yes ]; then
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
