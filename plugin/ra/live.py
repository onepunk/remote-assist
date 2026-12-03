"""The live state file: what the plugin's band in Claude Code reads to show
that this Claude session is helping (REMOTE) or being helped (SHARING).

One small JSON file, <state>/support/live/<Claude Code's process id>.json,
rewritten whenever something changes and removed when the server exits.
It holds this program's own words, the other side's cleaned name, and for
a shared session the helper's latest action and the first lines of its
output, which the band shows to the person only.
"""
import json
import os
import tempfile
import threading
import time

from . import paths
from .text import name as clean_name

MAX_OUTPUT = 4096


class LiveFile:
    def __init__(self):
        self._lock = threading.Lock()
        self._roles = {}  # role -> (order, record)
        self._order = 0
        self._path = None
        self._closed = False
        pid = os.getppid()  # Claude Code started this server
        if pid > 1:
            folder = paths.private_dir(os.path.join(paths.state_dir(), "support", "live"))
            self._path = os.path.join(folder, "%d.json" % pid)
            self._prune(folder, pid)

    @staticmethod
    def _prune(folder, mine):
        """Remove files of Claude Code processes that are gone, and an earlier server's for this one."""
        for entry in os.listdir(folder):
            stem = entry[:-5] if entry.endswith(".json") else ""
            if not stem.isdigit():
                continue
            try:
                if int(stem) != mine:
                    os.kill(int(stem), 0)
                    continue
            except ProcessLookupError:
                pass
            except OSError:
                continue
            try:
                os.unlink(os.path.join(folder, entry))
            except OSError:
                pass

    def set(self, role, state, peer="", reason="", approve_all=False, output=""):
        """Record a role's state ("helper" or "host") and rewrite the file."""
        with self._lock:
            if self._closed or self._path is None:
                return
            old = self._roles.get(role)
            since = old[1]["since"] if old and old[1]["state"] == state else time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            record = {"role": role, "state": state, "peer": clean_name(peer), "since": since, "reason": str(reason)[:200]}
            if role == "host" and state == "connected":
                record["approve_all"], record["output"] = bool(approve_all), str(output)[:MAX_OUTPUT]
            self._order += 1
            self._roles[role] = (self._order, record)
            # Show the role still in progress, else the one that changed last.
            _, shown = max(self._roles.values(), key=lambda r: (r[1]["state"] != "ended", r[0]))
            handle, partial = tempfile.mkstemp(dir=os.path.dirname(self._path), prefix=".live-")
            with os.fdopen(handle, "w") as f:
                json.dump(shown, f)
            os.replace(partial, self._path)

    def close(self):
        with self._lock:
            self._closed = True
            if self._path is not None:
                try:
                    os.unlink(self._path)
                except OSError:
                    pass
