"""What a helper can ask the shared machine to do: run a command, read or
write a file, describe the system. Nothing here asks for approval; the
session (host.py) does that before calling in.
"""
import base64
import grp
import os
import platform
import pwd
import shutil
import signal
import subprocess
import tempfile
import threading
import time

DEFAULT_TIMEOUT, MAX_TIMEOUT = 120, 600  # seconds a command may run
KEEP = 32 * 1024  # of each output stream, the first and last this many bytes go to the helper
READ_LIMIT = 256 * 1024  # bytes of a file per read
KILL_GRACE = 2  # seconds between asking a command to stop and killing it
WINDOWS_SHELL = "/mnt/c/Windows/System32/cmd.exe"  # where WSL finds Windows when PATH doesn't


def clamp_timeout(seconds):
    return DEFAULT_TIMEOUT if not seconds or seconds <= 0 else min(int(seconds), MAX_TIMEOUT)


class _Capture(threading.Thread):
    """Reads one output stream to its end, keeping the head and the tail."""

    def __init__(self, stream):
        super().__init__(daemon=True)
        self.stream, self.head, self.tail, self.total = stream, b"", b"", 0
        self.start()

    def run(self):
        for chunk in iter(lambda: self.stream.read(65536), b""):
            self.total += len(chunk)
            room = KEEP - len(self.head)
            if room > 0:
                self.head, chunk = self.head + chunk[:room], chunk[room:]
            if chunk:
                self.tail = (self.tail + chunk)[-KEEP:]

    def text(self):
        cut = self.total > len(self.head) + len(self.tail)
        gap = b"\n[... %d bytes left out ...]\n" % (self.total - 2 * KEEP) if cut else b""
        return (self.head + gap + self.tail).decode("utf-8", "replace"), cut


def _environment():
    env = dict(os.environ)
    env.pop("SUDO_ASKPASS", None)  # sudo must not be fed a password by a helper program
    return env


def _path(path):
    """A path as the person would mean it: ~ expands, and a relative one starts at home."""
    return os.path.join(os.path.expanduser("~"), os.path.expanduser(path or ""))


