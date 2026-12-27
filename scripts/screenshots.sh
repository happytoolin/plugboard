#!/bin/bash
# The README's screenshots, from made-up data (PLUGBOARD_FIXTURES=demo: app/Sources/Plugboard/FixturesDemo.swift),
# never from your own servers or runs. Builds the app, then opens it once per screenshot, off screen.
#
#   scripts/screenshots.sh            # all of them, into docs/screenshots
#   scripts/screenshots.sh activity   # just one: overview, activity, servers, server, approval
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/docs/screenshots"
icons="$out/icons"
width=1120
height=760

# Without plug inside: nothing here installs it, and building it takes longer.
PLUG_BINARY=none "$root/app/build.sh" >/dev/null
binary="$root/app/build/Plugboard.app/Contents/MacOS/$(ls "$root/app/build/Plugboard.app/Contents/MacOS/")"

# A running copy of the app would take over: quit it first, and open it again at the end.
was_running=0
if pgrep -xq Plugboard; then was_running=1; osascript -e 'quit app "Plugboard"' >/dev/null 2>&1 || true; fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# shot <name> <window title> [ENV=value…]: open the app with the demo data and keep one window.
# Later ENV values win, so a shot can set its own PLUGBOARD_SNAPSHOT_HEIGHT.
shot() {
	local name="$1" title="$2"
	shift 2
	rm -rf "$work/$name" && mkdir -p "$work/$name"
	env PLUGBOARD_FIXTURES=demo PLUGBOARD_DEMO_ICONS="$icons" PLUGBOARD_SNAPSHOT="$work/$name" PLUGBOARD_SNAPSHOT_LOOK=dark PLUGBOARD_SNAPSHOT_SIDEBAR=hidden \
		PLUGBOARD_SNAPSHOT_WIDTH="$width" PLUGBOARD_SNAPSHOT_HEIGHT="$height" "$@" \
		perl -e 'alarm 40; exec @ARGV' "$binary" >/dev/null 2>&1 || true
	if [[ -f "$work/$name/$title.png" ]]; then
		/bin/cp -f "$work/$name/$title.png" "$out/$name.png"
		echo "docs/screenshots/$name.png"
	else
		echo "no $title window for $name: $(ls "$work/$name" | tr '\n' ' ')" >&2
		return 1
	fi
}

want="${1:-all}"
take() { [[ "$want" == all || "$want" == "$1" ]]; }

take overview && { shot overview Overview PLUGBOARD_SECTION=overview PLUGBOARD_SNAPSHOT_HEIGHT=650 || true; }
take activity && { shot activity Activity PLUGBOARD_SECTION=activity PLUGBOARD_RUN=x_demo_checkout PLUGBOARD_EXPAND=2 || true; }
take servers && { shot servers Servers PLUGBOARD_SECTION=servers PLUGBOARD_SNAPSHOT_HEIGHT=480 || true; }
take server && { shot server GitHub PLUGBOARD_SECTION=servers PLUGBOARD_SERVER=github || true; }
# The approval panel is its own window, named after the request.
if take approval; then
	rm -rf "$work/approval" && mkdir -p "$work/approval"
	env PLUGBOARD_FIXTURES=demo PLUGBOARD_DEMO_ICONS="$icons" PLUGBOARD_DEMO_APPROVAL=1 PLUGBOARD_SNAPSHOT="$work/approval" PLUGBOARD_SNAPSHOT_LOOK=dark \
		PLUGBOARD_SECTION=overview perl -e 'alarm 40; exec @ARGV' "$binary" >/dev/null 2>&1 || true
	panel="$(ls "$work/approval" | grep -v -e '^Overview.png$' -e '^Settings.png$' -e '^Sidebar.png$' | head -1)"
	if [[ -n "$panel" ]]; then /bin/cp -f "$work/approval/$panel" "$out/approval.png" && echo "docs/screenshots/approval.png"; else echo "no approval panel window" >&2; fi
fi

if [[ $was_running == 1 ]]; then open "$HOME/Applications/Plugboard.app" 2>/dev/null || true; fi
