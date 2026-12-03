"""The helper's side of a session: connect with the code, then send
requests and wait for their answers.

Everything that comes back is the other machine's data. This module passes
it on untouched; the tools (tools.py) wrap it before Claude sees it.
"""
import queue
import threading
import time

from . import code as codes
from . import paths, relay, secure
from .text import name as clean_name
from .ws import Closed, Refused

PING_EVERY = 15  # seconds
SILENCE = 60  # seconds without a word from the host
APPROVE_WAIT = 100  # seconds to wait for the host to let us in (under Claude Code's 2-minute limit)

# Why a connect failed, in this program's own words only: none of these
# carries anything the other machine or the relay wrote.
NO_SESSION = "no session with that code: check it, or ask for a new one"
ALREADY_USED = "that code was already used: ask for a new one"
NOT_READY = "the other machine isn't connected yet: try again in a moment"
RATE_LIMITED = "the relay is limiting connections: try again in a minute"
RELAY_FAILED = "could not reach the relay"
WRONG_CODE = "wrong code: it is now used up, so ask for a new one"
REFUSED = "not connected: they declined"
NO_ANSWER = "not connected: they didn't answer in time"
CANCELLED = "connect cancelled"
BAD_CODE = "a code looks like 7-crossover-clockwork-pineapple"
HOOK_OFF = "the protection hook is not active: restart Claude Code (hooks must be enabled)"
LOCAL_FAILURES = (NO_SESSION, ALREADY_USED, NOT_READY, RATE_LIMITED, RELAY_FAILED, WRONG_CODE, REFUSED, NO_ANSWER, CANCELLED, BAD_CODE, HOOK_OFF)


class Failed(Exception):
    """A request or a connect that didn't work; str(e) is why."""


class HelperSession:
    def __init__(self, typed_code, my_name, relay_url=None, on_change=None):
        self.on_change = on_change or (lambda: None)
        self.state, self.reason, self.host = "connecting", "", ""
        self.since = time.time()
        self._lock = threading.Lock()
        self._waiting = {}  # request id -> queue for its response
        self._next_id = 0
        self._heard = time.time()
        self._decision = queue.Queue()
        try:
            nameplate, code = codes.parse(typed_code)
        except ValueError:
            raise Failed(BAD_CODE) from None
        try:
            self._link = relay.join(relay_url or paths.RELAY, nameplate)
            self._link.wait_for("joined")
            self._channel = secure.pair("helper", code, self._link.send_frame, self._link.recv_frame)
        except Refused as e:
            raise Failed({404: NO_SESSION, 409: ALREADY_USED, 410: ALREADY_USED, 425: NOT_READY, 429: RATE_LIMITED}.get(e.status, RELAY_FAILED)) from None
        except secure.WrongCode:
            raise Failed(WRONG_CODE) from None
        except (OSError, Closed):
            raise Failed(RELAY_FAILED) from None
        self._send({"t": "hello", "name": clean_name(my_name), "version": paths.VERSION, "proto": relay.PROTO})
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._ping, daemon=True).start()

    def wait_until_let_in(self, cancelled=None):
        """Block until the other person allows the connection. Raises Failed otherwise."""
        deadline = time.time() + APPROVE_WAIT
        while True:
            try:
                approved = self._decision.get(timeout=0.2)
                break
            except queue.Empty:
                if cancelled is not None and cancelled.is_set():
                    self.end("cancelled")
                    raise Failed(CANCELLED) from None
                if self.state == "ended" or time.time() > deadline:
                    self.end("no answer")
                    raise Failed(NO_ANSWER) from None
        if not approved:
            self.end("refused")
            raise Failed(REFUSED)
        self.state, self.since = "connected", time.time()
        self.on_change()

    def call(self, op, args=None, cancelled=None):
        """Send a request and wait for its answer. Returns the result; raises
        Failed with the host's reason, or with why the session ended."""
        if self.state != "connected":
            raise Failed("not connected" + (": " + self.reason if self.reason else ""))
        with self._lock:
            self._next_id += 1
            rid = str(self._next_id)
            box = self._waiting[rid] = queue.Queue()
        self._send({"t": "request", "id": rid, "op": op, "args": args or {}})
        told = False
        try:
            while True:
                try:
                    response = box.get(timeout=0.2)
                    break
                except queue.Empty:
                    if self.state == "ended":
                        raise Failed("session ended: " + self.reason) from None
                    if cancelled is not None and cancelled.is_set() and not told:
                        self._send({"t": "cancel", "id": rid})  # the host still answers it
                        told = True
        finally:
            with self._lock:
                self._waiting.pop(rid, None)
        if not response.get("ok"):
            raise Failed(str(response.get("error", "failed")))
        return response.get("result") or {}

    def end(self, reason="disconnected"):
        with self._lock:
            if self.state == "ended":
                return
            self.state, self.reason = "ended", reason
        try:
            self._channel.send({"t": "end", "reason": reason})
            self._link.ws.close()
        except (OSError, Closed):
            pass
        self.on_change()

    def _send(self, message):
        with self._lock:
            try:
                self._channel.send(message)
            except (OSError, Closed):
                pass

    def _read(self):
        try:
            while True:
                msg = self._channel.recv()
                self._heard = time.time()
                kind = msg.get("t")
                if kind == "decision":
                    self.host = clean_name(msg.get("name", ""))
                    self._decision.put(bool(msg.get("approved")))
                elif kind == "response":
                    box = self._waiting.get(str(msg.get("id")))
                    if box is not None:
                        box.put(msg)
                elif kind == "end":
                    return self._ended_by_host(str(msg.get("reason", "")))
        except (Closed, OSError, ValueError, secure.WrongCode):
            self._ended_by_host("")

    def _ended_by_host(self, reason):
        # Only a known reason is repeated: anything else is the other machine's text.
        known = {"stopped": "they stopped the session", "idle": "nothing happened for too long", "time limit": "the session time limit was reached"}
        with self._lock:
            if self.state == "ended":
                return
            self.state, self.reason = "ended", known.get(reason, "the other side ended it")
        try:
            self._link.ws.close()
        except OSError:
            pass
        self.on_change()

    def _ping(self):
        while self.state != "ended":
            time.sleep(PING_EVERY)
            if time.time() - self._heard > SILENCE:
                return self._ended_by_host("")
            self._send({"t": "ping"})
