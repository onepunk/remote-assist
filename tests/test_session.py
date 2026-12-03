"""A whole session between a HostSession and a HelperSession, through a relay.

Needs a relay to talk to: REMOTE_ASSIST_TEST_RELAY (for example
http://127.0.0.1:11502, from `npx wrangler dev --port 11502 --var
TEST_NO_RATE_LIMIT:1` in relay/). Skipped without one.
"""
import os
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.join(os.path.dirname(HERE), "plugin")
sys.path[:0] = [PLUGIN, os.path.join(PLUGIN, "vendor")]
os.environ["XDG_STATE_HOME"] = tempfile.mkdtemp(prefix="ra-test-state-")

from ra import helper, host  # noqa: E402

RELAY = os.environ.get("REMOTE_ASSIST_TEST_RELAY", "")


class Person(threading.Thread):
    """Stands in for the person at the shared machine: answers each prompt with answers[kind]."""

    def __init__(self, session, answers):
        super().__init__(daemon=True)
        self.session, self.answers, self.seen, self.lines, self.end = session, answers, [], [], None
        self.start()

    def run(self):
        while self.end is None:
            got = self.session.next(0.2)
            if got is None:
                continue
            kind, item = got
            if kind == "line":
                self.lines.append(item)
            elif kind == "end":
                self.end = item
            else:
                self.seen.append(item)
                self.session.shown(item)
                reply = self.answers.get(item.kind, {"accept": True})
                if callable(reply):
                    reply = reply(item)
                if reply is not None:
                    self.session.answer(item.key, **reply)


@unittest.skipUnless(RELAY, "set REMOTE_ASSIST_TEST_RELAY to run")
class SessionTest(unittest.TestCase):
    def pair(self, answers=None, code=None):
        self.host = host.HostSession(RELAY)
        self.addCleanup(self.host.stop)
        self.person = Person(self.host, dict({"connect": {"accept": True, "content": {"yes": "yes"}}}, **(answers or {})))
        time.sleep(0.5)  # the host's relay connection
        self.helper = helper.HelperSession(code or self.host.code, "alice@laptop", RELAY)
        self.addCleanup(self.helper.end)
        return self.helper

    def test_run_read_write(self):
        h = self.pair()
        h.wait_until_let_in()
        self.assertEqual(self.host.helper, "alice@laptop")
        self.assertIn("wants to connect", self.person.seen[0].message)
        self.assertEqual(h.call("system_info")["user"], os.environ.get("USER", h.call("system_info")["user"]))
        r = h.call("run", {"command": "echo hello; exit 4"})
        self.assertEqual((r["exit_code"], r["stdout"]), (4, "hello\n"))
        self.assertRegex(self.host.last, r"^▶ run: echo hello; exit 4 → exit 4 \(0\.\d s\)\nhello$")
        d = tempfile.mkdtemp()
        path = os.path.join(d, "f.txt")
        self.assertEqual(h.call("write_file", {"path": path, "content": "one\ntwo\n"})["bytes"], 8)
        self.assertEqual(h.call("read_file", {"path": path})["content"], "one\ntwo\n")
        with self.assertRaises(helper.Failed) as e:
            h.call("read_file", {"path": os.path.join(d, "missing")})
        self.assertIn("No such file", str(e.exception))
        kinds = [p.kind for p in self.person.seen]
        self.assertEqual(kinds, ["connect", "action", "action", "action", "action"])  # system_info never asks
        self.assertIn("wants to run:\n    echo hello; exit 4\n", self.person.seen[1].message)
        h.end()
        self.wait_end()
        self.assertRegex(self.person.end, r"Remote session ended\. 5 actions ran\. Log: ")

    def wait_end(self):
        for _ in range(100):
            if self.person.end is not None:
                return
            time.sleep(0.1)
        self.fail("the session did not end")

    def test_declined_and_approve_all(self):
        seen = []

        def action(prompt):
            seen.append(prompt)
            if "decline-me" in prompt.message:
                return {"accept": False}
            return {"accept": True, "content": {"approve_all": "approve_all" in prompt.fields}}

        h = self.pair({"action": action})
        h.wait_until_let_in()
        with self.assertRaises(helper.Failed) as e:
            h.call("run", {"command": "echo decline-me"})
        self.assertEqual(str(e.exception), "declined by host")
        for i in range(4):
            h.call("run", {"command": "true"})
        self.assertEqual(["approve_all" in p.fields for p in seen], [False, False, False, False, True])
        h.call("run", {"command": "true"})  # approve all is on: no question
        self.assertEqual(len(seen), 5)
        self.assertTrue(self.host.approve_all)

    def test_admin_is_handed_off(self):
        h = self.pair({"admin": {"accept": True, "content": {"output": "pasted output"}}})
        h.wait_until_let_in()
        r = h.call("run", {"command": "apt update", "admin": True})
        self.assertEqual(r, {"self_run": True, "stdout": "pasted output"})
        admin = [p for p in self.person.seen if p.kind == "admin"][0]
        self.assertIn("needs this run as root:\n    apt update\n", admin.message)
        self.assertIn(":  sudo apt update\n", admin.message)

    def test_refused(self):
        h = self.pair({"connect": {"accept": False}})
        with self.assertRaises(helper.Failed) as e:
            h.wait_until_let_in()
        self.assertEqual(str(e.exception), helper.REFUSED)
        self.wait_end()
        self.assertIn("you refused the connection", self.person.end)

    def test_wrong_code_burns_the_session(self):
        self.host = host.HostSession(RELAY)
        self.addCleanup(self.host.stop)
        self.person = Person(self.host, {})
        time.sleep(0.5)
        number = self.host.code.split("-")[0]
        with self.assertRaises(helper.Failed) as e:
            helper.HelperSession(number + "-wrong-words-here", "mallory", RELAY)
        self.assertEqual(str(e.exception), helper.WRONG_CODE)
        self.wait_end()
        self.assertIn("someone tried a wrong code", self.person.end)
        with self.assertRaises(helper.Failed) as e:
            helper.HelperSession(self.host.code, "alice", RELAY)
        self.assertEqual(str(e.exception), helper.NO_SESSION)

    def test_esc_stops_and_helper_hears(self):
        h = self.pair({"action": {"cancel": True}})
        h.wait_until_let_in()
        with self.assertRaises(helper.Failed) as e:
            h.call("run", {"command": "true"})
        self.assertIn(str(e.exception), ("stopped by host", "session ended: they stopped the session"))
        self.wait_end()
        self.assertRegex(self.person.end, r"Remote session ended\. 0 actions ran")

    def test_helper_withdraws_a_running_command(self):
        h = self.pair()
        h.wait_until_let_in()
        cancelled = threading.Event()
        threading.Timer(1.0, cancelled.set).start()
        started = time.time()
        r = h.call("run", {"command": "sleep 30"}, cancelled)
        self.assertTrue(r["stopped"])
        self.assertLess(time.time() - started, 10)


if __name__ == "__main__":
    unittest.main()
