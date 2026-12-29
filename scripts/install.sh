#!/usr/bin/env bash
# One install of sassato that builds before it installs (T2564). For a human to run; no session runs it.
#
#   scripts/install.sh [--commit REF] [--into DIR] [--repo DIR] [--workspace NAME] [--dry-run]
#
# From a commit of origin/main (default origin/main): export it to DIR/src (a fresh folder; DIR unsaid is
# sassato/installs/install-<commit> under XDG_DATA_HOME, or ~/.local/share), npm ci, npm run build,
# npm test (skipped only for a commit GitHub's CI already passed on main, T3182, below), npm run smoke, prune and check the runtime dependencies; refuse unless
# dist/cli.js exists and the tests and the smoke test pass; prove the new build on a copy of the live database
# (migrate, doctor) and compare its queries with the installed build's (T6784); only then switch the global `sassato` package to DIR/src, migrate and run doctor on the live
# database. The old build stays in place until the new one is proven, and every step before the switch leaves it
# untouched. A failure after the switch puts the old build back (the database copy DIR/before.db is kept; a
# migration that already ran stays, so read the log before a second try). It prints the installed commit.
# --dry-run stops after the proof, before anything of the live install or database is touched.
# The installed package may be a link (switched by one rename) or a real folder (first install): the folder is renamed
# to DIR/old-build and the link made at once after, so for a moment there are two renames and no `sassato` command;
# the script refuses when DIR is on another file system than the folder. A restore removes the link and renames back.
# The tests run with DIR/shim first on PATH, so the commands they start are the new build, not the installed one.
# --workspace NAME (or SASSATO_WORKSPACE) is given to every sassato command the script runs on the copy and on the live
# database (T2818); with neither, one workspace in the database is used and several are refused at the start.
# A run that fails before the switch removes the folder it made; a folder left by an earlier such run (it holds
# .install-sh and neither `switched` nor `done`) is replaced, any other existing folder is refused (T2818).
set -euo pipefail
umask 077   # the export and the database copy hold the whole workspace: owner only

repo="$(cd "$(dirname "$0")/.." && pwd)"; ref=origin/main; into=""; dry=0; ws="${SASSATO_WORKSPACE:-}"; armed=0
standing_use=""; standing_human=""
unset SASSATO_WORKSPACE   # only the sassato commands below get it, and only through onws
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) ref="${2:?--commit needs a ref}"; shift 2 ;;
    --into) into="${2:?--into needs a folder}"; shift 2 ;;
    --repo) repo="${2:?--repo needs a folder}"; shift 2 ;;
    --workspace) ws="${2:?--workspace needs a name}"; shift 2 ;;
    --dry-run) dry=1; shift ;;
    --standing-use) standing_use="${2:?--standing-use needs a grant use ID}"; shift 2 ;;
    --standing-human) standing_human="${2:?--standing-human needs a human role}"; shift 2 ;;
    *) echo "install.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done
die() { echo "install.sh: $*" >&2; exit 1; }
onws() { if [ -n "$ws" ]; then env SASSATO_WORKSPACE="$ws" "$@"; else "$@"; fi; }
if [ -n "$standing_use" ] || [ -n "$standing_human" ]; then
  [[ "$standing_use" =~ ^GU[1-9][0-9]*$ && "$standing_human" =~ ^[a-z][a-z0-9_-]*$ && "$dry" = 0 && -z "$into" ]] || die "invalid standing install invocation"
fi

git -C "$repo" fetch -q origin main || die "could not fetch origin main"
sha=$(git -C "$repo" rev-parse --verify "$ref^{commit}") || die "no such commit: $ref"
git -C "$repo" merge-base --is-ancestor "$sha" origin/main || die "$sha is not on origin/main; install a commit of main only"

