import { processObservation, retirementObservation } from '../dist/attended.js';
import { processIdentity } from '../dist/coordination.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../bin/attended-process.py', import.meta.url)), proof = fileURLToPath(new URL('../extensions/codex-processes.py', import.meta.url));

// A process listed by the /proc scan may exit before its stat is read; Linux then answers ESRCH.
// Run observe() with every non-leader stat read raising ProcessLookupError (T944).
const run = (failLeader) => spawnSync('python3', ['-c', `
import importlib.util, os, pathlib, json
spec = importlib.util.spec_from_file_location("ap", ${JSON.stringify(helper)})
ap = importlib.util.module_from_spec(spec); spec.loader.exec_module(ap)
os.setsid()
me = os.getpid()
real = pathlib.Path.read_text
def read_text(self, *a, **k):
    parts = self.parts
    if len(parts) == 4 and parts[1] == "proc" and parts[3] == "stat" and (parts[2] != str(me) or ${failLeader ? 'True' : 'False'}):
        raise ProcessLookupError(3, "No such process")
    return real(self, *a, **k)
pathlib.Path.read_text = read_text
boot = real(pathlib.Path("/proc/sys/kernel/random/boot_id")).strip()
start = real(pathlib.Path(f"/proc/{me}/stat")).rsplit(") ", 1)[1].split()[19]
try:
    print(json.dumps(ap.observe(me, f"{boot}:{start}")))
except ProcessLookupError:
    print("leader-raised")
`], { encoding: 'utf8' });

test('a scanned process that exits mid-read is skipped', () => {
  const result = run(false);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.trim().startsWith('{'), result.stdout);
});

test('the pinned leader still raises on ESRCH', () => {
  const result = run(true);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'leader-raised');
});

// Codex's TUI on WSL keeps a PowerShell clipboard reader as a child in its group (T953). It is
// listed as a helper, not a live member; any other child still blocks, a second reader blocks,
// and the group is not exited while the reader lives. The real executable check is pointed at
// this Python, which stands in for WSL's /init.
const withChildren = (scripts, { leaderGone = false, otherPath = false, otherProgram = false } = {}) => spawnSync('python3', ['-c', `
import importlib.util, os, pathlib, json, subprocess, sys, tempfile
spec = importlib.util.spec_from_file_location("ap", ${JSON.stringify(helper)})
ap = importlib.util.module_from_spec(spec); spec.loader.exec_module(ap)
os.environ["SASSATO_ATTENDED_PROOF"] = ${JSON.stringify(otherProgram ? '' : proof)}
codex = ap.proof() or ap
codex.WSL_INIT_EXE = os.path.realpath(sys.executable)
os.setsid()
me = os.getpid()
boot = pathlib.Path("/proc/sys/kernel/random/boot_id").read_text().strip()
start = pathlib.Path(f"/proc/{me}/stat").read_text().rsplit(") ", 1)[1].split()[19]
if ${leaderGone ? 'True' : 'False'}:
    real = ap.record
    def record(pid, scanning=False):
        row = real(pid, scanning)
        return {**row, "state": "Z"} if row and pid == me else row
    ap.record = record
with tempfile.TemporaryDirectory() as tmp:
    d = pathlib.Path(tmp) / "Windows" / "System32" / "WindowsPowerShell" / "v1.0"
    d.mkdir(parents=True)
    exe = codex.WINDOWS_POWERSHELL = str(d / "powershell.exe")
    if ${otherPath ? 'True' : 'False'}:
        codex.WINDOWS_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
    pathlib.Path(exe).write_text("import sys\\nfor _ in sys.stdin: pass\\n")
    children = [subprocess.Popen(["/init", exe, exe, "-NoProfile", "-NonInteractive", "-Command", script], executable=sys.executable, stdin=subprocess.PIPE) for script in ${JSON.stringify(scripts)}]
    seen = ap.observe(me, f"{boot}:{start}")
    for child in children:
        child.stdin.close(); child.wait()
    after = ap.observe(me, f"{boot}:{start}")
print(json.dumps({"members": len(seen["live_members"]), "helpers": len(seen["helpers"]), "exited": seen["exited"], "exitedAfter": after["exited"]}))
`], { encoding: 'utf8' });

