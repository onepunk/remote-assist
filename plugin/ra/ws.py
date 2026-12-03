"""A small WebSocket client (RFC 6455) on the standard library.

Only what the relay needs: connect over TLS, send and receive whole text
and binary messages, answer pings, close. No extensions, no fragmented
sends. Clients must mask what they send; servers never mask.
"""
import base64
import hashlib
import os
import socket
import ssl
import struct
from urllib.parse import urlsplit

TEXT, BINARY, CLOSE, PING, PONG = 0x1, 0x2, 0x8, 0x9, 0xA
MAX_MESSAGE = 1 << 20  # the relay's frame limit
_GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


class Closed(Exception):
    """The other end closed the connection: code and reason are its own."""

    def __init__(self, code=1006, reason=""):
        super().__init__("closed: %d %s" % (code, reason))
        self.code, self.reason = code, reason


class Refused(ConnectionError):
    """The server answered the connection request with an HTTP error."""

    def __init__(self, status_line):
        super().__init__("relay refused the connection: " + status_line)
        parts = status_line.split()
        self.status = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0


class WebSocket:
    def __init__(self, url, headers=None, timeout=30):
        u = urlsplit(url)
        secure = u.scheme in ("wss", "https")
        port = u.port or (443 if secure else 80)
        sock = socket.create_connection((u.hostname, port), timeout=timeout)
        if secure:
            sock = ssl.create_default_context().wrap_socket(sock, server_hostname=u.hostname)
        self._sock, self._buf = sock, b""
        key = base64.b64encode(os.urandom(16))
        path = u.path + ("?" + u.query if u.query else "")
        lines = [
            "GET %s HTTP/1.1" % path,
            "Host: %s" % u.netloc,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: %s" % key.decode(),
            "Sec-WebSocket-Version: 13",
        ] + ["%s: %s" % kv for kv in (headers or {}).items()]
        sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        head = self._read_until(b"\r\n\r\n").decode("latin-1")
        status = head.split("\r\n", 1)[0]
        if " 101 " not in status + " ":
            raise Refused(status)
        want = base64.b64encode(hashlib.sha1(key + _GUID).digest()).decode()
        if ("sec-websocket-accept: " + want.lower()) not in head.lower():
            raise ConnectionError("not a WebSocket server")

    def settimeout(self, seconds):
        self._sock.settimeout(seconds)

    def _read_until(self, end):
        while end not in self._buf:
            chunk = self._sock.recv(4096)
            if not chunk:
                raise Closed()
            self._buf += chunk
        head, self._buf = self._buf.split(end, 1)
        return head

    def _read(self, n):
        while len(self._buf) < n:
            chunk = self._sock.recv(65536)
            if not chunk:
                raise Closed()
            self._buf += chunk
        out, self._buf = self._buf[:n], self._buf[n:]
        return out

    def _send(self, opcode, payload):
        mask = os.urandom(4)
        n = len(payload)
        if n < 126:
            head = struct.pack("!BB", 0x80 | opcode, 0x80 | n)
        elif n < 1 << 16:
            head = struct.pack("!BBH", 0x80 | opcode, 0x80 | 126, n)
        else:
            head = struct.pack("!BBQ", 0x80 | opcode, 0x80 | 127, n)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self._sock.sendall(head + mask + masked)

    def send_text(self, text):
        self._send(TEXT, text.encode())

    def send_binary(self, data):
        self._send(BINARY, data)

    def recv(self):
        """The next message: (TEXT, str) or (BINARY, bytes). Raises Closed."""
        opcode, message = None, b""
        while True:
            b0, b1 = self._read(2)
            fin, op, n = b0 & 0x80, b0 & 0x0F, b1 & 0x7F
            if b1 & 0x80:
                raise Closed(1002, "server sent a masked frame")
            if n == 126:
                (n,) = struct.unpack("!H", self._read(2))
            elif n == 127:
                (n,) = struct.unpack("!Q", self._read(8))
            if n + len(message) > MAX_MESSAGE:
                raise Closed(1009, "message too large")
            payload = self._read(n)
            if op == PING:
                self._send(PONG, payload)
            elif op == CLOSE:
                code = struct.unpack("!H", payload[:2])[0] if len(payload) >= 2 else 1005
                raise Closed(code, payload[2:].decode("utf-8", "replace"))
            elif op in (TEXT, BINARY, 0x0):
                opcode = op or opcode
                message += payload
                if fin:
                    return (TEXT, message.decode()) if opcode == TEXT else (BINARY, message)

    def close(self):
        try:
            self._send(CLOSE, struct.pack("!H", 1000))
        except OSError:
            pass
        self._sock.close()