def run(command, cwd="", timeout=0, stop=None):
    """Run a bash command line as this user. stop is a threading.Event that ends it early.

    The command gets no input and its own process group, so stopping it
    stops everything it started (unless that detached itself on purpose).
    """
    timeout = clamp_timeout(timeout)
    started = time.time()
    try:
        proc = subprocess.Popen(
            ["bash", "-lc", command],
            cwd=_path(cwd),
            env=_environment(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
    except OSError as e:
        return {"exit_code": -1, "stdout": "", "stderr": "could not start: %s" % e.strerror, "duration_ms": 0}
    out, err = _Capture(proc.stdout), _Capture(proc.stderr)
    timed_out = stopped = False
    while proc.poll() is None:
        timed_out = time.time() - started > timeout
        stopped = not timed_out and stop is not None and stop.is_set()
        if timed_out or stopped:
            _stop_group(proc)
            break
        time.sleep(0.05)
    proc.wait()
    out.join(KILL_GRACE)
    err.join(KILL_GRACE)
    proc.stdout.close()
    proc.stderr.close()
    stdout, cut_out = out.text()
    stderr, cut_err = err.text()
    return {
        "exit_code": proc.returncode,
        "stdout": stdout,
        "stderr": stderr,
        "stdout_cut": cut_out,
        "stderr_cut": cut_err,
        "timed_out": timed_out,
        "stopped": stopped,
        "duration_ms": int((time.time() - started) * 1000),
    }


def _stop_group(proc):
    """Ask the command's whole process group to stop, then make it."""
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            return
        try:
            proc.wait(KILL_GRACE)
            return
        except subprocess.TimeoutExpired:
            pass


def read_file(path, offset=0, limit=0):
    offset = max(0, int(offset or 0))
    limit = READ_LIMIT if not limit or limit <= 0 else min(int(limit), READ_LIMIT)
    with open(_path(path), "rb") as f:
        size = os.fstat(f.fileno()).st_size
        f.seek(offset)
        data = f.read(limit)
    result = {"size": size, "bytes": len(data), "truncated": offset + len(data) < size}
    try:
        result["content"] = data.decode("utf-8")
    except UnicodeDecodeError:
        result["content"], result["binary"] = base64.b64encode(data).decode(), True
    return result


def write_file(path, content):
    """Replace a file with text, atomically, keeping its mode (0644 for a new one)."""
    target = _path(path)
    mode = os.stat(target).st_mode & 0o7777 if os.path.exists(target) else 0o644
    handle, partial = tempfile.mkstemp(dir=os.path.dirname(target), prefix=".remote-assist-")
    with os.fdopen(handle, "w", encoding="utf-8") as f:
        f.write(content)
    os.chmod(partial, mode)
    os.replace(partial, target)
    return {"bytes": len(content.encode("utf-8"))}


def _first_line(*argv):
    try:
        out = subprocess.run(argv, capture_output=True, text=True, timeout=5, stdin=subprocess.DEVNULL).stdout
        return out.strip().splitlines()[0] if out.strip() else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def _memory():
    """(total, available) bytes; (0, 0) where it can't tell."""
    try:
        if platform.system() == "Darwin":
            total = int(_first_line("/usr/sbin/sysctl", "-n", "hw.memsize") or 0)
            page = int(_first_line("/usr/sbin/sysctl", "-n", "hw.pagesize") or 0)
            stat = subprocess.run(["/usr/bin/vm_stat"], capture_output=True, text=True, timeout=5).stdout
            free = sum(
                int(line.split(":")[1].strip().rstrip("."))
                for line in stat.splitlines()
                if line.split(":")[0] in ("Pages free", "Pages inactive", "Pages speculative")
            )
            return total, free * page
        info = {}
        with open("/proc/meminfo") as f:
            for line in f:
                key, value = line.split(":", 1)
                info[key] = int(value.split()[0]) * 1024
        return info.get("MemTotal", 0), info.get("MemAvailable", 0)
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return 0, 0


def reaches_windows():
    """True on WSL when Windows programs can be started from here."""
    if "microsoft" not in platform.release().lower() and not os.environ.get("WSL_DISTRO_NAME"):
        return False
    return bool(shutil.which("cmd.exe")) or os.path.exists(WINDOWS_SHELL)


def os_name():
    if platform.system() == "Darwin":
        return "macOS " + platform.mac_ver()[0]
    try:
        with open("/etc/os-release") as f:
            for line in f:
                if line.startswith("PRETTY_NAME="):
                    return line.split("=", 1)[1].strip().strip("\"'")
    except OSError:
        pass
    return platform.system()


def system_info():
    total, available = _memory()
    return {
        "os": os_name(),
        "kernel": platform.release(),
        "arch": platform.machine(),
        "user": pwd.getpwuid(os.getuid()).pw_name,
        "wsl": os.environ.get("WSL_DISTRO_NAME", ""),
        "windows": reaches_windows(),
        "sudo": bool(shutil.which("sudo")),
        "disk_free": shutil.disk_usage(os.path.expanduser("~")).free,
        "mem_total": total,
        "mem_available": available,
    }


def sudo_without_password():
    """True if sudo would run a command for this user right now without asking."""
    if not shutil.which("sudo"):
        return False
    try:
        probe = subprocess.run(
            ["sudo", "-n", "true"], stdin=subprocess.DEVNULL, capture_output=True, timeout=5, start_new_session=True
        )
        return probe.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def root_without_password():
    """Ways this user can become root without a password, in plain words."""
    causes = ["passwordless sudo"] if sudo_without_password() else []
    try:
        groups = {grp.getgrgid(g).gr_name for g in os.getgroups()}
    except (KeyError, OSError):
        groups = set()
    return causes + ["member of the %s group" % g for g in ("docker", "lxd", "incus", "incus-admin") if g in groups]