[ -n "$into" ] || { into="${XDG_DATA_HOME:-$HOME/.local/share}/sassato/installs/install-${sha:0:8}"; mkdir -p "$(dirname "$into")"; }
[ ! -L "$into" ] || die "$into is a symbolic link; give the folder itself"
into="$(realpath -m "$into")"   # absolute: the script changes folder, and the global link must not be relative
node_bin=$(command -v node) || die "node is not on PATH"
global="$(npm prefix -g)/lib/node_modules/sassato"
if [ -L "$global" ]; then kind=link; elif [ -d "$global" ]; then kind=folder; else die "$global is neither a link nor a folder"; fi
old=$(readlink -f "$global")
[ -f "$old/dist/cli.js" ] || die "the installed build $old has no dist/cli.js already; fix that by hand first"
db="${SASSATO_DB:-${XDG_DATA_HOME:-$HOME/.local/share}/sassato/sassato.db}"
[ -f "$db" ] || die "no database at $db"
db="$(realpath "$db")"; export SASSATO_DB="$db"   # the proof and the live steps use the very file checked here
# T2818: the workspace the proof and the live steps run in, settled before any step
names=$("$node_bin" -e 'try{const d=new (require("node:sqlite").DatabaseSync)(process.argv[1],{readOnly:true});process.stdout.write(d.prepare("SELECT name FROM workspaces ORDER BY id").all().map(r=>r.name).join("\n"))}catch{}' "$db" 2>/dev/null) || names=""
count=$(printf '%s' "$names" | grep -c . || true)
if [ -z "$ws" ]; then
  [ "$count" -le 1 ] || die "the database has $count workspaces; pass --workspace NAME (or set SASSATO_WORKSPACE)"
  ws="$names"
elif [ "$count" -gt 0 ]; then grep -qxF -- "$ws" <<<"$names" || die "the database has no workspace $ws"; fi
# 2: one install at a time, from before the old target is read to the last doctor
exec 9>"$global.lock" && flock -n 9 || die "another install holds $global.lock"
old=$(readlink -f "$global")   # read again under the lock
# T6716: a worker that would refuse the supervisor's restart is said before anything is changed: by the installed build on
# the live database, now and again just before the switch. Only an installed build that does not know the command leaves
# it to the new one, on a copy made at that moment; any other failure is a refusal. A worker between two states is asked
# about again first.
copy_live() {
  "$node_bin" -e '
const { DatabaseSync, backup } = require("node:sqlite");
const [from, to] = process.argv.slice(1);
const d = new DatabaseSync(from, { readOnly: true });
backup(d, to).then(() => d.close());' "$db" "$1" && chmod 600 "$1" || die "could not copy the database"
}
new_build=""; restart_asked=0; restart_refused="the supervisor could not be restarted after this install, or that could not be asked (see above); nothing was installed"
restart_check() {
  local try code said
  for try in 1 2 3; do
    code=0; said=$(onws "$node_bin" "$old/bin/sassato.js" supervise restart-check 2>&1) || code=$?
    if [ "$code" = 0 ] && [[ "$said" == *'"clear"'* ]]; then restart_asked=1; return 0; fi
    if [ "$code" = 2 ] && [ "$restart_asked" = 0 ] && [[ "$said" == *"Unknown command supervise restart-check"* ]]; then
      [ -n "$new_build" ] || return 0
      copy_live "$into/asked.db"
      code=0; said=$(SASSATO_DB="$into/asked.db" onws "$node_bin" bin/sassato.js migrate 2>&1 && SASSATO_DB="$into/asked.db" onws "$node_bin" bin/sassato.js supervise restart-check 2>&1) || code=$?
      rm -f "$into"/asked.db*
      [ "$code" != 0 ] || return 0
    fi
    [ "$try" = 3 ] || sleep "${INSTALL_RESTART_WAIT:-20}"
  done
  printf '%s\n' "$said" >&2; die "$restart_refused"
}
restart_check

if [ "$kind" = folder ] && [ "$(stat -c %d "$global")" != "$(stat -c %d "$(dirname "$into")")" ]; then die "$into is on another file system than $global; the folder cannot be renamed into it"; fi
if [ -e "$into" ]; then
  if [ -f "$into/.install-sh" ] && [ ! -e "$into/done" ] && [ ! -e "$into/switched" ]; then echo "install.sh: $into was left by an earlier run that failed before the switch; replacing it" >&2; rm -rf "$into"
  else die "$into exists; the export goes to a fresh folder"; fi
