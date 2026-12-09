#!/usr/bin/env bash
# One install of sassato that builds before it installs (T2564). For a human (HA) to run; no session runs it.
#
#   scripts/install.sh [--commit REF] [--into DIR] [--repo DIR] [--dry-run]
#
# From a commit of origin/main (default origin/main): export it to DIR/src (a fresh folder), npm ci, npm run build,
# npm test; refuse unless dist/cli.js exists and the tests pass; prove the new build on a copy of the live database
# (migrate, doctor); only then switch the global `sassato` package to DIR/src, migrate and run doctor on the live
# database. The old build stays in place until the new one is proven, and every step before the switch leaves it
# untouched. A failure after the switch puts the old build back (the database copy DIR/before.db is kept; a
# migration that already ran stays, so read the log before a second try). It prints the installed commit.
# --dry-run stops after the proof, before anything of the live install or database is touched.
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"; ref=origin/main; into=""; dry=0
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) ref="${2:?--commit needs a ref}"; shift 2 ;;
    --into) into="${2:?--into needs a folder}"; shift 2 ;;
    --repo) repo="${2:?--repo needs a folder}"; shift 2 ;;
    --dry-run) dry=1; shift ;;
    *) echo "install.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done
die() { echo "install.sh: $*" >&2; exit 1; }

git -C "$repo" fetch -q origin main || die "could not fetch origin main"
sha=$(git -C "$repo" rev-parse --verify "$ref^{commit}") || die "no such commit: $ref"
git -C "$repo" merge-base --is-ancestor "$sha" origin/main || die "$sha is not on origin/main; install a commit of main only"

[ -n "$into" ] || into="$HOME/repos/.session-scripts/hassist/install-${sha:0:8}"
into="$(realpath -m "$into")"   # absolute: the script changes folder, and the global link must not be relative
[ ! -e "$into" ] || die "$into exists; the export goes to a fresh folder"
node_bin=$(command -v node) || die "node is not on PATH"
global="$(npm prefix -g)/lib/node_modules/sassato"
[ -L "$global" ] || die "$global is not a link to an export folder; this script installs by switching that link"
old=$(readlink -f "$global")
[ -f "$old/dist/cli.js" ] || die "the installed build $old has no dist/cli.js already; fix that by hand first"
db="${SASSATO_DB:-${XDG_DATA_HOME:-$HOME/.local/share}/sassato/sassato.db}"
[ -f "$db" ] || die "no database at $db"
db="$(realpath "$db")"; export SASSATO_DB="$db"   # the proof and the live steps use the very file checked here
# 2: one install at a time, from before the old target is read to the last doctor
exec 9>"$global.lock" && flock -n 9 || die "another install holds $global.lock"
old=$(readlink -f "$global")   # read again under the lock

src="$into/src"; mkdir "$into" || die "$into exists; the export goes to a fresh folder"; mkdir "$src"
echo "== export $sha to $src"
git -C "$repo" archive "$sha" | tar -x -C "$src"
cd "$src"
echo "== npm ci"; SASSATO_DB="$into/none.db" npm ci
echo "== build"; SASSATO_DB="$into/none.db" npm run build
[ -f dist/cli.js ] || die "the build left no dist/cli.js; nothing was installed"
# The session's environment (SASSATO_*, the harness's variables) must not leak into the tests: they write as their own roles.
echo "== tests"; env -i HOME="$HOME" SASSATO_DB="$into/none.db" PATH="$PATH" LANG="${LANG:-C.UTF-8}" npm test || die "the tests failed; nothing was installed"
printf '%s\n' "$sha" > INSTALLED_COMMIT
new_build=$(SASSATO_DB="$into/none.db" "$node_bin" bin/sassato.js --version --json | "$node_bin" -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).build)')
[ -n "$new_build" ] || die "the new build reports no build id; nothing was installed"

echo "== proof on a copy of the live database"
"$node_bin" -e '
const { DatabaseSync, backup } = require("node:sqlite");
const [from, to] = process.argv.slice(1);
const d = new DatabaseSync(from, { readOnly: true });
backup(d, to).then(() => d.close());' "$db" "$into/before.db" || die "could not copy the database"
cp -p "$into/before.db" "$into/proof.db"
SASSATO_DB="$into/proof.db" "$node_bin" bin/sassato.js migrate || die "migrate failed on the copy; nothing was installed"
SASSATO_DB="$into/proof.db" "$node_bin" bin/sassato.js doctor || die "doctor failed on the copy; nothing was installed"
oldreads=1
if ! SASSATO_DB="$into/proof.db" "$node_bin" "$old/bin/sassato.js" doctor >/dev/null 2>&1; then oldreads=0; echo "install.sh: warning: the old build cannot read the migrated schema, so a failure after the live migrate will NOT put the old build back" >&2; fi
rm -f "$into"/proof.db*
if [ "$dry" = 1 ]; then echo "dry run: the proof passed for $sha ($new_build); nothing was installed"; exit 0; fi

echo "== switch the global link"
migrated=0; switched=0
restore() {
  [ "$(readlink -f "$global")" = "$(readlink -f "$src")" ] || return 0   # the real link decides, not a flag set after the rename
  if [ "$migrated" = 1 ] && [ "$oldreads" = 0 ]; then echo "install.sh: the live migrate ran and the old build cannot read it: the NEW build stays linked ($src); fix forward" >&2; return 0; fi
  ln -sfn "$old" "$global.tmp" && mv -T "$global.tmp" "$global" && [ "$(readlink -f "$global")" = "$old" ] || { echo "install.sh: COULD NOT put the old build $old back; relink $global by hand" >&2; return 0; }
  echo "install.sh: the old build $old is back in place" >&2
}
fail() { restore; exit 1; }
trap 'restore; exit 130' INT TERM
trap - ERR
ln -sfn "$src" "$global.tmp" && mv -T "$global.tmp" "$global" || { rm -f "$global.tmp"; die "could not switch the link; the old build is untouched"; }
switched=1
got=$(sassato --version --json | "$node_bin" -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).build)') || fail
[ "$got" = "$new_build" ] || { echo "install.sh: the installed command reports build $got, not $new_build" >&2; fail; }
migrated=1
sassato migrate || fail
sassato doctor || fail
trap - INT TERM
echo "installed $sha (build $new_build) from $src; the old build $old and the database copy $into/before.db are kept"
