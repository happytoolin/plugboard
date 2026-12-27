#!/bin/sh
# Point the Homebrew cask in happytoolin/homebrew-happytap at a published release.
#   scripts/brew.sh 0.2.0           write the cask and push it to the tap
#   scripts/brew.sh 0.2.0 --print   only print it
# The release workflow runs this when it has the HOMEBREW_TAP_GITHUB_TOKEN secret; without it, run it
# by hand after the release. SUMS=<file> reads a SHA256SUMS already here. NOTARIZED=true leaves out the
# step that clears macOS's quarantine mark, which a notarized app doesn't need.
set -eu
version=${1:?usage: scripts/brew.sh X.Y.Z [--print]}
repo=happytoolin/plugboard
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

sums=${SUMS:-}
if [ -z "$sums" ]; then
	sums="$tmp/SHA256SUMS"
	curl -fsSL --retry 5 --retry-all-errors "https://github.com/$repo/releases/download/v$version/SHA256SUMS" -o "$sums"
fi
sum() {
	found=$(awk -v file="Plugboard-$version-$1.dmg" '$2 == file { print $1 }' "$sums")
	[ -n "$found" ] || { echo "v$version has no Plugboard-$version-$1.dmg" >&2; exit 1; }
	echo "$found"
}
arm=$(sum apple-silicon)
intel=$(sum intel)

{
	cat <<EOT
# Written by scripts/brew.sh in https://github.com/$repo
cask "plugboard" do
  arch arm: "apple-silicon", intel: "intel"

  version "$version"
  sha256 arm:   "$arm",
         intel: "$intel"

  url "https://github.com/$repo/releases/download/v#{version}/Plugboard-#{version}-#{arch}.dmg"
  name "Plugboard"
  desc "One home for all your MCP servers"
  homepage "https://github.com/$repo"

  depends_on macos: :sequoia

  app "Plugboard.app"

EOT
	if [ "${NOTARIZED:-}" != true ]; then
		cat <<'EOT'
  # Not notarized yet: without this, macOS refuses to open the app until it is allowed in System Settings.
  postflight_steps do
    run "/usr/bin/xattr", args:         ["-dr", "com.apple.quarantine", "{{appdir}}/Plugboard.app"],
                          must_succeed: false
  end

EOT
	fi
	# Only "zap" stops the daemon and removes plug: "uninstall" also runs on every upgrade.
	cat <<'EOT'
  uninstall quit: "dev.plugboard.app"

  zap launchctl: "dev.plugboard.daemon",
      delete:    "~/.local/bin/plug",
      trash:     [
        "~/.config/plugboard",
        "~/Library/Application Support/Plugboard",
        "~/Library/Logs/Plugboard",
        "~/Library/Preferences/dev.plugboard.app.plist",
      ]

EOT
	if [ "${NOTARIZED:-}" != true ]; then
		cat <<'EOT'
  caveats <<~EOS
    Plugboard is not notarized by Apple yet, so this cask clears the mark macOS puts on
    downloaded apps. Open Plugboard to finish: it installs the plug command.
  EOS
EOT
	fi
	echo end
} | sed -e ':a' -e 'N' -e '$!ba' -e 's/\n\nend$/\nend/' > "$tmp/plugboard.rb"
if [ "${2:-}" = --print ]; then
	cat "$tmp/plugboard.rb"
	exit
fi

# In the workflow, GH_TOKEN is the tap's token; by hand, gh uses your own sign-in.
gh repo clone happytoolin/homebrew-happytap "$tmp/tap" -- -q --depth 1
mkdir -p "$tmp/tap/Casks"
cp "$tmp/plugboard.rb" "$tmp/tap/Casks/plugboard.rb"
cd "$tmp/tap"
git add Casks/plugboard.rb
if git diff --cached --quiet; then
	echo "The cask is already at $version."
	exit
fi
if [ -n "${GITHUB_ACTIONS:-}" ]; then
	gh auth setup-git
	git config user.name "github-actions[bot]"
	git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
fi
git commit -qm "plugboard $version"
git push -q origin HEAD
echo "brew install --cask happytoolin/happytap/plugboard now installs $version"
