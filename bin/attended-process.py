"""Linux attended-only observations. Never a confinement or detached-job proof."""
import json
import os
import select
import signal
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path


def record(pid, scanning=False):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
        # While the kernel removes an exited process, its stat answers -1 for both the group and
        # the session (T1956): it is gone, not a process that moved to another group.
        if fields[0] in ("Z", "X") and fields[2] == "-1" and fields[3] == "-1":
            return None
        return {"pid": pid, "state": fields[0], "parent": int(fields[1]), "group": int(fields[2]),
                "session": int(fields[3]), "start": fields[19]}
    except FileNotFoundError:
        return None
    except ProcessLookupError:
        # An unrelated process listed by the scan can exit between the listing and the read,
        # and the kernel then answers ESRCH: that process is gone, so it is skipped. The
        # pinned leader is read without this, so its guard is unchanged.
        if scanning:
            return None
        raise


# Codex's TUI on WSL keeps one clipboard reader for its whole life: Windows PowerShell started
# through WSL's /init, a direct child of the TUI, in its group, reading stdin line by line and
# answering with Get-Clipboard. It ends when the TUI's end closes its stdin. It is listed apart
# from the live members, so it does not block retirement, and the group still counts as exited
# only when it is gone too (T953). It is known by its real executable, its exact arguments and
# its whole script (compared without outer whitespace); anything else blocks as before. Should a
# reader outlive the TUI (another holder of its stdin, or reparented once its parent is gone), the
# group is not exited, retirement's TERM deadline passes and it fails without KILL, as before.
CLIPBOARD_SCRIPT = """$ErrorActionPreference = 'Stop'
$out = [Console]::OpenStandardOutput()
$utf8 = [System.Text.UTF8Encoding]::new($false)
while ($null -ne [Console]::ReadLine()) {
    $bytes = $utf8.GetBytes([string](Get-Clipboard -Raw))
    $header = [BitConverter]::GetBytes([uint32]$bytes.Length)
    $out.Write($header, 0, $header.Length)
    $out.Write($bytes, 0, $bytes.Length)
    $out.Flush()
}"""
# WSL starts a Windows program through its /init, which is then the process's real executable.
WSL_INIT_EXE = "/init"
# Windows PowerShell where Windows installs it, as WSL mounts the system drive.
WINDOWS_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"


def cmdline(pid):
    try:
        return Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
    except (FileNotFoundError, ProcessLookupError):
        return []


def clipboard_helper(row, leader):
    if row["parent"] != leader or row["pid"] == leader:
        return False
    try:
        if os.readlink(f"/proc/{row['pid']}/exe") != WSL_INIT_EXE:
            return False
    except OSError:
        return False
    argv = [part.decode("utf-8", "replace") for part in cmdline(row["pid"])]
    if argv and argv[-1] == "":
        argv.pop()
    return (len(argv) == 7 and argv[0] == "/init" and argv[1] == argv[2] == WINDOWS_POWERSHELL
            and argv[3:6] == ["-NoProfile", "-NonInteractive", "-Command"]
            and argv[6].strip() == CLIPBOARD_SCRIPT)


# A supervised Codex generation's own long-lived helpers (T3159), known only by proof, never by a name alone:
# the app server its bootstrap started and recorded (pid and boot:start, passed in SASSATO_ATTENDED_CODEX), a direct
# child of the leader in its group; and the one code-mode host that app server starts, a direct child of it whose
# executable is codex-code-mode-host in the app server's own executable directory, with exactly these arguments.
# Anything else under either of them is not theirs and is left in the lists, where it blocks as before.
CODE_MODE_HOST = "codex-code-mode-host"
CODE_MODE_HOST_ARGS = ["--listen", "grpc+stdio://"]


def codex_recorded():
    raw = os.environ.get("SASSATO_ATTENDED_CODEX", "")
    if not raw:
        return None
    request = json.loads(raw)
    server = request["app_server"]
    return {"pid": int(server["pid"]), "start": str(server["start"]),
            "role": request.get("role"), "generation": request.get("generation")}