fi
src="$into/src"; mkdir "$into" || die "$into exists; the export goes to a fresh folder"
chmod 700 "$into"
: > "$into/.install-sh"; armed=1; trap 'if [ "$armed" = 1 ]; then rm -rf "$into"; fi' EXIT
mkdir "$src" "$into/shim"
printf '#!/bin/sh\nexec "%s" "%s/bin/sassato.js" "$@"\n' "$node_bin" "$src" > "$into/shim/sassato"; chmod +x "$into/shim/sassato"
echo "== export $sha to $src"
git -C "$repo" archive "$sha" | tar -x -C "$src"
cd "$src"
# Validate against the exported lock, even if npm rewrites its working copy.
[ -f package-lock.json ] && [ ! -L package-lock.json ] || die "no exported lockfile"
cp package-lock.json "$into/runtime-lock.json"
echo "== npm ci"; SASSATO_DB="$into/none.db" npm ci
echo "== build"; SASSATO_DB="$into/none.db" npm run build
[ -f dist/cli.js ] || die "the build left no dist/cli.js; nothing was installed"
# T3182: the local npm test
# is skipped when, and only when, the commit is on origin/main (checked above) and GitHub shows a completed, successful
# run of the CI workflow (npm test, lint, typecheck, smoke) for this same commit on a push to main of the public
# repository. Anything else (no run, one still going, a failed one, gh or GitHub not answering) runs the tests here as
# before, and the log says why. T3217: what is installed is the export of $sha, never the checkout's working tree, so
# the checkout's branch, HEAD and changes play no part (~/repos/sassato sits on an old branch, and the skip never applied). No flag turns these checks off. The proof on a copy of the live database and the smoke test always run
# here; nothing of the database goes anywhere.
ci_repo=github.com/smithable/sassato   # the host named too: GH_HOST cannot point it at another server
ci_green() {   # prints the passing run's id, or the reason there is none on stderr; status 0 only for a passing run
  local answer
  command -v gh >/dev/null 2>&1 || { echo "gh is not on PATH" >&2; return 1; }
  answer=$(timeout 60 gh run list -R "$ci_repo" --workflow ci.yml --commit "$sha" --event push --branch main --limit 20 \
    --json databaseId,status,conclusion,headSha,event,headBranch,createdAt 2>&1) || { echo "gh did not answer: ${answer:0:300}" >&2; return 1; }
  "$node_bin" -e '
    const [sha] = process.argv.slice(1); let runs;
    try { runs = JSON.parse(require("fs").readFileSync(0, "utf8")); } catch { console.error("gh gave no JSON"); process.exit(1); }
    if (!Array.isArray(runs)) { console.error("gh gave no list of runs"); process.exit(1); }
    // Only the newest run of this commit counts: an older success does not outweigh a later failure or one still going.
    const mine = runs.filter((r) => r && r.headSha === sha && r.event === "push" && r.headBranch === "main")
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const newest = mine[0];
    // Two runs of the same moment: which came last is not known, so neither is trusted.
    if (mine.length > 1 && String(mine[1].createdAt) === String(newest.createdAt)) { console.error("two runs of this commit at the same time " + newest.createdAt + "; which is newest is not known"); process.exit(1); }
    if (newest && newest.status === "completed" && newest.conclusion === "success" && Number.isSafeInteger(newest.databaseId) && !Number.isNaN(Date.parse(newest.createdAt))) { process.stdout.write(String(newest.databaseId)); process.exit(0); }
    console.error(mine.length ? "no passing run: " + mine.map((r) => r.status + "/" + (r.conclusion || "none")).join(", ") : "no CI run on a push to main for this commit");
    process.exit(1);' "$sha" <<<"$answer"
}
ci_why=$(mktemp); ci_run=$(ci_green 2>"$ci_why") || ci_run=""
if [ -n "$ci_run" ]; then
  echo "install.sh: GitHub CI run $ci_run of $ci_repo passed for $sha on a push to main; the local npm test is skipped (T3182)."
  skip_tests=1
else
  echo "install.sh: the tests run here: $(head -c 400 "$ci_why")"
  skip_tests=0
fi
rm -f "$ci_why"
# T2812: the tests are timing-bound; on a loaded machine they fail on timeouts. Wait (INSTALL_LOAD_WAIT seconds, 900; 0 = off) until the load is below the cores.
loadwait="${INSTALL_LOAD_WAIT:-900}"; loadat=$SECONDS
[ "$skip_tests" = 0 ] || loadwait=0
case "$loadwait" in ''|*[!0-9]*) loadwait=0;; esac
loadnow() { awk '{print int($1)}' "${INSTALL_LOADAVG:-/proc/loadavg}" 2>/dev/null || echo 0; }
if [ "$loadwait" -gt 0 ]; then
  cores=$(nproc 2>/dev/null || echo 1); l=$(loadnow)
  if [ "$l" -ge "$cores" ]; then
    echo "install.sh: load $l on $cores cores: waiting for it to fall below the cores before the tests, $loadwait seconds at most (INSTALL_LOAD_WAIT)."
    while [ "$(loadnow)" -ge "$cores" ] && [ $((SECONDS - loadat)) -lt "$loadwait" ]; do p=${INSTALL_LOAD_POLL:-30}; left=$((loadwait - (SECONDS - loadat))); [ "$p" -le "$left" ] || p=$left; sleep "$p"; done
    echo "install.sh: went on after $((SECONDS - loadat)) seconds, load $(loadnow)."
  fi
