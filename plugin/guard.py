#!/usr/bin/env python3
"""The safety hook. Claude Code runs it around tool calls.

Why it exists: when you help someone, text from their machine reaches
Claude. That text could try to steer Claude into changing YOUR machine, or
into reading your secrets and sending them over. So once a Claude session
has used the remote tools it is "locked": it may use only this plugin's
own tools (plus three harmless ones) until you unlock it yourself.

    guard.py pre       before every tool call: allow, or deny with a reason
    guard.py failed    after our connect fails: undo the lock it caused, but
                       only if it failed in this program's own words
    guard.py unlocked  after our unlock succeeds: lift the lock

The record is one small file per Claude session in
<state>/support/tainted/<session id>, one line per event:

    tainted <time> [<tool> [<tool call id>]]
    unlocked <time> <grant>

A session is locked when its file's last line isn't "unlocked". A session
with any file at all has been used: it can't connect or share again.
Anything unexpected in a file keeps that session locked.

Standard library only: it runs before every tool call, in every Claude
session, so it must start fast and depend on nothing. A session that never
used the remote tools is never held up by it: if the hook can't run at all
Claude Code lets the call through, and if it fails inside it refuses only
when some session is locked.
"""
import fcntl
import io
import json
import os
import re
import stat
import sys
import time

NAME = "remote-assist"
PREFIX = "mcp__plugin_%s_%s__" % (NAME, NAME)  # how Claude Code names this plugin's tools
SERVER = "plugin:%s:%s" % (NAME, NAME)  # and its tool server
HOST_TOOLS = ("share", "host_session", "stop")  # return only fixed text: never lock
HELPER_TOOLS = ("connect", "run", "read_file", "write_file", "system_info", "status", "disconnect")
UNLOCK = "unlock"
# Allowed while locked: Claude's own to-do list, loading tool definitions, asking you a question.
HARMLESS = ("TodoWrite", "ToolSearch", "AskUserQuestion")

MAX_INPUT = 64 << 20
MAX_RECORD = 64 << 10
GRANT_TTL = 120  # seconds an unlock grant stays valid
HOOK_WINDOW = 15 * 60  # seconds a connect may wait (for its permission prompt) after the hook recorded it
UNLOCKED_TEXT = "Unlocked: this Claude session has its local tools back. Grant "

_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_GRANT = re.compile(r"^[0-9a-f]{32}$")

# The connect errors made only of this program's own words (ra/helper.py
# LOCAL_FAILURES, checked equal by the tests). A connect that failed with
# one of these showed Claude nothing from the other machine.
LOCAL_CONNECT_FAILURES = (
    "no session with that code: check it, or ask for a new one",
    "that code was already used: ask for a new one",
    "the other machine isn't connected yet: try again in a moment",
    "the relay is limiting connections: try again in a minute",
    "could not reach the relay",
    "wrong code: it is now used up, so ask for a new one",
    "not connected: they declined",
    "not connected: they didn't answer in time",
    "connect cancelled",
    "a code looks like 7-crossover-clockwork-pineapple",
    "the protection hook is not active: restart Claude Code (hooks must be enabled)",
)
_TOO_OLD = re.compile(r"^this needs Claude Code [0-9.]+ or later \(this is [0-9.]+\): run `claude update`, then try again$")

REASONS = {
    "locked": "this Claude session has used the %(n)s tools on a remote machine, so only the %(n)s tools are allowed; "
    "local tools, including reading local files, are blocked (remote content must not steer or read this machine). "
    "Start a new Claude session for local work, or, once disconnected, run /%(n)s unlock.",
    "connected before": "this Claude session was already connected to a remote machine. One Claude session serves "
    "one remote session: start a new Claude session for another connection.",
    "state": "could not check remote-session state, so only the %(n)s tools are allowed as a precaution. An "
    "unreadable file in the tainted folder of the %(n)s state directory may be the cause.",
    "unreadable": "could not read this tool call while a Claude session is restricted, so it is blocked as a precaution.",
    "no record": "could not record this Claude session as using a remote machine, so this %(n)s tool call is refused.",
    "host used": "this Claude session has been used to help on a remote machine, so it can't share this machine. "
    "Start a new Claude session to get help.",
    "not ours": "this call does not come from the %(n)s plugin's own server, so it is refused.",
    "not locked": "this Claude session isn't locked, so there is nothing to unlock.",
}


def state_dir():
    base = os.environ.get("XDG_STATE_HOME") or os.path.join(os.path.expanduser("~"), ".local", "state")
    return os.path.join(base, NAME)


def _folder(name):
    path = os.path.join(state_dir(), "support", name)
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


class _Locked:
    """Hold the tainted folder so two hooks never change a record at once."""

    def __enter__(self):
        self.fd = os.open(_folder("tainted"), os.O_RDONLY)
        fcntl.flock(self.fd, fcntl.LOCK_EX)
        return self

    def __exit__(self, *_):
        os.close(self.fd)