def exe_of(pid):
    try:
        return os.readlink(f"/proc/{pid}/exe")
    except OSError:
        return None


def args_of(pid):
    argv = [part.decode("utf-8", "replace") for part in cmdline(pid)]
    if argv and argv[-1] == "":
        argv.pop()
    return argv


def is_app_server(row, leader, recorded):
    boot, start = recorded["start"].split(":")
    return (row is not None and row["pid"] == recorded["pid"] and row["start"] == start and row["parent"] == leader
            and row["group"] == leader and Path("/proc/sys/kernel/random/boot_id").read_text().strip() == boot)


def host_path(server_pid):
    exe = exe_of(server_pid)
    return os.path.join(os.path.dirname(exe), CODE_MODE_HOST) if exe else None


def is_host(row, server_pid, path):
    return (path is not None and row["parent"] == server_pid and exe_of(row["pid"]) == path
            and args_of(row["pid"])[1:] == CODE_MODE_HOST_ARGS)


def is_watcher(row, leader, recorded):
    # The bootstrap spawns node with the absolute script path before execing the window.
    # An install can change that path. Bind the child to this launch and recorded server instead.
    if row["parent"] != leader or row["group"] != leader or row["session"] != leader:
        return False
    pid = row["pid"]
    args = args_of(pid)
    if (len(args) != 2 or not os.path.isabs(args[1]) or os.path.basename(args[1]) != "supervised-watch.js"
            or os.path.basename(exe_of(pid) or "") not in ("node", "nodejs")):
        return False
    if not recorded["role"] or not recorded["generation"]:
        return False
    try:
        fields = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
    except OSError:
        return False
    return all(f"{key}={value}".encode() in fields for key, value in (
        ("SASSATO_ROLE", recorded["role"]), ("SASSATO_WORKER_GENERATION", recorded["generation"]),
        ("SASSATO_CODEX_SERVER_PID", recorded["pid"])))


def codex_own(leader, everyone, recorded):
    """The proven app server, its one host and the leader’s one watcher. Duplicates stay foreign."""
    server = everyone.get(recorded["pid"])
    if not is_app_server(server, leader, recorded):
        return {"app_server": None, "host": None}
    path = host_path(server["pid"])
    hosts = [row for row in everyone.values() if is_host(row, server["pid"], path)]
    watchers = [row for row in everyone.values() if is_watcher(row, leader, recorded)]
    return {"app_server": server, "host": hosts[0] if len(hosts) == 1 else None,
            "watcher": watchers[0] if len(watchers) == 1 else None}


def observe(pid, identity):
    boot, start = identity.split(":")
    if Path("/proc/sys/kernel/random/boot_id").read_text().strip() != boot:
        raise RuntimeError("Boot identity changed")
    leader = record(pid)
    if leader and (leader["start"] != start or leader["group"] != pid or leader["session"] != pid):
        raise RuntimeError("Leader identity or original process group changed")
    members, helpers, everyone = [], [], {}
    for path in Path("/proc").iterdir():
        if path.name.isdecimal():
            row = record(int(path.name), scanning=True)
            if row and row["state"] not in ("Z", "X"):
                everyone[row["pid"]] = row
            if row and row["group"] == pid and row["state"] not in ("Z", "X"):
                # One reader at most: a second is not Codex's and blocks like any other member.
                (helpers if not helpers and clipboard_helper(row, pid) else members).append(row)
    members.sort(key=lambda row: row["pid"])
    helpers.sort(key=lambda row: row["pid"])
    # Live processes that descend from the leader by parent but sit in another group or session (a setsid child
    # keeps its parent until that exits). Work reparented to init after a double fork is in neither list.
    inside = {row["pid"] for row in members + helpers} | {pid}
    outside = []
    for row in everyone.values():
        chain, at = set(), row
        while at and at["pid"] not in chain and at["pid"] > 1:
            chain.add(at["pid"])
            if at["parent"] == pid:
                if row["pid"] not in inside:
                    outside.append(row)
                break
            at = everyone.get(at["parent"])
    outside.sort(key=lambda row: row["pid"])
    own = None
    recorded = codex_recorded()
    if recorded:
        own = codex_own(pid, everyone, recorded)
        mine = {row["pid"] for row in own.values() if row}
        members = [row for row in members if row["pid"] not in mine]
        outside = [row for row in outside if row["pid"] not in mine]
    # The leader is read again after the scan: if it exited or changed meanwhile, a survivor may have been
    # reparented before its row was read, so the parent-derived list cannot be trusted (None = unknown).
    if leader and leader["state"] not in ("Z", "X"):
        after = record(pid)
        if not after or after["start"] != leader["start"] or after["state"] in ("Z", "X"):
            leader, outside = after, None
    result = {"leader": leader, "live_members": members, "helpers": helpers, "outside_group": outside,
              "exited": not members and not helpers and (leader is None or leader["state"] in ("Z", "X"))}
    if own is not None:
        result["codex_own"] = own
    return result


