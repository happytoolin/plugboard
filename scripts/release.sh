#!/bin/sh
# Release a new version: set it in daemon/package.json and app/Info.plist, commit, tag vX.Y.Z,
# and push. The tag starts .github/workflows/release.yml, which tests, builds, and publishes.
#   scripts/release.sh 0.2.0
set -eu
cd "$(dirname "$0")/.."

version=${1:-}
case "$version" in
	[0-9]*.[0-9]*.[0-9]*) ;;
	*) echo "usage: scripts/release.sh X.Y.Z" >&2; exit 2 ;;
esac
if [ -n "$(git status --porcelain)" ]; then
	echo "Commit or stash your changes first." >&2
	exit 1
fi
if git rev-parse -q --verify "refs/tags/v$version" >/dev/null; then
	echo "The tag v$version already exists." >&2
	exit 1
fi

sed -i '' "s/^\(	\"version\": \)\"[^\"]*\"/\1\"$version\"/" daemon/package.json
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $version" app/Info.plist
grep -q "\"version\": \"$version\"" daemon/package.json || { echo "Could not set the version in daemon/package.json." >&2; exit 1; }

if [ -n "$(git status --porcelain)" ]; then
	git commit -q -m "Release $version" daemon/package.json app/Info.plist
fi
git tag -a "v$version" -m "Plugboard $version"
git push origin HEAD "v$version"
echo "Pushed v$version. Follow the build with: gh run watch"
