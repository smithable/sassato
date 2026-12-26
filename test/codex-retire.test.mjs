import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// T3159: a ready Codex generation is retired with its own helpers, proven from /proc and ended in a fixed order: the leader
// with its clipboard reader, then the recorded app server, then that server's code-mode host. Real processes: hard links
// of this Python stand in for the codex executables, so the executable-path proof runs as it does on the machine; the
// code-mode host's exact arguments and WSL's /init are pointed at what the stand-ins are (as the T953 tests do).
const helper = fileURLToPath(new URL('../bin/attended-process.py', import.meta.url)), proof = fileURLToPath(new URL('../extensions/codex-processes.py', import.meta.url));

const run = (mode) => spawnSync('python3', ['-c', `
import importlib.util, os, json, shutil, signal, subprocess, sys, tempfile, time, pathlib
spec = importlib.util.spec_from_file_location("ap", ${JSON.stringify(helper)})
ap = importlib.util.module_from_spec(spec); spec.loader.exec_module(ap)
mode = ${JSON.stringify(mode)}
HOST = "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(120)" if mode == "stubborn host" else "import time; time.sleep(120)"
ap.HELPERS_RETIRE_SECONDS = 3
os.environ["SASSATO_ATTENDED_PROOF"] = ${JSON.stringify(proof)}
codex = ap.proof()
codex.CODE_MODE_HOST_ARGS = ["-c", HOST]
codex.WSL_INIT_EXE = os.path.realpath(sys.executable)
ap.signal_guards = lambda fd: signal.pidfd_send_signal(fd, signal.SIGTERM)  # the guards have tests of their own
boot = pathlib.Path("/proc/sys/kernel/random/boot_id").read_text().strip()
start = lambda pid: pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()[19]
def alive(pid):
    try:
        return pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()[0] not in ("Z", "X")
    except OSError:
        return False
with tempfile.TemporaryDirectory() as tmp:
    real = os.path.realpath(sys.executable)
    for name in ("codex", "codex-code-mode-host"):
        try:
            os.link(real, os.path.join(tmp, name))
        except OSError:
            shutil.copy2(real, os.path.join(tmp, name))
    ps = os.path.join(tmp, "powershell.exe")
    pathlib.Path(ps).write_text("import sys\\nfor _ in sys.stdin: pass\\n")
    codex.WINDOWS_POWERSHELL = ps
    pids = os.path.join(tmp, "pids")
    server_script = f"""
import json, subprocess, sys, time
hosts = [subprocess.Popen([{os.path.join(tmp, 'codex-code-mode-host')!r}, "-c", {HOST!r}], start_new_session=True) for _ in range({2 if mode == 'two hosts' else 1})]
extra = [subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"], start_new_session=True)] if {mode == 'foreign child'} else []
open({pids!r} + ".server", "w").write(json.dumps({{"hosts": [h.pid for h in hosts], "extra": [e.pid for e in extra]}}))
time.sleep(120)
"""
    script = os.path.join(tmp, "supervised-watch.js")
    pathlib.Path(script).write_text("setTimeout(()=>{},60000);")
    node = ${JSON.stringify(process.execPath)}
    leader_script = f"""
import os, subprocess, sys, time
server = subprocess.Popen([{os.path.join(tmp, 'codex')!r}, "-c", {server_script!r}])
reader = subprocess.Popen(["/init", {ps!r}, {ps!r}, "-NoProfile", "-NonInteractive", "-Command", {codex.CLIPBOARD_SCRIPT!r}], executable=sys.executable, stdin=subprocess.PIPE)
env = dict(SASSATO_ROLE={'other' if mode == 'wrong role' else 'builder'!r}, SASSATO_WORKER_GENERATION="1", SASSATO_CODEX_SERVER_PID=str(server.pid))
watchers = [subprocess.Popen([{node!r}, {script!r}], env=env) for _ in range({2 if mode == 'two watchers' else int(mode in ('watcher','wrong role'))})]
open({pids!r}, "w").write(" ".join(str(p.pid) for p in [server, reader, *watchers]))
time.sleep(120)
"""
    leader = subprocess.Popen([sys.executable, "-c", leader_script], start_new_session=True)
    for _ in range(500):
        if os.path.exists(pids + ".server") and os.path.getsize(pids + ".server"):
            break
        time.sleep(0.02)
    time.sleep(0.2)
    server, reader, *watchers = map(int, pathlib.Path(pids).read_text().split())
    inner = json.loads(pathlib.Path(pids + ".server").read_text())
    every = [leader.pid, server, reader, *watchers, *inner["hosts"], *inner["extra"]]
    recorded = f"{boot}:{'1' if mode == 'another start' else start(server)}"
    os.environ["SASSATO_ATTENDED_OWN"] = json.dumps({"role": "builder", "generation": 1, "app_server": {"pid": server, "start": recorded}})
    if watchers:
        row = ap.record(watchers[0])
        assert not codex.is_watcher({**row, "parent": os.getpid()}, leader.pid, ap.recorded_server(), ap.args_of, ap.exe_of)
        assert codex.is_watcher(row, leader.pid, ap.recorded_server(), ap.args_of, ap.exe_of) == (mode != 'wrong role')
    sys.argv = ["attended-process.py", "retire", str(leader.pid), f"{boot}:{start(leader.pid)}"]
    try:
        out = ap.main()
    except Exception as error:
        out = {"error": str(error)}
    leader.poll()
    left = [name for name, pid in [("leader", leader.pid), ("app server", server), ("reader", reader)] + [("watcher", w) for w in watchers] + [("host", h) for h in inner["hosts"]] + [("extra", e) for e in inner["extra"]] if alive(pid)]
    for pid in every:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    leader.wait()
print(json.dumps({"error": out.get("error"), "steps": out.get("steps"), "exited": out.get("exited"), "left": left}))
`], { encoding: 'utf8', timeout: 120_000 });