def read_asked(connection, workspace, role, judged):
    """A read that may be this role's, asked for since the round judged them all (T6609, T6690; readsJudged in
    src/supervisor-reads.ts): the submission names the role, or asks the kind it is a slot of. Whether it is the role's to
    give is not worked out here: nothing is signalled, and the next round judges it by its own rules."""
    # The same when who is a slot of what may have changed, or whether the role is under the workers setting at all.
    if connection.execute("SELECT 1 FROM events WHERE workspace_id=? AND id>? AND (entity='workspace' AND action='settings-updated' OR entity='supervisor-policy' OR entity='role' AND entity_id=?) LIMIT 1", (workspace, judged['upto'], role)).fetchone():
        raise RuntimeError('The settings or the role changed before signal')
    for (detail,) in connection.execute("SELECT detail FROM events WHERE workspace_id=? AND id>? AND entity='task' AND action='submitted'", (workspace, judged['upto'])):
        asked = json.loads(detail)
        if role in (asked.get('reviewers') or []) or set(asked.get('reviewer_kinds') or []) & set(judged['kinds']):
            return True
    return False


# Whether a signal may have been sent. A failure says so, and only a plain "no" lets the caller treat it as a refusal (T6554).
SIGNALLED = False


def terminate(fd):
    global SIGNALLED
    SIGNALLED = True
    signal.pidfd_send_signal(fd, signal.SIGTERM)


def separate_job(row, known):
    """T6554: a job of another role, worker and checkout, judged so before the signal and unchanged since, its runner alive."""
    if row["status"] != "running" or row["orphans"] not in (None, "[]") or not any(all(row[key] == job[key] for key in job) for job in known):
        return False
    boot, start = row["process_start"].split(":")
    runner = record(row["pid"], scanning=True)
    if not runner or runner["state"] in ("Z", "X") or runner["start"] != start or Path("/proc/sys/kernel/random/boot_id").read_text().strip() != boot:
        return False
    try:
        return " ".join(os.readlink(f"/proc/{row['pid']}/ns/{kind}") for kind in ("pid", "cgroup")) == row["runner_ns"]
    except OSError:  # it ended between the two reads
        return False


# An open task that cannot be started yet: WAITING_TASK_SQL of src/task-readiness.ts, with the time of now as its parameter (T6822).
WAITING = """(tasks.status='open' AND (coalesce(tasks.not_before,'')>? OR EXISTS (SELECT 1 FROM dependencies d
  JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=tasks.workspace_id AND d.task_id=tasks.id AND p.status!='done')))"""


