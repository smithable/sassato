#!/usr/bin/env bash
# Whether this checkout may become the release TAG (T5042): bash scripts/release-check.sh vX.Y.Z
set -euo pipefail
die() { echo "release-check: $*" >&2; exit 1; }
tag="${1:-}"
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "a release's tag is vX.Y.Z, not '$tag'"
version=$(node -p 'require("./package.json").version')
[ "$tag" = "v$version" ] || die "$tag is not the package's version, $version"
git merge-base --is-ancestor HEAD origin/main || die "the commit of $tag is not on main"
grep -qxF "## $version" <(sed 's/ — [0-9-]*$//' CHANGELOG.md) || die "CHANGELOG.md has no section of its own for $version (CONTRIBUTING.md, Changelog)"