const result = (mode) => {
  const r = run(mode);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
};

test('a Codex generation with its app server, code-mode host and clipboard reader is ended in order, all of them, by TERM', () => {
  const r = result('own');
  assert.equal(r.error, null);
  assert.equal(r.exited, true);
  assert.deepEqual(r.steps, { 'app server': 'TERM', 'code-mode host': 'TERM' });
  assert.deepEqual(r.left, []);
});

test('a foreign child of the app server stands the retirement down before any signal', () => {
  const r = result('foreign child');
  assert.match(r.error, /another process is under the generation/);
  assert.deepEqual(r.left.sort(), ['app server', 'extra', 'host', 'leader', 'reader']);
});

test('an app server whose start is not the recorded one is not proven: nothing is signalled', () => {
  const r = result('another start');
  assert.match(r.error, /Other live process-group members block retirement|not proven/);
  assert.deepEqual(r.left.sort(), ['app server', 'host', 'leader', 'reader']);
});

test('a second code-mode host is not the one: nothing is signalled', () => {
  const r = result('two hosts');
  assert.match(r.error, /another process is under the generation/);
  assert.deepEqual(r.left.sort(), ['app server', 'host', 'host', 'leader', 'reader']);
});

test('a code-mode host that ignores TERM blocks at its step, with its pid, inside the deadline, and is not KILLed',()=>{
  const started=Date.now(),r=result('stubborn host');
  assert.match(r.error,/TERM deadline elapsed at the code-mode host step: pid \d+ is left/);
  assert.deepEqual(r.left,['host']);
  assert.ok(Date.now()-started<30_000);
});

test('the recorded server and a single watcher in another build directory are retired together',()=>{
  const r=result('watcher');
  assert.equal(r.error,null);
  assert.equal(r.steps.watcher,'TERM');
  assert.deepEqual(r.left,[]);
});
for(const mode of ['wrong role','two watchers'])test(mode+' blocks retirement before any signal',()=>{
  const r=result(mode);
  assert.match(r.error,/Other live process-group members/);
  assert.ok(r.left.includes('leader')&&r.left.includes('app server')&&r.left.includes('watcher'));
});
