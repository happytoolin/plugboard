#!/bin/sh
# Release a new version: set it in daemon/package.json and app/Info.plist, commit, tag vX.Y.Z,
# and push. The tag starts .github/workflows/release.yml, which tests, builds, and publishes.
# Write what changed in CHANGELOG.md first, under "## X.Y.Z": it becomes the release's notes.
#   scripts/release.sh 0.2.0
#   scripts/release.sh 0.2.0-alpha.1   a preview: GitHub marks it as a pre-release
set -eu
cd "$(dirname "$0")/.."

version=${1:-}
if ! printf '%s\n' "$version" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta)\.[0-9]+)?$'; then
	echo "usage: scripts/release.sh X.Y.Z, or X.Y.Z-alpha.N" >&2
	exit 2
fi
if [ "$(git branch --show-current)" != main ]; then
	echo "Releases are made from main; this is $(git branch --show-current)." >&2
	exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
	echo "Commit or stash your changes first." >&2
	exit 1
fi
if git rev-parse -q --verify "refs/tags/v$version" >/dev/null; then
	echo "The tag v$version already exists." >&2
	exit 1
fi
scripts/release-notes.sh "$version" >/dev/null

sed -i '' "s/^\(	\"version\": \)\"[^\"]*\"/\1\"$version\"/" daemon/package.json
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $version" app/Info.plist
grep -q "\"version\": \"$version\"" daemon/package.json || { echo "Could not set the version in daemon/package.json." >&2; exit 1; }

if [ -n "$(git status --porcelain)" ]; then
	git commit -q -m "Release $version" daemon/package.json app/Info.plist
fi
git tag -a "v$version" -m "Plugboard $version"
# Both or neither: a tag whose commit isn't on main would release something main doesn't have.
git push --atomic origin main "v$version"
echo "Pushed v$version. Follow the build with: gh run watch"