const reader = `
$ErrorActionPreference = 'Stop'
$out = [Console]::OpenStandardOutput()
$utf8 = [System.Text.UTF8Encoding]::new($false)
while ($null -ne [Console]::ReadLine()) {
    $bytes = $utf8.GetBytes([string](Get-Clipboard -Raw))
    $header = [BitConverter]::GetBytes([uint32]$bytes.Length)
    $out.Write($header, 0, $header.Length)
    $out.Write($bytes, 0, $bytes.Length)
    $out.Flush()
}
`;
const observed = (result) => {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

test('the WSL clipboard reader is a helper, not a blocking member', () => {
  assert.deepEqual(observed(withChildren([reader])), { members: 1, helpers: 1, exited: false, exitedAfter: false });
});

test('a gone leader with its reader alive is not exited until the reader ends', () => {
  assert.deepEqual(observed(withChildren([reader], { leaderGone: true })), { members: 0, helpers: 1, exited: false, exitedAfter: true });
});

test('a script that only mentions the reader still blocks', () => {
  assert.deepEqual(observed(withChildren([`${reader}\nStart-Sleep 60`])), { members: 2, helpers: 0, exited: false, exitedAfter: false });
});

test('a reader at another path blocks', () => {
  assert.deepEqual(observed(withChildren([reader], { otherPath: true })), { members: 2, helpers: 0, exited: false, exitedAfter: false });
});

test('beside a program whose extension proves nothing, the reader blocks', () => {
  assert.deepEqual(observed(withChildren([reader], { otherProgram: true })), { members: 2, helpers: 0, exited: false, exitedAfter: false });
});

test('a second reader blocks', () => {
  assert.deepEqual(observed(withChildren([reader, reader])), { members: 2, helpers: 1, exited: false, exitedAfter: false });
});

// After TERM the pidfd reports the leader's exit; a stat read while it is reaped can answer
// ESRCH. The wait looks again instead of failing the retirement (T959). Before the signal the
// leader's ESRCH still raises (above).
test('the post-TERM wait looks again when the exiting leader answers ESRCH', () => {
  const result = spawnSync('python3', ['-c', `
import importlib.util, os, json, subprocess, sys
spec = importlib.util.spec_from_file_location("ap", ${JSON.stringify(helper)})
ap = importlib.util.module_from_spec(spec); spec.loader.exec_module(ap)
child = subprocess.Popen([sys.executable, "-c", "pass"])
fd = os.pidfd_open(child.pid)
child.wait()
calls = []
def observe(pid, identity):
    calls.append(pid)
    if len(calls) == 1:
        raise ProcessLookupError(3, "No such process")
    return {"leader": None, "live_members": [], "helpers": [], "exited": True}
ap.observe = observe
print(json.dumps({"result": ap.await_exit(fd, child.pid, "x:1", seconds=5), "calls": len(calls)}))
`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.calls, 2);
  assert.equal(out.result.exited, true);
  assert.equal(out.result.pidfd_exit, true);
});

test('the retirement proposal names the clipboard readers that end with the worker (T958)', () => {
  const row = (pid) => ({ pid, group: 10, session: 10, start: `s${pid}`, parent: 10, state: 'S', argv: ['x'] });
  assert.deepEqual(retirementObservation({ leader: row(10), live_members: [row(10)], helpers: [row(11)], exited: false }), {
    leader: { pid: 10, group: 10, session: 10, start: 's10' },
    live_members: [{ pid: 10, group: 10, session: 10, start: 's10' }],
    helpers: [{ pid: 11, group: 10, session: 10, start: 's11' }],
    exited: false,
  });
  assert.deepEqual(retirementObservation({ leader: null, live_members: [], exited: true }).helpers, [], 'an older observation without helpers');
});

// An exited process that the kernel is removing answers -1 for its group and session (T1956).
// A group or session that reads as any other number is still a changed identity.
test('a leader being removed by the kernel counts as gone, a moved one still raises', () => {
  const result = spawnSync('python3', ['-c', `
import importlib.util, os, json
spec = importlib.util.spec_from_file_location("ap", ${JSON.stringify(helper)})
ap = importlib.util.module_from_spec(spec); spec.loader.exec_module(ap)
pid = 999999999
boot = ap.Path("/proc/sys/kernel/random/boot_id").read_text().strip()
read = ap.Path.read_text
def observe(group, session, state="X"):
    fields = [state, "1", str(group), str(session)] + ["0"] * 15 + ["77"]
    ap.Path.read_text = lambda self, *a, **k: f"{pid} (x) " + " ".join(fields) if str(self) == f"/proc/{pid}/stat" else read(self, *a, **k)
    try:
        return ap.observe(pid, boot + ":77")
    except RuntimeError as error:
        return str(error)
print(json.dumps([observe(-1, -1), observe(1, pid), observe(pid, -1), observe(-1, -1, "S")]))
`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const [removed, movedGroup, halfRead, running] = JSON.parse(result.stdout);
  assert.equal(removed.leader, null);
  assert.equal(removed.exited, true);
  assert.match(movedGroup, /Leader identity or original process group changed/);
  assert.match(halfRead, /Leader identity or original process group changed/);
  assert.match(running, /Leader identity or original process group changed/);
});

// T2228 2b: a child that left the group with setsid keeps its parent, so the parent walk lists it; a plain member is not listed twice.
test('observe lists a setsid descendant outside the group by parent, and not a group member', () => {
  const result = spawnSync('python3', ['-c', `
import importlib.util, os, pathlib, json, subprocess, sys
spec = importlib.util.spec_from_file_location("ap", ${JSON.stringify(helper)})
ap = importlib.util.module_from_spec(spec); spec.loader.exec_module(ap)
os.setsid()
me = os.getpid()
boot = pathlib.Path("/proc/sys/kernel/random/boot_id").read_text().strip()
start = pathlib.Path(f"/proc/{me}/stat").read_text().rsplit(") ", 1)[1].split()[19]
inside = subprocess.Popen(["sleep", "30"])
outside = subprocess.Popen(["sleep", "30"], start_new_session=True)
seen = ap.observe(me, f"{boot}:{start}")
inside.kill(); outside.kill(); inside.wait(); outside.wait()
print(json.dumps({"members": [r["pid"] for r in seen["live_members"]], "outside": [r["pid"] for r in seen["outside_group"]], "inside": inside.pid, "outsidePid": outside.pid, "me": me}))
`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const seen = JSON.parse(result.stdout);
  assert.deepEqual(seen.outside, [seen.outsidePid]);
  assert.ok(seen.members.includes(seen.inside) && !seen.members.includes(seen.outsidePid));
});

// T2228 2b-i review: a leader that exits while /proc is scanned leaves its descendants unknown, never an empty list.
test('observe gives no descendants by parent when the leader changed during the scan', () => {
  const result = spawnSync('python3', ['-c', `
import importlib.util, os, pathlib, json
spec = importlib.util.spec_from_file_location("ap", ${JSON.stringify(helper)})
ap = importlib.util.module_from_spec(spec); spec.loader.exec_module(ap)
os.setsid()
me = os.getpid()
boot = pathlib.Path("/proc/sys/kernel/random/boot_id").read_text().strip()
start = pathlib.Path(f"/proc/{me}/stat").read_text().rsplit(") ", 1)[1].split()[19]
real = ap.record
def after_scan(change):
    state = {"seen": False}
    def look(pid, scanning=False):
        row = real(pid, scanning=scanning)
        if pid != me or scanning:
            return row
        if not state["seen"]:
            state["seen"] = True
            return row
        return change(row)
    return look
changes = {"gone": lambda row: None, "zombie": lambda row: {**row, "state": "Z"}, "reused": lambda row: {**row, "start": "1"}}
out = {}
for name, change in changes.items():
    ap.record = after_scan(change)
    seen = ap.observe(me, f"{boot}:{start}")
    out[name] = {"leader": seen["leader"], "outside": seen["outside_group"]}
print(json.dumps(out))
`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const seen = JSON.parse(result.stdout);
  assert.equal(seen.gone.leader, null);
  assert.equal(seen.zombie.leader.state, 'Z');
  assert.equal(seen.reused.leader.start, '1');
  for (const name of ['gone', 'zombie', 'reused']) assert.equal(seen[name].outside, null, name);
});

test('a helper that a busy machine slows past five seconds is still heard (T3161)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-slow-')), path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'python3'), '#!/bin/sh\nsleep 5.5\nexec /usr/bin/python3 "$@"\n', { mode: 0o755 });
  const child = spawn('/usr/bin/sleep', ['60'], { stdio: 'ignore', detached: true });
  t.after(() => child.kill('SIGKILL'));
  await once(child, 'spawn');
  process.env.PATH = `${dir}:${path}`;
  const seen = processObservation({ pid: child.pid, process_start: processIdentity(child.pid) });
  assert.equal(seen.leader.pid, child.pid);
});

// T3801: a helper that is already ending has lost its executable and arguments in /proc while its pidfd does not report the
// exit yet. That is no other process: the same pidfd is asked again for a moment. One that runs on as something else still
// refuses, and gets no signal. The child ends its main thread, or becomes another program, and is held there.
const endHelper = (becomes) => spawnSync('python3', ['-c', `
import importlib.util, json, signal, subprocess, sys, time
spec = importlib.util.spec_from_file_location("ap", ${JSON.stringify(helper)})
ap = importlib.util.module_from_spec(spec); spec.loader.exec_module(ap)
script = """
import ctypes, os, sys, threading, time
print("up", flush=True); sys.stdin.readline()
${becomes}
"""
child = subprocess.Popen([sys.executable, "-c", script], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
child.stdout.readline()
pinned = ap.pinned_helper(ap.record(child.pid), "app server")
child.stdin.write(b"go\\n"); child.stdin.flush()
limit = time.monotonic() + 10
while ap.args_of(child.pid) == pinned["args"] and time.monotonic() < limit:
    time.sleep(0.005)
sent = []
real = signal.pidfd_send_signal
signal.pidfd_send_signal = lambda *a: (sent.append(a[1]), real(*a))
held = not ap.gone(pinned["fd"])
try:
    said = ap.end_helper(pinned, time.monotonic() + 20)
except Exception as error:
    said = str(error).replace(str(child.pid), "N")
print(json.dumps({"held": held, "said": said, "signals": len(sent), "alive": child.poll() is None}))
child.kill(); child.wait()
`], { encoding: 'utf8' });

test('a helper that is already ending counts as ended once its pidfd says so (T3801)', () => {
  const ending = 'threading.Thread(target=lambda: (time.sleep(0.5), os._exit(0))).start(); ctypes.CDLL(None).syscall(ctypes.c_long(93 if os.uname().machine == "aarch64" else 60), 0)';
  assert.deepEqual(observed(endHelper(ending)), { held: true, said: 'ended by itself', signals: 0, alive: false });
});

test('a helper that runs on as another program is still refused, with no signal (T3801)', () => {
  assert.deepEqual(observed(endHelper('os.execv(sys.executable, [sys.executable, "-c", "import time; time.sleep(60)"])')),
    { held: true, said: 'The app server (pid N) changed before its signal', signals: 0, alive: true });
});