def signal_guards(fd):
    guards = json.loads(os.environ['SASSATO_ATTENDED_SIGNAL_GUARDS'])
    busy = subprocess.run([guards['node'], guards['busy_helper']], env={**os.environ, 'SASSATO_ATTENDED_BUSY_CHECKS': json.dumps(guards['busy_checks'])}, capture_output=True, text=True, check=False)
    if busy.returncode != 0:
        raise RuntimeError('External busy guards changed or failed immediately before signal')
    if guards['stop_file'] is None:
        raise RuntimeError('An explicit stop-file guard is required')
    if os.path.lexists(guards['stop_file']):
        raise RuntimeError('STOP arrived before signal')
    with sqlite3.connect(Path(guards['db']).as_uri() + '?mode=rw', uri=True) as connection:
        connection.execute('BEGIN IMMEDIATE')
        worker = connection.execute("SELECT generation,state,pid,process_start FROM managed_workers WHERE id=?", (guards['worker_id'],)).fetchone()
        if not worker or worker[0] != guards['generation'] or worker[1] != 'retiring':
            raise RuntimeError('Generation or retirement state changed')
        # Which tasks it holds and in what state, not their versions: another role's note after ready changes a version
        # and nothing the successor takes over (T3159, as the replacement read since T3136). A task held must still be
        # doing or in review and not human-only.
        held = lambda rows: [{'id': r['id'], 'status': r['status'], 'owner': r['owner']} for r in rows]
        now = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        rows = [dict(zip(('id', 'status', 'owner', 'human_only', 'waiting'), row)) for row in connection.execute(f"SELECT id,status,owner,human_only,{WAITING} FROM tasks WHERE workspace_id=? AND owner=? AND status NOT IN ('done','dropped') ORDER BY id", (now, guards['workspace'], guards['roles'][0]))]
        # T4727: a finish asked of a name a human moved under the workers setting leaves its parked tasks to the name, and
        # those that cannot be started yet (T6822).
        role = guards['roles'][0]
        settings = connection.execute("SELECT detail FROM events WHERE workspace_id=? AND entity='workspace' AND action IN ('created','settings-updated') ORDER BY id DESC LIMIT 1", (guards['workspace'],)).fetchone()
        lists = json.loads(settings[0]).get('settings', {}) if settings else {}
        moved = bool(guards.get('idle_shutdown')) and role in lists.get('workers_names', [])
        parked = 'blocked' if moved else ''
        working = [r for r in rows if r['status'] != parked and not (moved and r['waiting'])]
        # T5985: a silent worker is ended with the tasks it holds as they are, its parked ones too: nobody takes them over here.
        silent = bool(guards.get('silent'))
        if silent and role not in lists.get('end_silent_roles', []):
            raise RuntimeError('Permission to end a silent worker removed before signal')
        allowed = ('open', 'blocked', 'doing', 'review') if silent else ('doing', 'review')
        if held(rows) != held(guards['task_versions']) or any(r['human_only'] or r['status'] not in allowed for r in (rows if silent else working)):
            raise RuntimeError('Task ownership/status changed before signal')
        if guards.get('idle_shutdown'):
            if not moved and role not in lists.get('finish_roles', []):
                raise RuntimeError('Idle shutdown permission removed before signal')
            targeted = connection.execute(f"SELECT 1 FROM tasks WHERE workspace_id=? AND owner IS NULL AND for_role=? AND status NOT IN ('done','dropped',?) AND NOT (? AND {WAITING}) LIMIT 1", (guards['workspace'], role, parked, moved, now)).fetchone()
            # T6609: mail sent after ready waits for the next generation; without a ready event all of it counts.
            mail = connection.execute("SELECT 1 FROM receipts r WHERE r.workspace_id=? AND r.recipient=? AND r.state!='done' AND NOT EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=r.workspace_id AND e.entity='message' AND e.entity_id='M'||r.message_id AND e.action='sent' AND e.id>?) LIMIT 1", (guards['workspace'], role, guards.get('ready_event'))).fetchone()
            if working or targeted or mail or read_asked(connection, guards['workspace'], role, guards['reads']):
                raise RuntimeError('Work arrived before idle shutdown')
        plan = guards.get('plan')
        if plan and plan.get('until') is not None and time.time() * 1000 >= plan['until']:
            raise RuntimeError('A placement rule began or ended before signal')
        if plan and connection.execute("SELECT 1 FROM events WHERE workspace_id=? AND id>? AND (entity IN ('workspace','rule') OR entity IN ('role','role-next') AND entity_id=? OR entity='task' AND entity_id=?) LIMIT 1", (guards['workspace'], plan['since'], role, plan['task'])).fetchone():
            raise RuntimeError('What the successor would start with changed before signal')
        handoff = guards.get('handoff')
        if handoff and connection.execute("SELECT 1 FROM events WHERE workspace_id=? AND id>? AND entity='task-handoff' AND entity_id=? LIMIT 1", (guards['workspace'], handoff['since'], handoff['task'])).fetchone():
            raise RuntimeError('The pending handoff changed before signal')
        progress = connection.execute("SELECT id,detail FROM events WHERE workspace_id=? AND entity='notification-progress' AND entity_id=? AND action='saved' ORDER BY id DESC LIMIT 1", (guards['workspace'], guards['roles'][0])).fetchone()
        expected = guards['notification_progress']
        if not progress or 'E' + str(progress[0]) != expected['id']:
            raise RuntimeError('Handled notification progress changed before signal')
        if connection.execute('SELECT 1 FROM stop_requests WHERE workspace_id=? AND role IN (?,?) AND cleared_at IS NULL', (guards['workspace'], *guards['roles'])).fetchone():
            raise RuntimeError('STOP arrived before signal')
        jobs = connection.execute("SELECT * FROM jobs WHERE status IN ('waiting','running') OR (orphans IS NOT NULL AND orphans!='[]')")
        columns = [column[0] for column in jobs.description]
        if not all(separate_job(dict(zip(columns, row)), guards.get('separate_jobs', [])) for row in jobs):
            raise RuntimeError('A running/unknown protected job arrived before signal')
        if os.path.lexists(guards['stop_file']):
            raise RuntimeError('STOP arrived immediately before signal')
        terminate(fd)


