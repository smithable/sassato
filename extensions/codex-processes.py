"""Which processes belong to a Codex generation: proof only, for bin/attended-process.py, which alone signals."""
import os
from pathlib import Path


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


def ends_with_leader(row, leader, args_of, exe_of):
    """The one helper that ends by itself when the leader does."""
    if row["parent"] != leader or row["pid"] == leader:
        return False
    if exe_of(row["pid"]) != WSL_INIT_EXE:
        return False
    argv = args_of(row["pid"])
    return (len(argv) == 7 and argv[0] == "/init" and argv[1] == argv[2] == WINDOWS_POWERSHELL
            and argv[3:6] == ["-NoProfile", "-NonInteractive", "-Command"]
            and argv[6].strip() == CLIPBOARD_SCRIPT)


# A supervised Codex generation's own long-lived helpers (T3159), known only by proof, never by a name alone:
# the app server its bootstrap started and recorded (pid and boot:start, as sassato passes them), a direct
# child of the leader in its group; and the one code-mode host that app server starts, a direct child of it whose
# executable is codex-code-mode-host in the app server's own executable directory, with exactly these arguments.
# Anything else under either of them is not theirs and is left in the lists, where it blocks as before.
CODE_MODE_HOST = "codex-code-mode-host"
CODE_MODE_HOST_ARGS = ["--listen", "grpc+stdio://"]


def is_app_server(row, leader, recorded):
    boot, start = recorded["start"].split(":")
    return (row is not None and row["pid"] == recorded["pid"] and row["start"] == start and row["parent"] == leader
            and row["group"] == leader and Path("/proc/sys/kernel/random/boot_id").read_text().strip() == boot)


def host_path(server_pid, exe_of):
    exe = exe_of(server_pid)
    return os.path.join(os.path.dirname(exe), CODE_MODE_HOST) if exe else None


def is_host(row, server_pid, path, args_of, exe_of):
    return (path is not None and row["parent"] == server_pid and exe_of(row["pid"]) == path
            and args_of(row["pid"])[1:] == CODE_MODE_HOST_ARGS)


def is_watcher(row, leader, recorded, args_of, exe_of):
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


def own_processes(leader, everyone, recorded, args_of, exe_of):
    """By name, in the order they are ended after the leader; the recorded server first, None when it is not proven.
    Its one host and the leader’s one watcher follow. Duplicates stay foreign."""
    server = everyone.get(recorded["pid"])
    if not is_app_server(server, leader, recorded):
        return {"app server": None}
    path = host_path(server["pid"], exe_of)
    hosts = [row for row in everyone.values() if is_host(row, server["pid"], path, args_of, exe_of)]
    watchers = [row for row in everyone.values() if is_watcher(row, leader, recorded, args_of, exe_of)]
    return {"app server": server, "code-mode host": hosts[0] if len(hosts) == 1 else None,
            "watcher": watchers[0] if len(watchers) == 1 else None}
