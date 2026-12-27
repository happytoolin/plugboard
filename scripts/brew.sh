#!/bin/sh
# Point the Homebrew cask in happytoolin/homebrew-happytap at a published release.
#   scripts/brew.sh 0.2.0           write the cask and push it to the tap
#   scripts/brew.sh 0.2.0 --print   only print it
# The release workflow runs this when it has the HOMEBREW_TAP_GITHUB_TOKEN secret; without it, run it
# by hand after the release. SHA256 skips the download of SHA256SUMS. NOTARIZED=true leaves out the
# step that clears macOS's quarantine mark, which a notarized app doesn't need.
set -eu
version=${1:?usage: scripts/brew.sh X.Y.Z [--print]}
repo=happytoolin/plugboard
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

sha=${SHA256:-}
if [ -z "$sha" ]; then
	gh release download "v$version" -R "$repo" -p SHA256SUMS -D "$tmp"
	sha=$(awk -v file="Plugboard-$version.zip" '$2 == file { print $1 }' "$tmp/SHA256SUMS")
fi
[ -n "$sha" ] || { echo "v$version has no Plugboard-$version.zip" >&2; exit 1; }

{
	cat <<EOT
# Written by scripts/brew.sh in https://github.com/$repo
cask "plugboard" do
  version "$version"
  sha256 "$sha"

  url "https://github.com/$repo/releases/download/v#{version}/Plugboard-#{version}.zip"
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