def await_exit(fd, pid, identity, seconds=30):
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        # Only POLLIN on the pidfd reports the exit; an error or invalid event is no evidence.
        if any(mask & select.POLLIN for _, mask in poll.poll(50)):
            # The pidfd says the leader has exited; while it is being reaped, reading its
            # stat can answer ESRCH. That is the exit we wait for, so look again (T959).
            try:
                after = observe(pid, identity)
            except ProcessLookupError:
                time.sleep(0.01)
                continue
            if after["exited"]:
                return {**after, "pidfd_exit": True, "signal": "TERM"}
        time.sleep(0.01)
    raise RuntimeError("TERM deadline elapsed; no KILL and no successor")


def pinned_helper(row, what):
    """Open the helper's pidfd first, then prove it is still the process that was proven: start, executable, arguments."""
    fd = os.pidfd_open(row["pid"])
    try:
        check_helper(fd, row, what, exe_of(row["pid"]), args_of(row["pid"]))
    except Exception:
        os.close(fd)
        raise
    return {"fd": fd, "row": row, "exe": exe_of(row["pid"]), "args": args_of(row["pid"]), "what": what}


def check_helper(fd, row, what, exe, args):
    now = record(row["pid"])
    if not now or now["start"] != row["start"] or now["state"] in ("Z", "X") or exe_of(row["pid"]) != exe or args_of(row["pid"]) != args:
        raise RuntimeError(f"The {what} (pid {row['pid']}) changed before its signal")


def gone(fd):
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    return any(mask & select.POLLIN for _, mask in poll.poll(0))


# How long a helper that no longer reads as itself may take to be reported gone by its own pidfd (T3801).
HELPER_EXIT_SECONDS = 2


# One deadline for the whole Codex retirement, from the first TERM: well inside the 50 s the supervisor gives the helper,
# so a step that does not end is reported with its step and pid instead of the helper being killed mid-wait (T3159).
CODEX_RETIRE_SECONDS = 30


