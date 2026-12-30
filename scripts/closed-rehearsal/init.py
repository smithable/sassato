"""The closed copy's first process. It reaps what is orphaned, and when it ends the kernel ends everything else in the copy
and the copy's memory-only files are gone. It ends when the steps have ended, when their time is up, and when its standard
input closes: that is held open by run.mjs, so a killed caller takes the copy with it."""
import json
import os
import select
import signal
import stat
import sys
import time

OUT, LIMIT = "/rehearsal/out", 32 * 1024 * 1024


def close_inherited():
    """Whatever the caller left open: a step could reach it through this process, however high its number."""
    for name in os.listdir("/proc/self/fd"):
        if int(name) > 2:
            try:
                os.close(int(name))
            except OSError:
                pass


assert os.getpid() == 1
close_inherited()
with open("/opt/plan.json", encoding="utf-8") as plan:
    ends = time.monotonic() + json.load(plan)["seconds"]

child = os.fork()
if child == 0:
    os.setsid()
    null, log = os.open("/dev/null", os.O_RDONLY), os.open(f"{OUT}/log", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    os.dup2(null, 0)
    os.dup2(log, 1)
    os.dup2(log, 2)
    close_inherited()
    os.execv("/opt/bin/node", ["node", "/opt/inside.mjs"])

why, status = None, None
while status is None and why is None:
    if select.select([0], [], [], 0.05)[0] and not os.read(0, 4096):
        why = "the caller ended"
    elif time.monotonic() > ends:
        why = "the time limit was reached"
    while status is None:
        try:
            pid, raw = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            break
        if pid == 0:
            break
        if pid == child:
            status = os.waitstatus_to_exitcode(raw)

# Nothing of the steps runs on while their output is given, and giving it has its own limit: this process is the only one
# that ends the copy. A handler, since a first process ignores a signal it has none for.
signal.signal(signal.SIGALRM, lambda *_: os._exit(124))
signal.alarm(30)
try:
    os.kill(-1, signal.SIGKILL)
except ProcessLookupError:
    pass


def give(name, to):
    """A plain file only, never one that a step put a pipe or a link in the place of."""
    try:
        file = os.open(f"{OUT}/{name}", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return
    if stat.S_ISREG(os.fstat(file).st_mode):
        with open(file, "rb") as data:
            to.buffer.write(data.read(LIMIT))


give("log", sys.stderr)
if why:
    sys.stderr.write(f"\nclosed rehearsal: {why}\n")
give("report.json", sys.stdout)
sys.stdout.flush()
sys.stderr.flush()
os._exit(124 if why else status if status >= 0 else 128 - status)