fi
# The session's environment (SASSATO_*, the harness's variables) must not leak into the tests: they write as their own roles.
if [ "$skip_tests" = 0 ]; then echo "== tests"; env -i HOME="$HOME" SASSATO_DB="$into/none.db" PATH="$into/shim:$PATH" LANG="${LANG:-C.UTF-8}" npm test || { [ "$(loadnow)" -lt "$(nproc 2>/dev/null || echo 1)" ] || echo "install.sh: the load is $(loadnow) on this machine: timeouts under load (a spawn killed at its limit, a deadline elapsed) may be the cause; run again when it is quiet." >&2; die "the tests failed; nothing was installed"; }
fi
echo "== smoke"; env -i HOME="$HOME" SASSATO_DB="$into/none.db" PATH="$into/shim:$PATH" LANG="${LANG:-C.UTF-8}" npm run smoke || die "the smoke test failed; nothing was installed"
# Smoke runs the build again. Only now, on both test paths, remove build tools.
echo "== prune staged development dependencies"
[ "$(pwd -P)" = "$src" ] && [ ! -L node_modules ] || die "invalid staging directory"
env -i HOME="$into" PATH="$PATH" SASSATO_DB="$into/none.db" npm prune --prefix "$src" --global=false \
  --omit=dev --no-save --ignore-scripts --offline --no-audit --no-fund || die "staged prune failed; nothing was installed"
# A successful npm exit alone does not prove that the on-disk tree was pruned.
# Inspect scoped and nested packages, including dangling or unexpected .bin links.
"$node_bin" --input-type=module - "$into/runtime-lock.json" <<'VERIFY' || die "staged runtime validation failed; nothing was installed"
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
const { packages } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.ok(packages?.[''], 'missing lockfile package inventory');
const required = new Set(Object.keys(packages).filter(p => p && !packages[p].dev && !packages[p].optional && !packages[p].devOptional));

function inspect(dir) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  assert.ok(stat.isDirectory(), 'invalid dependency directory');
  const bins = new Set();
  function inspectPackage(path) {
    const pkg = packages[path];
    assert.ok(pkg && !pkg.dev && lstatSync(path).isDirectory(), 'unexpected or development package: ' + path);
    const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
    assert.equal(manifest.version, pkg.version, 'wrong package version: ' + path);
    required.delete(path);
    for (const [name, file] of Object.entries(pkg.bin ?? {})) {
      const expected = resolve(path, file);
      assert.ok(expected.startsWith(resolve(path) + '/'), 'invalid executable path');
      bins.add(JSON.stringify([name, expected]));
    }
    inspect(join(path, 'node_modules'));
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.bin' || (entry.name === '.package-lock.json' && entry.isFile())) continue;
    const path = join(dir, entry.name);
    if (!entry.name.startsWith('@')) inspectPackage(path);
    else {
      assert.ok(entry.isDirectory(), 'invalid scope directory');
      for (const child of readdirSync(path)) inspectPackage(join(path, child));
    }
  }
  const bin = join(dir, '.bin');
  const binStat = lstatSync(bin, { throwIfNoEntry: false });
  if (!binStat) return;
  assert.ok(binStat.isDirectory(), 'invalid .bin directory');
  for (const name of readdirSync(bin)) {
    const path = join(bin, name);
    assert.ok(lstatSync(path).isSymbolicLink() && bins.has(JSON.stringify([name, realpathSync(path)])),
      'unexpected executable: ' + path);
  }
}
inspect('node_modules');
assert.equal(required.size, 0, 'missing production dependencies: ' + [...required].join(', '));
VERIFY
rm "$into/runtime-lock.json"
printf '%s\n' "$sha" > INSTALLED_COMMIT
"$node_bin" -e '
  const { realpathSync, statSync } = require("node:fs"), { createHash } = require("node:crypto");
  const path = realpathSync(process.argv[1]), stat = statSync(path, { bigint: true });
  if (!stat.isFile()) process.exit(1);
  process.stdout.write(createHash("sha256").update(JSON.stringify([path,String(stat.dev),String(stat.ino)])).digest("hex")+"\n");
' "$db" > INSTALLED_COORDINATION || die "could not identify the live coordination database"
new_build=$(env -i HOME="$into" PATH="$PATH" SASSATO_DB="$into/none.db" "$node_bin" --no-global-search-paths bin/sassato.js --version --json | "$node_bin" -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).build)') || die "staged CLI failed to report its build; nothing was installed"
[ -n "$new_build" ] || die "the new build reports no build id; nothing was installed"

