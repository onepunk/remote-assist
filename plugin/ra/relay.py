"""Talking to the relay: create a session, then connect as host or helper.

The relay pairs exactly one host and one helper and forwards binary frames
between them untouched. Its own messages are small JSON text frames.
"""
import json
import urllib.request

from .ws import BINARY, Closed, WebSocket

PROTO = "10"  # the relay turns away a helper whose number differs from the host's


def create(relay):
    """Ask the relay for a new session: its id, the host's token, its nameplate."""
    req = urllib.request.Request(relay + "/v1/sessions", method="POST", headers={"User-Agent": "remote-assist-py"})
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.load(res)


def _ws(relay, path):
    return "%s%s?proto=%s" % (relay.replace("http", "ws", 1), path, PROTO)


class Link:
    """One side's connection to the relay."""

    def __init__(self, ws):
        self.ws = ws

    def wait_for(self, kind):
        """Wait for the relay's own message of this kind, e.g. peer-joined."""
        while True:
            opcode, data = self.ws.recv()
            if opcode != BINARY and json.loads(data).get("t") == kind:
                return

    def send_frame(self, frame):
        self.ws.send_binary(frame)

    def recv_frame(self):
        """The next frame from the other side. Raises Closed when they leave."""
        while True:
            opcode, data = self.ws.recv()
            if opcode == BINARY:
                return data
            if json.loads(data).get("t") == "peer-left":
                raise Closed(1000, "peer left")

    def burn(self):
        """Host only: close the session for good after a wrong code."""
        self.ws.send_text('{"t":"burn"}')


def host(relay, session_id, token):
    return Link(WebSocket(_ws(relay, "/v1/sessions/%s/host" % session_id), {"Authorization": "Bearer " + token}))


def join(relay, nameplate):
    """Join the session a code's number points at."""
    return Link(WebSocket(_ws(relay, "/v1/nameplates/%s/join" % nameplate)))
