"""End only controllers and PTY holders recorded by one disposable test fixture."""
import os
import select
import signal
import sqlite3
import sys
from pathlib import Path


def identity(pid):
    try:
        fields = Path(f'/proc/{pid}/stat').read_text().rsplit(') ', 1)[1].split()
        return fields[19]
    except (FileNotFoundError, ProcessLookupError):
        return None


def recorded(path):
    pid, start = path.read_text().split()
    try:
        fd = os.pidfd_open(int(pid))
    except ProcessLookupError:
        return None
    if identity(pid) == start:
        return int(pid), fd
    os.close(fd)
    return None


def stop(fd, sig):
    try:
        signal.pidfd_send_signal(fd, sig)
    except ProcessLookupError:
        pass


def wait(fd, seconds):
    return bool(select.select([fd], [], [], seconds)[0])


def child_pids(pid):
    try:
        return Path(f'/proc/{pid}/task/{pid}/children').read_text().split()
    except (FileNotFoundError, ProcessLookupError):
        return []


def finish(fd, grace):
    if not wait(fd, grace):
        stop(fd, signal.SIGKILL)
        if not wait(fd, 5):
            raise RuntimeError('Fixture process did not exit after SIGKILL')


def clean(db):
    root = Path(db).parent
    for path in root.glob('fixture-controller-*.pid'):
        if process := recorded(path):
            _, fd = process
            try:
                finish(fd, 0)
            finally:
                os.close(fd)

    try:
        stop_workers(db)
    finally:
        stop_holders(root)


def stop_workers(db):
    # Stop registered worker groups first so holders can reap normally.
    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    with sqlite3.connect(db, timeout=5) as connection:
        workers = connection.execute('SELECT pid,process_start FROM managed_workers').fetchall()
    for pid, start in workers:
        if pid and (observed := identity(pid)) and start == f'{boot}:{observed}':
            try:
                os.killpg(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass


def stop_holders(root):
    for path in root.glob('.sat-*/fixture-holder.pid'):
        if process := recorded(path):
            pid, fd = process
            try:
                # A bootstrap may have forked before it could record its identity in SQLite.
                for child in child_pids(pid):
                    try:
                        child_fd = os.pidfd_open(int(child))
                    except ProcessLookupError:
                        continue
                    try:
                        if child in child_pids(pid):
                            stop(child_fd, signal.SIGTERM)
                    finally:
                        os.close(child_fd)
                finish(fd, 3)
            finally:
                os.close(fd)


if __name__ == '__main__':
    clean(sys.argv[1])