def end_helper(helper, deadline):
    """TERM through the pinned pidfd, after proving it once more; wait for the exit. No KILL."""
    fd, row, what = helper["fd"], helper["row"], helper["what"]
    if gone(fd):
        return "ended by itself"
    try:
        check_helper(fd, row, what, helper["exe"], helper["args"])
    except Exception:
        # An ending process loses its executable and arguments before its pidfd reports the exit (T3801). Only that same
        # pidfd can say it ended; whatever else it is gets no signal and is refused.
        settle = min(deadline, time.monotonic() + HELPER_EXIT_SECONDS)
        while time.monotonic() < settle:
            if gone(fd):
                return "ended by itself"
            time.sleep(0.01)
        raise
    terminate(fd)
    while time.monotonic() < deadline:
        if gone(fd):
            return "TERM"
        time.sleep(0.01)
    raise RuntimeError(f"TERM deadline elapsed at the {what} step: pid {row['pid']} is left; no KILL and no successor")


def await_leader(fd, pid, identity, mine, deadline):
    """The leader's exit, and its clipboard reader with it; the pinned helpers, now reparented, are ended next."""
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    while time.monotonic() < deadline:
        if any(mask & select.POLLIN for _, mask in poll.poll(50)):
            try:
                after = observe(pid, identity)
            except ProcessLookupError:
                time.sleep(0.01)
                continue
            members = [row for row in after["live_members"] if row["pid"] not in mine]
            outside = [row for row in (after["outside_group"] or []) if row["pid"] not in mine]
            if not members and not after["helpers"] and not outside and (after["leader"] is None or after["leader"]["state"] in ("Z", "X")):
                return after
        time.sleep(0.01)
    raise RuntimeError(f"TERM deadline elapsed at the leader step: pid {pid} or its clipboard reader is left; no KILL and no successor")


def main():
    action, raw_pid, identity = sys.argv[1:]
    pid = int(raw_pid)
    if pid <= 1 or action not in ("observe", "retire"):
        raise RuntimeError("Invalid attended process request")
    before = observe(pid, identity)
    if action == "observe" or before["exited"]:
        return before
    if [row["pid"] for row in before["live_members"]] != [pid]:
        raise RuntimeError("Other live process-group members block retirement")
    own = before.get("codex_own")
    if own is not None and (own["app_server"] is None or before["outside_group"] is None or before["outside_group"]):
        raise RuntimeError("The recorded app server is not proven, or another process is under the generation: retirement stands down")
    fd = os.pidfd_open(pid)
    helpers = []
    try:
        # Pin first, then revalidate; never signal through a numeric PID/PGID.
        if own is not None:
            for key, what in (("app_server", "app server"), ("host", "code-mode host"), ("watcher", "watcher")):
                if own[key]:
                    helpers.append(pinned_helper(own[key], what))
        pinned = observe(pid, identity)
        if pinned["exited"]:
            return pinned
        if [row["pid"] for row in pinned["live_members"]] != [pid]:
            raise RuntimeError("Process group changed before retirement")
        if own is not None and ({h["row"]["pid"] for h in helpers} != {row["pid"] for row in pinned["codex_own"].values() if row} or pinned["outside_group"] is None or pinned["outside_group"]):
            raise RuntimeError("The generation's own helpers changed before retirement")
        signal_guards(fd)
        if own is None:
            return await_exit(fd, pid, identity)
        deadline = time.monotonic() + CODEX_RETIRE_SECONDS
        # The order (T3159): the leader with its clipboard reader, then the app server, then any surviving host and watcher.
        await_leader(fd, pid, identity, {h["row"]["pid"] for h in helpers}, deadline)
        steps = {h["what"]: end_helper(h, deadline) for h in helpers}
        # Look once more with the helpers gone: exited only when the whole generation is (T3159).
        after = observe(pid, identity)
        if not after["exited"] or after["outside_group"]:
            raise RuntimeError("The generation is not gone after its helpers ended: no successor")
        return {**after, "pidfd_exit": True, "signal": "TERM", "codex_steps": steps}
    finally:
        for h in helpers:
            os.close(h["fd"])
        os.close(fd)


if __name__ == "__main__":
    try:
        print(json.dumps(main()))
    except Exception as error:
        print(json.dumps({"error": str(error), "signalled": SIGNALLED}))
        sys.exit(4)
