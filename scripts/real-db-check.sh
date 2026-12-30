#!/usr/bin/env bash
# T2578: checks a sassato build against a clone of the real database before it is installed.
#   scripts/real-db-check.sh BUILD_DIR DB_PATH [--workspace NAME] [--role ROLE] [--from ROLE] [--installed DIR]
# The database is copied with SQLite's own backup (never cp of a live file) into a new private folder (mode 700) under the
# user's state directory, never inside a repository, and the copy is deleted at the end, also on failure. Everything runs
# against the copy with the build under test; the real database is only read. No row content is printed: only times,
# exit codes and the verdict. The copy holds people's words: none of it goes into a repository, CI, a pull request or a reviewer's input.
# A wake writes nothing outside the database (no pid or log file); SQLite's -wal and -shm files sit beside the copy, in the private folder.
# Error text is never printed (it can carry row text): only exit codes and line counts.
# Checks: migrate; doctor; a wake for ROLE ends within 150 s naming an urgent mail sent to it; one look of the wake loop
# is under 1 s; and the queries of each command beside those of the installed build (T6784, real-db-compare.mjs, on copies of its own) (read it on an idle machine: gate-idle.sh exit 0; a gate or test run beside it inflates every time); context, inbox, tasks and humans are each under 5 s. The last line is the verdict, for the announcement to quote.
set -u
usage() { echo "usage: $0 BUILD_DIR DB_PATH [--workspace NAME] [--role ROLE] [--from ROLE] [--installed DIR]" >&2; exit 2; }
[ $# -ge 2 ] || usage
BUILD=$(cd "$1" 2>/dev/null && pwd) || { echo "no build directory: $1" >&2; exit 2; }
DB=$2; shift 2
WORKSPACE=smithable ROLE=c FROM=fable INSTALLED= AS=()
HERE=$(cd "$(dirname "$0")" && pwd)
while [ $# -gt 0 ]; do
  case $1 in
    --workspace) [ $# -ge 2 ] || usage; WORKSPACE=$2; shift 2 ;;
    --role) [ $# -ge 2 ] || usage; ROLE=$2 AS=(--role "$2"); shift 2 ;;
    --from) [ $# -ge 2 ] || usage; FROM=$2; shift 2 ;;
    --installed) [ $# -ge 2 ] || usage; INSTALLED=$2; shift 2 ;;
    *) usage ;;
  esac
done
[ -f "$DB" ] || { echo "no database: $DB" >&2; exit 2; }
[ -f "$BUILD/bin/sassato.js" ] && [ -f "$BUILD/dist/stalls.js" ] || { echo "not a built sassato: $BUILD (run npm run build)" >&2; exit 2; }
BUILD_REAL=$(cd "$BUILD" && pwd -P)
STATE=${XDG_STATE_HOME:-$HOME/.local/state}/sassato-real-db-check
(umask 077 && mkdir -p "$STATE") || { echo "cannot make $STATE" >&2; exit 2; }
STATE=$(cd "$STATE" && pwd -P)
case "$STATE/" in "$BUILD_REAL"/*|*/repos/*) echo "the state directory must not be inside a repository: $STATE" >&2; exit 2 ;; esac
git -C "$STATE" rev-parse --is-inside-work-tree >/dev/null 2>&1 && { echo "the state directory is inside a git work tree: $STATE" >&2; exit 2; }
chmod 700 "$STATE" || { echo "cannot protect $STATE" >&2; exit 2; }
DIR=$(mktemp -d "$STATE/run.XXXXXX") && chmod 700 "$DIR" || { echo "cannot make a private folder" >&2; exit 2; }
WAKE_PID=
cleanup() { [ -n "$WAKE_PID" ] && { kill "$WAKE_PID" 2>/dev/null; wait "$WAKE_PID" 2>/dev/null; }; WAKE_PID=; rm -rf "$DIR"; [ ! -e "$DIR" ]; }
trap cleanup EXIT
trap 'cleanup && echo "real-db-check INTERRUPTED (the copy is deleted)" || echo "real-db-check INTERRUPTED (the copy may remain: $DIR)"; exit 130' INT TERM HUP
COPY=$DIR/copy.db FAILS=0
export SASSATO_ROLE= SASSATO_WORKSPACE= SASSATO_DB=$COPY   # the default database is never the one a command falls back to
sas() { timeout --kill-after=5 120 node "$BUILD/bin/sassato.js" --db "$COPY" --workspace "$WORKSPACE" "$@"; }
ms() { echo $(( ($(date +%s%N) - $1) / 1000000 )); }
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); }

# The copy: SQLite's backup API, from a read-only handle on the real file.
START=$(date +%s%N)
timeout --kill-after=5 300 node --input-type=module -e '
import { DatabaseSync, backup } from "node:sqlite";
const [from, to] = process.argv.slice(1);
const src = new DatabaseSync(from, { readOnly: true, timeout: 30_000 }); // a lock of a moment on the live file is waited out (T6809)
await backup(src, to); src.close();
' "$DB" "$COPY" 2>"$DIR/backup.err" || { echo "FAIL copy ($(wc -l <"$DIR/backup.err") error lines, not shown)"; cleanup; echo "real-db-check FAIL (the copy did not start)"; exit 1; }
chmod 600 "$COPY"
echo "copy        $(ms "$START") ms, $(( $(stat -c %s "$COPY") / 1048576 )) MB"

# Migrate: opening the copy with the build under test runs its migrations.
START=$(date +%s%N)
sas migrate >"$DIR/migrate.out" 2>"$DIR/migrate.err"; MIGRATE=$?
echo "migrate     $(ms "$START") ms, exit $MIGRATE"
[ "$MIGRATE" -eq 0 ] || fail "migrate exit $MIGRATE ($(wc -l <"$DIR/migrate.err") error lines, not shown)"
START=$(date +%s%N)
sas doctor >"$DIR/doctor.out" 2>"$DIR/doctor.err"; DOCTOR=$?
echo "doctor      $(ms "$START") ms, exit $DOCTOR"
[ "$DOCTOR" -eq 0 ] || fail "doctor exit $DOCTOR ($(wc -l <"$DIR/doctor.err") error lines, not shown)"

# Read commands, each timed. Output goes to files and is never printed.
timed() { # NAME LIMIT_S ARGS...
  local name=$1 limit=$2 t; shift 2
  t=$(date +%s%N); sas "$@" >"$DIR/$name.out" 2>"$DIR/$name.err"; local rc=$?; local took; took=$(ms "$t")
  echo "$(printf '%-11s' "$name") $took ms, exit $rc"
  [ "$rc" -eq 0 ] || fail "$name exit $rc"
  [ "$took" -le $((limit * 1000)) ] || fail "$name took $took ms, limit $limit s"
}
timed context 5 context --as "$ROLE" --brief
timed inbox 5 inbox --as "$ROLE" --peek
timed tasks 5 tasks
timed humans 5 humans --for johan

# One look of the wake loop: findStalls itself (what a waiter's look works out), run on the copy as ROLE, inside a snapshot.
# tellStalls is not timed: it does nothing when the mark is taken or in quiet hours. The run must print its count of stalls.
LOOK=$(timeout --kill-after=5 120 node --input-type=module -e '
const [root, db, ws, role] = process.argv.slice(1);
const { Store } = await import(root + "/dist/storage.js"), { findStalls } = await import(root + "/dist/stalls.js");
const s = new Store(db, role); s.use(ws);
const t = performance.now(); const r = findStalls(s, Date.now());
if (!Array.isArray(r)) throw new Error("findStalls returned no list");
console.log(Math.round(performance.now() - t));
' "$BUILD" "$COPY" "$WORKSPACE" "$ROLE" 2>"$DIR/look.err") || LOOK=
if ! [[ "$LOOK" =~ ^[0-9]+$ ]]; then fail "look: findStalls did not run (exit, $(wc -l <"$DIR/look.err") error lines)"; else
  echo "look        $LOOK ms"
  [ "$LOOK" -le 1000 ] || fail "one look of the wake loop took $LOOK ms, limit 1 s"
fi

# A wake for ROLE, then an urgent mail from FROM: the wake must end within 150 s naming the mail.
# The wake starts from the role's saved cursor (a newer one is refused); the copy's old unread mail may end it early, so the mail is looked for by name.
# The copy carries the live waiter of ROLE (its process is alive on this machine), and a second waiter is refused (exit 4): the check closes it in the copy only.
node -e '
const { DatabaseSync } = require("node:sqlite");
const d = new DatabaseSync(process.argv[1]);
const w = d.prepare("SELECT id FROM workspaces WHERE name=?").get(process.argv[2]);
if (w) d.prepare("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,?,?,?,?,?,?)").run(w.id, "waiter", process.argv[3], process.argv[3], "ended", "{\"reason\":\"real-db-check\",\"cursor\":null}", new Date().toISOString());
d.close();
' "$COPY" "$WORKSPACE" "$ROLE" || fail "could not close the live waiter of $ROLE in the copy"
CURSOR=$(sas progress show --as "$ROLE" 2>/dev/null | grep -o '"cursor": *[0-9]*' | grep -o '[0-9]*' | head -1)
[ -n "$CURSOR" ] || fail "no saved cursor for $ROLE in the copy"
# What a failed wake shows: only a known refusal, by pattern; any other error text is never printed (it could carry the copy's data).
wake_reason() { if grep -Eq '^sassato: A waiter for [a-z0-9_-]+ in [a-z0-9_-]+ is already running' "$DIR/wake.err"; then echo "another waiter for the role is still armed"; else echo "error text not shown"; fi; }
wake() { timeout --kill-after=5 170 node "$BUILD/bin/sassato.js" --db "$COPY" --workspace "$WORKSPACE" wake --since "$CURSOR" --idle-minutes 50 --as "$ROLE" >"$DIR/wake.out" 2>"$DIR/wake.err" & WAKE_PID=$!; }
wake
sleep 3
# A send that waits for receipt must not wait here: --no-confirm where the build knows the flag.
send() { timeout --kill-after=2 30 node "$BUILD/bin/sassato.js" --db "$COPY" --workspace "$WORKSPACE" send "$ROLE" "real-db-check: an urgent mail to see the wake deliver it" --urgent --as "$FROM" "$@" 2>"$DIR/send.err"; }
START=$(date +%s%N)   # one deadline: 150 s from before the send, never reset
MAIL=
send --no-confirm >"$DIR/send.out"; SRC=$?
# Sent again without the flag only when the build refused the flag (a failed send that wrote mail is not repeated).
if [ "$SRC" -ne 0 ] && grep -q "Unknown option '--no-confirm'" "$DIR/send.err"; then send >"$DIR/send.out"; SRC=$?; fi
[ "$SRC" -eq 0 ] && MAIL=$(grep -o 'M[0-9][0-9]*' "$DIR/send.out" | head -1)
if [ -z "$MAIL" ]; then fail "send (exit $SRC, $(wc -l <"$DIR/send.err") error lines, not shown)"; else
  # Old unread mail in the copy can end the first wake before the send: a wake that ended without the mail is started again, once.
  RESTARTED=; VERDICT=
  while :; do
    if ! kill -0 "$WAKE_PID" 2>/dev/null; then
      wait "$WAKE_PID"; WRC=$?; WAKE_PID=
      if [ "$WRC" -eq 0 ] && grep -qw "$MAIL" "$DIR/wake.out"; then VERDICT=ok; break; fi
      # Started again only after a clean end that did not name the mail (old mail in the copy); a crash is a failure.
      if [ "$WRC" -eq 0 ] && [ -z "$RESTARTED" ]; then RESTARTED=1; wake; else VERDICT="the wake ended with exit $WRC without naming $MAIL ($(wake_reason))"; break; fi
    fi
    if [ "$(ms "$START")" -ge 150000 ]; then VERDICT="the wake for $ROLE did not end naming $MAIL within 150 s of the start of the send"; break; fi
    sleep 1
  done
  if [ "$VERDICT" = ok ]; then echo "wake        $(ms "$START") ms after the start of the send, ended naming $MAIL"; else fail "$VERDICT"; fi
fi
[ -n "$WAKE_PID" ] && { kill "$WAKE_PID" 2>/dev/null; wait "$WAKE_PID" 2>/dev/null; }
WAKE_PID=

HEAD_ID=$(cd "$BUILD" && git rev-parse --short HEAD 2>/dev/null || echo unknown)
rm -rf "$DIR"; [ ! -e "$DIR" ] || { echo "real-db-check FAIL the copy could not be deleted: $DIR"; exit 1; }
# Does this build ask more of the database than the installed one? The first copy is gone, so there are never three.
env -u SASSATO_DB node "$HERE/real-db-compare.mjs" "$BUILD" "$DB" --workspace "$WORKSPACE" "${AS[@]}" ${INSTALLED:+--installed "$INSTALLED"} || fail "compared with the installed build (above)"
if [ "$FAILS" -eq 0 ]; then echo "real-db-check PASS $(date -u +%FT%TZ) build $HEAD_ID"; exit 0; fi
echo "real-db-check FAIL $FAILS check(s) $(date -u +%FT%TZ) build $HEAD_ID"; exit 1
