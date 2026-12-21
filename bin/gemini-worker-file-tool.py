"""Perform one bounded file operation using only two launcher-supplied root descriptors."""

import ctypes
import errno
import fcntl
import hashlib
import json
import os
import platform
import secrets
import stat
import sys


REQUEST_LIMIT = 512 * 1024
FILE_LIMIT = 64 * 1024
WORKTREE_FD, SCRATCH_FD = 3, 4
OPENAT2 = {"x86_64": 437, "aarch64": 437}
RESOLVE_NO_XDEV, RESOLVE_NO_MAGICLINKS, RESOLVE_NO_SYMLINKS, RESOLVE_BENEATH = 1, 2, 4, 8
AT_FDCWD, AT_SYMLINK_FOLLOW = -100, 0x400
TEMPORARY_PREFIX = ".sassato-file-edit-"
LIBC = ctypes.CDLL(None, use_errno=True)
LIBC.syscall.restype = ctypes.c_long


class OpenHow(ctypes.Structure):
    _fields_ = [("flags", ctypes.c_uint64), ("mode", ctypes.c_uint64), ("resolve", ctypes.c_uint64)]


class StaleFile(Exception):
    pass


def open_beneath(root, name, flags, mode=0):
    number = OPENAT2.get(platform.machine())
    if sys.platform != "linux" or number is None:
        raise OSError(errno.ENOSYS, "descriptor-relative file tool unavailable")
    how = OpenHow(flags | os.O_CLOEXEC, mode,
                  RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV)
    fd = LIBC.syscall(number, root, os.fsencode(name), ctypes.byref(how), ctypes.sizeof(how))
    if fd < 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    return fd


def file_version(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def read_file(root, name, replacing=False):
    path_fd = open_beneath(root, name, os.O_PATH)
    try:
        info = os.fstat(path_fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > FILE_LIMIT:
            raise ValueError("unsupported file")
        # Reopen the checked inode. Never open devices or follow a replaced path.
        file_fd = os.open(f"/proc/self/fd/{path_fd}", os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK)
        with os.fdopen(file_fd, "rb") as stream:
            if replacing and (info.st_uid != os.geteuid() or not info.st_mode & stat.S_IWUSR or
                              info.st_mode & (stat.S_ISUID | stat.S_ISGID | stat.S_ISVTX) or os.listxattr(file_fd)):
                raise ValueError("unsupported file attributes")
            data = stream.read(FILE_LIMIT + 1)
            if len(data) > FILE_LIMIT:
                raise ValueError("file grew")
            if file_version(info) != file_version(os.fstat(file_fd)):
                raise StaleFile()
            return data, info
    finally:
        os.close(path_fd)


def publish(fd, parent, leaf):
    fd_path = os.fsencode(f"/proc/self/fd/{fd}")
    if LIBC.linkat(AT_FDCWD, fd_path, parent, os.fsencode(leaf), AT_SYMLINK_FOLLOW) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def write_file(root, name, data, expected=None):
    if not hasattr(os, "O_TMPFILE"):
        raise OSError(errno.ENOSYS, "unnamed temporary files unavailable")
    directory, leaf = os.path.split(name)
    parent = open_beneath(root, directory or ".", os.O_RDONLY | os.O_DIRECTORY)
    try:
        previous = None
        if expected is not None:
            old_data, previous = read_file(parent, leaf, replacing=True)
            old_data.decode("utf-8")
            if hashlib.sha256(old_data).hexdigest() != expected:
                raise StaleFile()
        temporary = open_beneath(parent, ".", os.O_TMPFILE | os.O_WRONLY, 0o600)
        with os.fdopen(temporary, "wb") as stream:
            stream.write(data)
            stream.flush()
            if previous is None:
                os.fsync(temporary)
                publish(temporary, parent, leaf)
                return
            if previous.st_gid != os.fstat(temporary).st_gid or os.listxattr(temporary):
                raise ValueError("file attributes would change")
            os.fchmod(temporary, stat.S_IMODE(previous.st_mode))
            os.fsync(temporary)
            staged = TEMPORARY_PREFIX + secrets.token_hex(16)
            publish(temporary, parent, staged)
            try:
                current = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
                if file_version(previous) != file_version(current):
                    raise StaleFile()
                os.replace(staged, leaf, src_dir_fd=parent, dst_dir_fd=parent)
            finally:
                try:
                    os.unlink(staged, dir_fd=parent)
                except FileNotFoundError:
                    pass
    finally:
        os.close(parent)


def handle(purpose, request):
    if purpose not in ("builder", "reviewer") or not isinstance(request, dict):
        raise ValueError("invalid request")
    operation = request.get("operation")
    keys = {"operation", "root", "path"}
    if operation in ("create", "replace"):
        keys.add("text")
    if operation == "replace":
        keys.add("expectedSha256")
    if operation not in ("read", "create", "replace") or set(request) != keys:
        raise ValueError("unsupported operation")
    area, name = request["root"], request["path"]
    if area not in ("worktree", "scratch") or (area == "worktree" and purpose == "reviewer" and operation != "read"):
        raise ValueError("worker access refused")
    if not isinstance(name, str) or len(name) > 4096 or any(ord(char) < 32 or ord(char) == 127 for char in name) or \
            "\\" in name or any(part.lower() in ("", ".", "..", ".git") or part.startswith(TEMPORARY_PREFIX)
                                for part in name.split("/")):
        raise ValueError("unsupported path")
    root = WORKTREE_FD if area == "worktree" else SCRATCH_FD
    if operation == "read":
        data, _ = read_file(root, name)
        return {"status": "ok", "text": data.decode("utf-8")}
    if not isinstance(request["text"], str) or len(data := request["text"].encode("utf-8")) > FILE_LIMIT:
        raise ValueError("invalid file content")
    expected = request.get("expectedSha256")
    if operation == "replace" and (not isinstance(expected, str) or len(expected) != 64 or
                                   any(char not in "0123456789abcdef" for char in expected)):
        raise ValueError("invalid expected digest")
    # Each child reopens its root so that inherited descriptors never share the lock's open file description.
    write_root = open_beneath(root, ".", os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(write_root, fcntl.LOCK_EX | fcntl.LOCK_NB)
        write_file(write_root, name, data, expected)
    finally:
        os.close(write_root)
    return {"status": "ok"}


def main():
    roots = [os.fstat(fd) for fd in (WORKTREE_FD, SCRATCH_FD)]
    paths = [os.readlink(f"/proc/self/fd/{fd}") for fd in (WORKTREE_FD, SCRATCH_FD)]
    if not all(stat.S_ISDIR(root.st_mode) for root in roots) or len({(root.st_dev, root.st_ino) for root in roots}) != 2 or \
            not all(os.path.isabs(path) and not path.endswith(" (deleted)") for path in paths) or \
            os.path.commonpath(paths) in paths:
        raise ValueError("invalid or overlapping root descriptors")
    incoming = sys.stdin.buffer.read(REQUEST_LIMIT + 1)
    if len(incoming) > REQUEST_LIMIT or len(sys.argv) != 2:
        raise ValueError("invalid transport request")
    return handle(sys.argv[1], json.loads(incoming))


if __name__ == "__main__":
    try:
        response = main()
    except StaleFile:
        response = {"status": "stale"}
    except BlockingIOError:
        response = {"status": "busy"}
    except OSError as error:
        response = {"status": "unavailable" if error.errno in (errno.ENOSYS, errno.EOPNOTSUPP) else "denied"}
    except (TypeError, ValueError, RecursionError):
        response = {"status": "denied"}
    print(json.dumps(response))
