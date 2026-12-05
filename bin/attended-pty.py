"""Own a separate provider PTY across controller crashes; never read its terminal.

The holder is outside the provider's new session/group. A separate, human-opened
attach client uses the private Unix socket. Tokens arrive only in the environment.
"""
import errno
import fcntl
import json
import os
import pty
import select
import socket
import struct
import sys
import termios
import time
import tty
from pathlib import Path


INPUT_LIMIT = 65536
TERMINAL_LOG_PART = 4 * 1024 * 1024


class TerminalLog:
    """The newest provider output, in terminal.log.1 then terminal.log: from 4 to 8 MiB once that much was written."""

    def __init__(self, directory):
        self.path = str(Path(directory) / "terminal.log")
        self.truncated = False
        self.failed = False
        self.fd = None
        self._keeping(self._open)

    def _keeping(self, step, *args):
        # A log that cannot be written (a full disk) stops; the holder, and the session on it, goes on.
        try:
            step(*args)
        except OSError:
            self.failed = True
            self.close()

    def _open(self):
        # Only ever a new file: nothing already there, a link or a pipe included, is written to.
        self.fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.fchmod(self.fd, 0o600)  # whatever the umask says
        self.size = 0

    def write(self, data):
        if not self.failed:
            self._keeping(self._write, data)

    def _write(self, data):
        rest = memoryview(data)
        while rest:
            if self.size >= TERMINAL_LOG_PART:
                self.close()
                self.truncated |= os.path.exists(self.path + ".1")
                os.replace(self.path, self.path + ".1")
                self._open()
            sent = os.write(self.fd, rest[:TERMINAL_LOG_PART - self.size])
            self.size += sent
            rest = rest[sent:]

    def close(self):
        fd, self.fd = self.fd, None
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                self.failed = True


def holder():
    directory, node, bootstrap = sys.argv[2:]
    path = str(Path(directory) / "terminal.sock")
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(path)
    os.chmod(path, 0o600)
    listener.listen(1)
    listener.setblocking(False)
    master, slave = pty.openpty()
    child = os.fork()
    if child == 0:
        listener.close()
        os.close(master)
        os.setsid()
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
        for fd in (0, 1, 2):
            os.dup2(slave, fd)
        if slave > 2:
            os.close(slave)
        os.environ["SASSATO_ATTENDED_HOLDER_PID"] = str(os.getppid())
        os.execve(node, [node, bootstrap], dict(os.environ))
    os.close(slave)
    os.set_blocking(master, False)
    for key in ("SASSATO_WORKER_TOKEN", "SASSATO_ATTENDED_LAUNCH_TOKEN", "SASSATO_SUCCESSOR_LAUNCH_TOKEN"):
        os.environ.pop(key, None)
    client = None
    tail = bytearray()
    pending = bytearray()
    log = TerminalLog(directory)

    def keep(data):
        nonlocal client
        log.write(data)
        tail.extend(data)
        if len(tail) > 65536:
            del tail[:-65536]
        if client:
            try:
                client.sendall(data)
            except OSError:
                client.close()
                client = None

    while True:
        reaped, status = os.waitpid(child, os.WNOHANG)
        if reaped:
            break
        readers = [master, listener]
        # Leave excess input in the socket so a pasted burst backs up at the sender.
        if client and len(pending) < INPUT_LIMIT:
            readers.append(client)
        readable, writable, _ = select.select(readers, [master] if pending else [], [], 0.2)
        if master in writable:
            try:
                sent = os.write(master, pending)
                del pending[:sent]
            except BlockingIOError:
                pass
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
        if listener in readable:
            connection, _ = listener.accept()
            if client:
                connection.close()
            else:
                client = connection
                client.settimeout(0.2)
                try:
                    client.sendall(tail)
                except OSError:
                    client.close()
                    client = None
        if master in readable:
            try:
                data = os.read(master, 65536)
            except BlockingIOError:
                continue
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            keep(data)
        if client and client in readable:
            try:
                data = client.recv(INPUT_LIMIT - len(pending))
                if data:
                    pending.extend(data)
                else:
                    client.close()
                    client = None
            except OSError:
                client.close()
                client = None
    if reaped:
        # The provider's last words may still be in the terminal; a process it left behind gets two seconds.
        until = time.monotonic() + 2
        while time.monotonic() < until:
            if not select.select([master], [], [], 0.05)[0]:
                continue
            try:
                data = os.read(master, 65536)
            except BlockingIOError:
                continue
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            keep(data)
    else:
        _, status = os.waitpid(child, 0)
    (Path(directory) / "holder-result.json").write_text(json.dumps({
        "child": child,
        "wait_status": status,
        "reaped": True,
        "terminal_log_truncated": log.truncated,
        "terminal_log_failed": log.failed,
    }))
    log.close()
    if client:
        client.close()
    listener.close()
    os.close(master)
    # Preserve socket pathname/logs as evidence; never kill a provider on holder exit.


def attach():
    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    connection.connect(sys.argv[2])
    original = termios.tcgetattr(0)
    try:
        tty.setraw(0)
        while True:
            readable, _, _ = select.select([connection, 0], [], [])
            if connection in readable:
                data = connection.recv(65536)
                if not data:
                    break
                os.write(1, data)
            if 0 in readable:
                data = os.read(0, 65536)
                # Ctrl-] detaches the client, leaving provider and holder running.
                if not data or b"\x1d" in data:
                    break
                connection.sendall(data)
    finally:
        termios.tcsetattr(0, termios.TCSADRAIN, original)
        connection.close()


if __name__ == "__main__":
    if sys.argv[1] == "holder":
        holder()
    elif sys.argv[1] == "flush":
        termios.tcflush(0, termios.TCIFLUSH)
    elif sys.argv[1] == "attach":
        attach()
    else:
        raise RuntimeError("Unknown PTY operation")