def _now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _line_ok(line, first):
    """Whether a record line has exactly an expected form."""
    f = line.split(" ")
    if len(f) < 2 or not re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$", f[1]):
        return False
    if f[0] == "tainted":
        return len(f) == 2 or (len(f) == 3 and f[2] in HELPER_TOOLS) or (len(f) == 4 and f[2] == "connect" and bool(_ID.match(f[3])))
    return f[0] == "unlocked" and not first and len(f) == 3 and bool(_GRANT.match(f[2]))


def read_record(session):
    """A session's record: None (no file), or a list of its lines. Raises
    ValueError for a file that isn't in the expected form (it stays locked)."""
    path = os.path.join(_folder("tainted"), session)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    except OSError:
        raise ValueError("odd record") from None
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            raise ValueError("odd record")
        data = f.read(MAX_RECORD + 1)
    if len(data) > MAX_RECORD or not data.endswith(b"\n"):
        raise ValueError("odd record")
    lines = data.decode("utf-8", "replace")[:-1].split("\n")
    if not all(_line_ok(line, i == 0) for i, line in enumerate(lines)):
        raise ValueError("odd record")
    return lines


def is_locked(lines):
    return not lines[-1].startswith("unlocked ")


def _append(session, line):
    path = os.path.join(_folder("tainted"), session)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(line + "\n")


def sessions():
    """(locked ids, used ids). Raises OSError if the folder can't be read."""
    locked, used = set(), set()
    for entry in os.listdir(_folder("tainted")):
        if not _ID.match(entry):
            continue
        used.add(entry)
        try:
            lines = read_record(entry)
            if lines is None or is_locked(lines):
                locked.add(entry)
        except ValueError:
            locked.add(entry)  # can't tell: locked
    return locked, used


def own_tool(tool_name):
    """Which of this plugin's tools a name is, by name alone; None otherwise."""
    if isinstance(tool_name, str) and tool_name.startswith(PREFIX):
        bare = tool_name[len(PREFIX):]
        if bare in HOST_TOOLS or bare in HELPER_TOOLS or bare == UNLOCK:
            return bare
    return None


def from_our_server(call):
    """Whether Claude Code says the call comes from this plugin's own server.
    A server someone else configured can copy our tool names, not this."""
    server = call.get("mcp_server")
    return isinstance(server, dict) and server.get("source") == "plugin" and server.get("name") == SERVER


def _no_duplicates(pairs):
    seen = {}
    for key, value in pairs:
        if key in seen:
            raise ValueError("duplicate " + key)
        seen[key] = value
    return seen


def read_call(stream):
    """The hook's input: a JSON object with a valid session_id. Raises ValueError."""
    data = stream.read(MAX_INPUT + 1)
    if len(data) > MAX_INPUT:
        raise ValueError("too large")
    call = json.loads(data, object_pairs_hook=_no_duplicates)
    if not isinstance(call, dict):
        raise ValueError("not an object")
    return call


def deny(why):
    return json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": NAME + ": " + REASONS[why] % {"n": NAME},
    }})


def pre(stream):
    """Before a tool call. Returns the deny message, or "" to allow."""
    raw = stream.read(MAX_INPUT + 1)
    try:
        locked, used = sessions()
        state_ok = True
    except OSError:
        locked, used, state_ok = set(), set(), False
    try:
        call = read_call(io.BytesIO(raw))
    except (ValueError, UnicodeError, RecursionError, MemoryError):
        call = {}
    tool, session = call.get("tool_name"), call.get("session_id")
    if not isinstance(tool, str) or not tool or not isinstance(session, str) or not _ID.match(session):
        # A call we can't read, or can't tie to a session. One of our own
        # tools is never allowed blind (by its name, or failing that by our
        # prefix anywhere in what was sent); anything else is refused
        # whenever some session is restricted.
        if own_tool(tool) or (not call and PREFIX.encode() in raw):
            return deny("no record")
        return deny("unreadable") if (locked or used or not state_ok) else ""

    ours = own_tool(tool)
    was_locked, was_used = session in locked, session in used

    if ours == UNLOCK:  # never locks; only a locked session of our own server may call it
        if not state_ok:
            return deny("state")
        if not was_locked:
            return deny("not locked")
        return "" if from_our_server(call) else deny("not ours")

    if ours in HOST_TOOLS:  # never lock; not for a session that has helped
        if was_used:
            return deny("host used")
        if not state_ok:
            return deny("state")
        return "" if from_our_server(call) else deny("not ours")

    if ours in HELPER_TOOLS:
        # Recorded by name alone, before anything else: our tools must never
        # run in a session that isn't locked. A connect is recorded with its
        # call id, so that "failed" can undo exactly that lock.
        if ours == "connect" and was_used:
            return deny("connected before")
        try:
            use_id = call.get("tool_use_id")
            cause = "connect " + use_id if ours == "connect" and isinstance(use_id, str) and _ID.match(use_id) else ours
            with _Locked():
                lines = None
                try:
                    lines = read_record(session)
                except ValueError:
                    pass  # odd: locked for good, nothing to add
                else:
                    lone_connect = lines is not None and len(lines) == 1 and lines[0].count(" ") == 3
                    if lines is None or lone_connect or not is_locked(lines):
                        _append(session, "tainted %s %s" % (_now(), cause))
        except OSError:
            return deny("no record")
        if not state_ok:
            return deny("state")
        return "" if from_our_server(call) else deny("not ours")

    if tool in HARMLESS:
        return ""
    if not state_ok:
        return deny("state")
    return deny("locked") if was_locked else ""


