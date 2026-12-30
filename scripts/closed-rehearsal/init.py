"""The closed copy's first process. It reaps what is orphaned, and when it ends the kernel ends everything else in the copy
and the copy's memory-only files are gone. It ends when the steps have ended, when their time is up, and when its standard
input closes: that is held open by run.mjs, so a killed caller takes the copy with it."""
import json
import os
import select
import signal
import sys
import time

assert os.getpid() == 1
OUT = "/rehearsal/out"
with open("/opt/plan.json", encoding="utf-8") as plan:
    ends = time.monotonic() + json.load(plan)["seconds"]

child = os.fork()
if child == 0:
    os.setsid()
    null, log = os.open("/dev/null", os.O_RDONLY), os.open(f"{OUT}/log", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    os.dup2(null, 0)
    os.dup2(log, 1)
    os.dup2(log, 2)
    # Nothing of the caller stays open in a step: not the lifeline, not the pipes the result goes out by.
    os.closerange(3, 4096)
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


def give(name, to):
    try:
        with open(f"{OUT}/{name}", "rb") as file:
            to.buffer.write(file.read(32 * 1024 * 1024))
    except FileNotFoundError:
        pass


signal.signal(signal.SIGPIPE, signal.SIG_DFL)
give("log", sys.stderr)
if why:
    sys.stderr.write(f"\nclosed rehearsal: {why}\n")
give("report.json", sys.stdout)
sys.stdout.flush()
sys.stderr.flush()
os._exit(124 if why else status if status >= 0 else 128 - status)
