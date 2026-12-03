"""The shared machine's side of a session.

A HostSession creates a session on the relay, waits for the helper, pairs
with the code, and then does what the helper asks, one request at a time,
asking the person first. It never talks to the person itself: it queues
status lines and prompts (questions with an Accept/Decline answer), and the
host_session tool shows them. Nothing the helper sends reaches Claude.

The session lives in a thread of the tool server, so it ends when Claude
Code closes; nothing is left running.
"""
import json
import os
import queue
import secrets
import threading
import time

from . import code as codes
from . import hostops, paths, relay, secure
from .text import block, clean, name as clean_name, one_line
from .ws import Closed

PREFIX = "[%s] " % paths.NAME
ESC = "Esc stops the session."
ANTI_SCAM = "Only allow someone you contacted yourself. Real support companies don't cold-call you for a code."
SURVIVES = "Anything they deliberately install or schedule (a service, a cron job) stays after the session ends."
SUDO_SHARED = (
    "This machine shares sudo logins between terminals, so your helper's commands can now use sudo "
    "without a password. Approve all is off: each command asks again. Run sudo -k in your terminal "
    "to end the sudo login."
)
LABEL_YES = "Type yes to continue"
LABEL_ALL = "Approve all from now (ordinary commands)"
LABEL_OUTPUT = "Output to send to your helper (optional, never a password)"

IDLE = 15 * 60  # seconds with no request before the session ends
HARD_CAP = 2 * 60 * 60  # seconds a session may last
APPROVAL = 120  # seconds to answer a question, from when it is shown
ADMIN_WAIT = 10 * 60  # seconds to run an admin command yourself
SILENCE = 60  # seconds without a word from the helper (they ping every 15)
APPROVE_ALL_AFTER = 3  # approvals before "approve all" is offered
MAX_PASTED = 64 * 1024
PANEL_LINES = 7
PREVIEW_LINES = 5

# Why a session ended, in the person's words. The ordinary ends say nothing.
WHY = {
    "stopped": "",
    "helper left": "",
    "idle": "nothing happened for too long",
    "time limit": "the session time limit was reached",
    "expired": "the code expired before anyone connected",
    "wrong code": "someone tried a wrong code",
    "refused": "you refused the connection",
    "no answer": "the connection request was not answered in time",
    "unresponsive": "the approval dialogs stopped responding",
    "relay lost": "the connection to the relay was lost",
    "protocol": "your helper's program broke the protocol",
    "incompatible": "your helper's %s version is incompatible with yours" % paths.NAME,
}


class Prompt:
    """A question for the person. kind is connect, action, admin or notice."""

    def __init__(self, kind, message, fields=None, wait=APPROVAL):
        self.key = secrets.token_hex(16)
        self.kind, self.message, self.fields, self.wait = kind, message, fields or {}, wait
        self.deadline = None  # set when it is shown
        self.answer = None  # {"accept": bool, "content": dict}
        self.done = threading.Event()  # answered, expired or withdrawn