def failed(stream):
    """After our connect failed: remove the lock it caused, if the failure was
    in this program's own words and the record holds nothing but that connect."""
    try:
        call = read_call(stream)
    except (ValueError, UnicodeError):
        return False
    session, use_id, error = call.get("session_id"), call.get("tool_use_id"), call.get("error")
    if call.get("hook_event_name") != "PostToolUseFailure" or own_tool(call.get("tool_name")) != "connect":
        return False
    if not from_our_server(call) or call.get("is_interrupt") is not False:
        return False
    if not (isinstance(session, str) and _ID.match(session) and isinstance(use_id, str) and _ID.match(use_id)):
        return False
    if not isinstance(error, str) or not (error in LOCAL_CONNECT_FAILURES or _TOO_OLD.match(error)):
        return False
    try:
        with _Locked():
            lines = read_record(session)
            if lines is None or len(lines) != 1 or lines[0].split(" ")[2:] != ["connect", use_id]:
                return False
            os.unlink(os.path.join(_folder("tainted"), session))
            return True
    except (OSError, ValueError):
        return False


def write_grant():
    """Called by the unlock tool once the person typed unlock: a one-time
    grant that "unlocked" turns into an unlock of the calling session."""
    folder = _folder("grants")
    for entry in os.listdir(folder):
        path = os.path.join(folder, entry)
        if _GRANT.match(entry) and time.time() - os.lstat(path).st_mtime >= GRANT_TTL:
            os.unlink(path)
    grant = os.urandom(16).hex()
    os.close(os.open(os.path.join(folder, grant), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    return grant


def unlocked(stream):
    """After our unlock returned: if it carries a fresh grant, lift the lock."""
    try:
        call = read_call(stream)
    except (ValueError, UnicodeError):
        return False
    session, response = call.get("session_id"), call.get("tool_response")
    if call.get("hook_event_name") != "PostToolUse" or own_tool(call.get("tool_name")) != UNLOCK or not from_our_server(call):
        return False
    if not (isinstance(session, str) and _ID.match(session)):
        return False
    if not (isinstance(response, list) and len(response) == 1 and isinstance(response[0], dict) and response[0].get("type") == "text"):
        return False
    text = response[0].get("text")
    if not isinstance(text, str) or not text.startswith(UNLOCKED_TEXT) or not text.endswith("."):
        return False
    grant = text[len(UNLOCKED_TEXT):-1]
    if not _GRANT.match(grant):
        return False
    path = os.path.join(_folder("grants"), grant)
    try:
        fresh = time.time() - os.lstat(path).st_mtime < GRANT_TTL
        os.unlink(path)  # taking it is the claim: only one hook can
        if not fresh:
            return False
        with _Locked():
            lines = read_record(session)
            if lines is None or not is_locked(lines):
                return False
            _append(session, "unlocked %s %s" % (_now(), grant))
            return True
    except (OSError, ValueError):
        return False


def hook_recorded(tool_use_id):
    """For connect: did the hook record exactly this call? It writes
    "tainted <time> connect <call id>" just before Claude Code calls connect.
    No such record means the hook isn't running, and nothing would keep
    remote text from steering this machine."""
    if not isinstance(tool_use_id, str) or not _ID.match(tool_use_id):
        return False
    try:
        folder = _folder("tainted")
        for entry in os.listdir(folder):
            if _ID.match(entry) and time.time() - os.lstat(os.path.join(folder, entry)).st_mtime <= HOOK_WINDOW:
                try:
                    lines = read_record(entry)
                except ValueError:
                    continue
                if lines and lines[-1].split(" ")[2:] == ["connect", tool_use_id]:
                    return True
    except OSError:
        pass
    return False


def main(argv):
    mode = argv[1] if len(argv) > 1 else ""
    stream = sys.stdin.buffer
    if mode == "pre":
        raw = stream.read(MAX_INPUT + 1)
        try:
            out = pre(io.BytesIO(raw))
        except Exception:
            # A fault of ours. One of our own tools is never let through
            # unrecorded; anything else is refused only if some session is
            # restricted (or we can't tell), so sessions that never used the
            # remote tools aren't held up.
            try:
                restricted = bool(os.listdir(_folder("tainted")))
            except OSError:
                restricted = True
            out = deny("no record") if PREFIX.encode() in raw else deny("state") if restricted else ""
        if out:
            print(out)
    elif mode == "failed":
        failed(stream)
    elif mode == "unlocked":
        unlocked(stream)
    else:
        sys.exit("usage: guard.py pre | failed | unlocked")


if __name__ == "__main__":
    main(sys.argv)
