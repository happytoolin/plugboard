#!/bin/sh
# Pack app/build/Plugboard.app (built with --universal) into three DMGs: one for each kind of Mac, and one for both.
# Bun, inside plug, is nearly all of the app and is there once per chip, so a DMG for one chip is half the size.
#   scripts/package.sh 0.2.0 out
# PLUG_SIGN_IDENTITY signs with that certificate, as app/build.sh does; ad hoc without it.
set -eu
cd "$(dirname "$0")/.."
version=${1:?usage: scripts/package.sh X.Y.Z <folder>}
out=${2:?usage: scripts/package.sh X.Y.Z <folder>}
mkdir -p "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
identity=${PLUG_SIGN_IDENTITY:--}

pack() { # <name> [<chip to keep>]
	root="$work/$1"
	app="$root/Plugboard.app"
	mkdir -p "$root"
	ditto app/build/Plugboard.app "$app"
	if [ -n "${2:-}" ]; then
		for file in MacOS/Plugboard Helpers/plug; do
			lipo "$app/Contents/$file" -thin "$2" -output "$work/$1.thin"
			chmod 755 "$work/$1.thin"
			mv "$work/$1.thin" "$app/Contents/$file"
		done
		# plug keeps the signature of its half; the app's covers everything in it, so it is made again.
		codesign --verify --strict "$app/Contents/Helpers/plug"
		if [ "$identity" = "-" ]; then
			codesign --force --sign - --options runtime "$app" 2>/dev/null
		else
			codesign --force --sign "$identity" --options runtime --timestamp "$app"
		fi
	fi
	codesign --verify --deep --strict "$app"
	ln -s /Applications "$root/Applications"
	cp app/dmg-layout "$root/.DS_Store"
	dmg="$out/Plugboard-$version-$1.dmg"
	# hdiutil now and then finds its own disk image busy, mostly on build machines. ULMO is the smallest format.
	for try in 1 2 3; do
		rm -f "$dmg"
		if hdiutil create -quiet -volname Plugboard -srcfolder "$root" -fs HFS+ -format ULMO "$dmg"; then break; fi
		[ "$try" != 3 ] || { echo "hdiutil could not make $dmg" >&2; exit 1; }
		sleep 5
	done
	if [ "$identity" != "-" ]; then codesign --force --sign "$identity" --timestamp "$dmg"; fi
	echo "$dmg"
}

# Compressing takes most of a minute each, on one core, so they are made side by side.
pack apple-silicon arm64 & one=$!
pack intel x86_64 & two=$!
pack universal & three=$!
failed=0
for job in $one $two $three; do wait "$job" || failed=1; done
exit $failed