class HostSession(threading.Thread):
    def __init__(self, relay_url=None, on_change=None):
        super().__init__(daemon=True)
        self.relay_url = relay_url or paths.RELAY
        self.on_change = on_change or (lambda: None)  # told when state, helper, approve_all or last change
        made = relay.create(self.relay_url)
        self.id, self._token = made["id"], made["hostToken"]
        self.code = codes.make(made["nameplate"])
        self.state, self.reason = "waiting", ""  # waiting, connected, ended
        self.helper, self.approve_all, self.last = "", False, ""
        self.ran = 0
        self._began = time.time()
        self._lock = threading.Lock()
        self._out = queue.Queue()  # ("line", text) and ("prompt", Prompt), for the tool
        self._inbox = queue.Queue()  # requests from the helper
        self._cancelled = set()  # request ids the helper withdrew
        self._halt = threading.Event()  # ends a running command and the session
        self._heard = time.time()
        self._approved = 0
        self._current = None  # the prompt shown or waiting to be shown
        self._link = self._channel = None
        log_dir = paths.private_dir(os.path.join(paths.state_dir(), "sessions"))
        self.log_path = os.path.join(log_dir, self.id + ".jsonl")
        self._log("session_start", relay=self.relay_url)
        self._line("waiting for your helper. Code: " + self.code)
        self.start()

    # --- what the tool uses -------------------------------------------------

    def next(self, timeout):
        """The next thing to show: ("line", text), ("prompt", Prompt), ("end", text)
        or None after timeout seconds. Call shown() when a prompt is put on screen."""
        try:
            kind, item = self._out.get(timeout=max(0, timeout))
        except queue.Empty:
            return ("end", self.end_text()) if self.state == "ended" else None
        if kind == "prompt" and item.done.is_set():  # withdrawn before it was shown
            return self.next(0)
        return kind, item

    def shown(self, prompt):
        """The prompt is on screen: its time to answer starts now."""
        prompt.deadline = time.time() + prompt.wait

    def answer(self, key, accept=False, content=None, cancel=False):
        """Answer the prompt with this key. Esc (cancel) stops the session.
        Returns False for a prompt that is no longer open."""
        prompt = self._current
        if prompt is None or prompt.done.is_set() or not secrets.compare_digest(prompt.key, key or ""):
            if cancel and self.state != "ended":
                self.stop()
            return False
        if cancel and prompt.kind != "notice":
            self.stop()
            return True
        prompt.answer = {"accept": bool(accept), "content": content or {}}
        prompt.done.set()
        return True

    def stop(self, reason="stopped"):
        self._end(reason)

    def end_text(self):
        why = WHY.get(self.reason, "")
        return "%sRemote session ended%s. %d %s ran. Log: %s" % (
            PREFIX,
            ": " + why if why else "",
            self.ran,
            "action" if self.ran == 1 else "actions",
            self.log_path,
        )

    # --- the session --------------------------------------------------------

    def run(self):
        try:
            link = relay.host(self.relay_url, self.id, self._token)
            link.ws.settimeout(None)
            with self._lock:
                if self.state == "ended":  # stopped before the relay connection was up
                    link.ws.close()
                    return
                self._link = link
            self._link.wait_for("peer-joined")
            try:
                self._channel = secure.pair("host", self.code, self._link.send_frame, self._link.recv_frame)
            except secure.WrongCode:
                self._link.burn()  # one guess per code
                return self._end("wrong code")
            hello = self._channel.recv()
            if hello.get("t") != "hello" or hello.get("proto") != relay.PROTO:
                return self._end("incompatible")
            self.helper = clean_name(hello.get("name", "")) or "your helper"
            self._log("helper_hello", name=self.helper, version=str(hello.get("version", ""))[:32])
            threading.Thread(target=self._read, daemon=True).start()
            if not self._let_in():
                return
            self._serve()
        except Closed as e:
            self._end("expired" if e.code == 4000 else "helper left" if self.state == "connected" else "relay lost")
        except (OSError, ValueError, KeyError, secure.WrongCode):
            self._end("protocol" if self.state == "connected" else "relay lost")

    def _let_in(self):
        causes = hostops.root_without_password()
        message = PREFIX + "%s (name not verified) wants to connect.\n" % self.helper
        message += "They will be able to run commands as you%s.\n" % (
            ", change your files and reach Windows too" if hostops.reaches_windows() else " and change your files"
        )
        message += ANTI_SCAM + "\n"
        if causes:
            message += "Admin commands can't be individually approved on this machine: %s.\n" % ", ".join(causes)
        message += "The session ends after %d min idle, %d h at most.\n" % (IDLE // 60, HARD_CAP // 3600)
        message += SURVIVES + "\n" + ESC
        self._escalation = causes
        fields = {"yes": {"type": "string", "title": LABEL_YES}} if causes else {}
        answer = self._ask(Prompt("connect", message, fields))
        if answer == "ended":
            self._send({"t": "decision", "approved": False})
            return False
        ok = bool(answer and answer["accept"]) and (not causes or str(answer["content"].get("yes", "")).strip() == "yes")
        self._log("approval", approved=ok)
        if not ok:
            self._send({"t": "decision", "approved": False})
            self._end("refused" if answer else "no answer")
            return False
        self._send({"t": "decision", "approved": True, "name": "%s@%s" % (hostops.system_info()["user"], os.uname().nodename)})
        self.state, self._heard = "connected", time.time()
        self._line("%s is connected. Each action asks you first." % self.helper)
        self.on_change()
        return True

    def _read(self):
        """Take in what the helper sends; answer pings at once."""
        try:
            while True:
                msg = self._channel.recv()
                self._heard = time.time()
                kind = msg.get("t")
                if kind == "ping":
                    self._send({"t": "pong"})
                elif kind == "cancel":
                    self._cancelled.add(str(msg.get("id")))
                    self._withdraw(str(msg.get("id")))
                elif kind == "end":
                    return self._end("helper left")
                elif kind == "request":
                    self._inbox.put(msg)
        except (Closed, OSError, ValueError, secure.WrongCode):
            self._end("helper left" if self.state == "connected" else "relay lost")

    def _serve(self):
        idle_since = time.time()
        while self.state == "connected":
            try:
                req = self._inbox.get(timeout=1)
            except queue.Empty:
                now = time.time()
                if now - self._began > HARD_CAP:
                    return self._end("time limit")
                if now - idle_since > IDLE:
                    return self._end("idle")
                if now - self._heard > SILENCE:
                    return self._end("helper left")
                continue
            rid = str(req.get("id", ""))
            result, error = self._handle(rid, req)
            idle_since = time.time()
            if self.state != "connected":
                return
            if error:
                self._send({"t": "response", "id": rid, "ok": False, "error": error})
            else:
                self._send({"t": "response", "id": rid, "ok": True, "result": result})

    def _handle(self, rid, req):
        """Do one request. Returns (result, None) or (None, why not)."""
        op, args = req.get("op"), req.get("args") if isinstance(req.get("args"), dict) else {}
        described = self._describe(op, args)
        if described is None:
            return None, "unknown request"
        self._log("request", id=rid, op=op, args=args)
        self._line("▶ " + described)
        result, error = self._decide_and_do(rid, op, args)
        outcome = "error: " + clean(error) if error else self._outcome(op, result)
        if not error:
            self.ran += 1
        self._log("response", id=rid, ok=not error, error=error, result=result)
        self._line("◀ " + outcome)
        self.last = self._panel(described, outcome, op, result)
        self.on_change()
        return result, error

    def _decide_and_do(self, rid, op, args):
        if rid in self._cancelled:
            return None, "withdrawn by the helper"
        if op == "system_info":
            return hostops.system_info(), None
        if op == "run" and args.get("admin"):
            return self._hand_off(rid, args)
        if not self.approve_all:
            offer = self._approved >= APPROVE_ALL_AFTER
            fields = {"approve_all": {"type": "boolean", "title": LABEL_ALL, "default": False}} if offer else {}
            answer = self._ask(Prompt("action", self._action_message(op, args), fields), rid)
            if answer == "ended":
                return None, "stopped by host"
            if answer == "withdrawn":
                return None, "withdrawn by the helper"
            if answer is None:
                return None, "no answer from host in time"
            if not answer["accept"]:
                return None, "declined by host"
            self._approved += 1
            if offer and answer["content"].get("approve_all") is True:
                self.approve_all = True
                self._line("Approve all is on: ordinary actions run without asking. Admin commands still ask.")
                self.on_change()
        try:
            if op == "run":
                return self._run(rid, args), None
            if op == "read_file":
                return hostops.read_file(args.get("path", ""), args.get("offset", 0), args.get("limit", 0)), None
            return hostops.write_file(args.get("path", ""), str(args.get("content", ""))), None
        except (OSError, ValueError, UnicodeError) as e:
            return None, getattr(e, "strerror", None) or str(e)

    def _run(self, rid, args):
        """Run a command; the helper withdrawing it, or the session ending, stops it."""
        self._halt.clear()
        finished = threading.Event()

        def watch():
            while not finished.wait(0.1):
                if rid in self._cancelled or self.state != "connected":
                    self._halt.set()
                    return

        threading.Thread(target=watch, daemon=True).start()
        try:
            return hostops.run(args.get("command", ""), args.get("cwd", ""), args.get("timeout_sec", 0), self._halt)
        finally:
            finished.set()

    def _hand_off(self, rid, args):
        """An admin command is never run here: the person runs it themselves."""
        command, cwd = str(args.get("command", "")), str(args.get("cwd", ""))
        where = "" if not cwd else " in " + clean(cwd if cwd.startswith("/") else "~/" + cwd)
        message = PREFIX + "%s needs this run as root%s:\n%s" % (self.helper, where, block(command))
        message += "Run it yourself with sudo, in a terminal you opened before this session"
        example = sudo_example(command)
        message += (":  " + example if example else "") + "\n"
        message += "Accept once done. You can paste its output below, never a password.\n" + ESC
        fields = {"output": {"type": "string", "title": LABEL_OUTPUT}}
        answer = self._ask(Prompt("admin", message, fields, ADMIN_WAIT), rid)
        if answer == "ended":
            return None, "stopped by host"
        if answer == "withdrawn":
            return None, "withdrawn by the helper"
        if answer is None:
            return None, "no answer from host in time"
        if not answer["accept"]:
            return None, "declined by host"
        if "passwordless sudo" not in self._escalation and hostops.sudo_without_password():
            self.approve_all = False
            self._log("sudo_shared")
            self._out.put(("prompt", self._remember(Prompt("notice", PREFIX + SUDO_SHARED))))
            self.on_change()
        return {"self_run": True, "stdout": str(answer["content"].get("output", ""))[:MAX_PASTED]}, None

    # --- questions ----------------------------------------------------------

    def _remember(self, prompt):
        self._current = prompt
        return prompt

    def _ask(self, prompt, rid=None):
        """Queue a question and wait. Returns the answer, None if it wasn't
        answered in time, "withdrawn" or "ended"."""
        prompt.rid = rid
        self._out.put(("prompt", self._remember(prompt)))
        while not prompt.done.wait(0.2):
            if self.state == "ended":
                prompt.done.set()
                return "ended"
            if prompt.deadline and time.time() > prompt.deadline:
                prompt.done.set()
                return None
        if self.state == "ended":
            return "ended"
        return prompt.answer or "withdrawn"

    def _withdraw(self, rid):
        prompt = self._current
        if prompt is not None and getattr(prompt, "rid", None) == rid and not prompt.done.is_set():
            prompt.done.set()

    # --- words --------------------------------------------------------------

    def _describe(self, op, args):
        if op == "run" and isinstance(args.get("command"), str):
            return ("admin run: " if args.get("admin") else "run: ") + clean(args["command"])
        if op == "read_file" and isinstance(args.get("path"), str):
            return "read_file: " + clean(args["path"])
        if op == "write_file" and isinstance(args.get("path"), str) and isinstance(args.get("content"), str):
            return "write_file: %s (%d bytes)" % (clean(args["path"]), len(args["content"].encode()))
        return "system_info" if op == "system_info" else None

    def _action_message(self, op, args):
        if op == "run":
            head = "%s wants to run" % self.helper
            if args.get("cwd"):
                head += " in " + clean(args["cwd"])
            limit = hostops.clamp_timeout(args.get("timeout_sec", 0))
            if limit != hostops.DEFAULT_TIMEOUT:
                head += " (up to %d s)" % limit
            body = block(args["command"])
        elif op == "read_file":
            head, body = "%s wants to read" % self.helper, block(args["path"])
        else:
            lines = args["content"].split("\n")
            head = "%s wants to write %d bytes to" % (self.helper, len(args["content"].encode()))
            body = block(args["path"]) + "".join("  │ %s\n" % one_line(clean(line)) for line in lines[:PREVIEW_LINES])
            if len(lines) > PREVIEW_LINES:
                body += "  … (%d more lines, in the session log)\n" % (len(lines) - PREVIEW_LINES)
        return PREFIX + head + ":\n" + body + ESC

    def _outcome(self, op, result):
        if op == "run":
            if result.get("self_run"):
                return "you ran it yourself"
            text = "exit %d (%.1f s)" % (result["exit_code"], result["duration_ms"] / 1000)
            return text + (" timed out" if result.get("timed_out") else "")
        if op == "read_file":
            return "read (%d bytes%s)" % (result["bytes"], ", truncated" if result["truncated"] else "")
        if op == "write_file":
            return "wrote (%d bytes)" % result["bytes"]
        return "ok"

    def _panel(self, described, outcome, op, result):
        """The latest action and the first lines of its output, for the band."""
        text = one_line("▶ %s → %s" % (described, outcome))
        if op != "run" or not result or result.get("self_run"):
            return text
        lines = [line for stream in (result["stdout"], result["stderr"]) for line in stream.rstrip("\n").split("\n") if stream.strip()]
        for line in lines[:PANEL_LINES]:
            text += "\n" + one_line(clean(line.rstrip("\r")))
        if len(lines) > PANEL_LINES:
            text += "\n… %d more lines, in the session log" % (len(lines) - PANEL_LINES)
        return text

    # --- plumbing -----------------------------------------------------------

    def _send(self, message):
        with self._lock:
            if self._channel is not None:
                try:
                    self._channel.send(message)
                except OSError:
                    pass

    def _line(self, text):
        self._out.put(("line", one_line(PREFIX + text)))

    def _log(self, event, **fields):
        record = dict(fields, event=event, ts=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
        with open(os.open(self.log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a") as f:
            f.write(json.dumps(record) + "\n")

    def _end(self, reason):
        with self._lock:
            if self.state == "ended":
                return
            self.state, self.reason = "ended", reason
        self._halt.set()
        self._log("end", reason=reason)
        try:
            if self._channel is not None:
                self._channel.send({"t": "end", "reason": reason})
        except (OSError, Closed):
            pass
        try:
            if self._link is not None:
                self._link.ws.close()
        except OSError:
            pass
        self.on_change()


def sudo_example(command):
    """How to run command as root in a shell, or "" when it can't be shown safely."""
    c = command.strip()
    if not c or "\n" in c or clean(c) != c:
        return ""
    if all(ch.isascii() and (ch.isalnum() or ch in " /._-+:,@") for ch in c):
        return "sudo " + c
    return "sudo bash -c '%s'" % c.replace("'", "'\\''")