echo "== proof on a copy of the live database"
copy_live "$into/before.db"
cp -p "$into/before.db" "$into/proof.db"
SASSATO_DB="$into/proof.db" onws "$node_bin" bin/sassato.js migrate || die "migrate failed on the copy; nothing was installed"
SASSATO_DB="$into/proof.db" onws "$node_bin" bin/sassato.js doctor || die "doctor failed on the copy; nothing was installed"
oldreads=1
if ! SASSATO_DB="$into/proof.db" onws "$node_bin" "$old/bin/sassato.js" doctor >/dev/null 2>&1; then oldreads=0; echo "install.sh: warning: the old build cannot read the migrated schema, so a failure after the live migrate will NOT put the old build back" >&2; fi
rm -f "$into"/proof.db*
# T6784: the same commands on copies of the same database, their queries counted, beside the build it replaces.
if [ -z "$ws" ] || [ ! -f scripts/real-db-compare.mjs ]; then echo "install.sh: not compared with the installed build: $([ -n "$ws" ] && echo "this commit has no scripts/real-db-compare.mjs" || echo "the database has no workspace")"
else
  echo "== queries beside the installed build"
  "$node_bin" scripts/real-db-compare.mjs "$src" "$into/before.db" --installed "$old" --workspace "$ws" || die "the new build asks more of the database than the installed one, or that could not be measured (above); growth that is wanted is named in scripts/real-db-allowed.txt; nothing was installed"
fi
if [ "$dry" = 1 ]; then restart_check; : > "$into/done"; armed=0; echo "dry run: the proof passed for $sha ($new_build); nothing was installed"; exit 0; fi

restart_check   # may wait, so before the CI result that the grant is given
if [ -n "$standing_use" ]; then
  standing_ci=$(ci_green) || die "standing installation requires green main CI at switch time"
  onws "$node_bin" "$old/bin/sassato.js" grant install-switch "$standing_use" "$sha" "$new_build" "$standing_ci" --as "$standing_human" --json >/dev/null || die "standing installation switch was refused"
fi
echo "== switch the global link"
: > "$into/switched"; armed=0   # from here the folder holds the old build and the database copy: never removed by a later run
migrated=0
restore() {
  if [ "$kind" = folder ] && [ ! -e "$global" ] && [ -d "$into/old-build" ]; then   # stopped between the two renames
    mv -T "$into/old-build" "$global" && echo "install.sh: the old build $global is back in place" >&2; return 0
  fi
  [ "$(readlink -f "$global")" = "$(readlink -f "$src")" ] || return 0   # the real link decides, not a flag set after the rename
  if [ "$migrated" = 1 ] && [ "$oldreads" = 0 ]; then echo "install.sh: the live migrate ran and the old build cannot read it: the NEW build stays linked ($src); fix forward" >&2; return 0; fi
  if [ "$kind" = folder ]; then rm -f "$global" && mv -T "$into/old-build" "$global"
  else ln -sfn "$old" "$global.tmp" && mv -T "$global.tmp" "$global"; fi && [ "$(readlink -f "$global")" = "$old" ] || { echo "install.sh: COULD NOT put the old build $old back; relink $global by hand" >&2; return 0; }
  echo "install.sh: the old build $old is back in place" >&2
}
fail() { restore; exit 1; }
trap 'restore; exit 130' INT TERM
if [ "$kind" = folder ]; then
  mv -T "$global" "$into/old-build" || die "could not move the old folder; the old build is untouched"
  ln -s "$src" "$global" || { mv -T "$into/old-build" "$global"; die "could not make the link; the old folder is back"; }
else
  ln -sfn "$src" "$global.tmp" && mv -T "$global.tmp" "$global" || { rm -f "$global.tmp"; die "could not switch the link; the old build is untouched"; }
fi
got=$(sassato --version --json | "$node_bin" -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).build)') || fail
[ "$got" = "$new_build" ] || { echo "install.sh: the installed command reports build $got, not $new_build" >&2; fail; }
migrated=1
onws sassato migrate || fail
onws sassato doctor || fail
: > "$into/done"
trap - INT TERM
echo "installed $sha (build $new_build) from $src; the old build and the database copy $into/before.db are kept"
others=$(find "$(dirname "$into")" -maxdepth 1 -name 'install-*' ! -path "$into" 2>/dev/null | sort)
if [ -n "$others" ]; then echo "older install folders (each holds a copy of the live database; a human removes them, nothing here deletes):"; echo "$others" | while read -r d; do du -sh "$d"; done; fi
