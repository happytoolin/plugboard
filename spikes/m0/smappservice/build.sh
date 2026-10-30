#!/bin/sh
# Build an ad-hoc signed test bundle: PlugboardSpike.app with the compiled plug
# binary and a LaunchAgent plist that runs `plug spike launchd-check`.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
app="$here/../out/PlugboardSpike.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Library/LaunchAgents"

swiftc -O -o "$app/Contents/MacOS/PlugboardSpike" "$here/main.swift"
cp "$repo/daemon/dist/plug" "$app/Contents/MacOS/plug"

cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
	<key>CFBundleIdentifier</key><string>dev.plugboard.spike</string>
	<key>CFBundleName</key><string>PlugboardSpike</string>
	<key>CFBundleExecutable</key><string>PlugboardSpike</string>
	<key>CFBundlePackageType</key><string>APPL</string>
	<key>CFBundleVersion</key><string>1</string>
	<key>CFBundleShortVersionString</key><string>0.0.0</string>
	<key>LSUIElement</key><true/>
</dict></plist>
PLIST

cat > "$app/Contents/Library/LaunchAgents/dev.plugboard.spike-sm.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
	<key>Label</key><string>dev.plugboard.spike-sm</string>
	<key>BundleProgram</key><string>Contents/MacOS/plug</string>
	<key>ProgramArguments</key><array><string>plug</string><string>spike</string><string>launchd-check</string></array>
	<key>EnvironmentVariables</key><dict><key>PLUG_SPIKE_DIR</key><string>$repo/spikes/m0/out/sm</string></dict>
	<key>RunAtLoad</key><true/>
	<key>AssociatedBundleIdentifiers</key><array><string>dev.plugboard.spike</string></array>
</dict></plist>
PLIST

codesign --force --sign - --options runtime --entitlements "$repo/daemon/scripts/entitlements.plist" "$app/Contents/MacOS/plug"
codesign --force --sign - --options runtime "$app/Contents/MacOS/PlugboardSpike"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app" && echo "built and signed: $app"
