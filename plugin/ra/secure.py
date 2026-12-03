"""Pairing and the encrypted channel.

Both sides know the code; the relay never sees its words. They run SPAKE2
(a password-authenticated key exchange) with the code as the password, the
way Magic Wormhole does: each side ends up with the same key only if the
codes match, and someone relaying the messages learns nothing to test
guesses against. From that key each direction gets its own
ChaCha20-Poly1305 key. Every frame after that is

    8-byte counter || ChaCha20-Poly1305(key, nonce = counter, JSON message)

The counter must go up by exactly one, so a frame can't be replayed, dropped
or reordered without the channel breaking. The first frame each way is a
confirmation: it only decrypts if the other side had the right code.

Libraries: spake2 (vendored, pure Python; the one Magic Wormhole uses) and
cryptography. Magic Wormhole encrypts with NaCl's SecretBox; this uses
ChaCha20-Poly1305 from cryptography, which Ubuntu installs by default.
"""
import json
import struct

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from spake2 import SPAKE2_Symmetric

# Both sides must name the same application (Magic Wormhole's "AppID").
APP_ID = b"remote-assist.dev/support"


class WrongCode(Exception):
    """The other side used a different code (or the frames were altered)."""


def _direction_key(shared, label):
    return HKDF(hashes.SHA256(), 32, salt=None, info=b"remote-assist:" + label).derive(shared)


class Channel:
    def __init__(self, send_frame, recv_frame, send_key, recv_key):
        self._send_frame, self._recv_frame = send_frame, recv_frame
        self._send, self._recv = ChaCha20Poly1305(send_key), ChaCha20Poly1305(recv_key)
        self._send_n = self._recv_n = 0

    @staticmethod
    def _nonce(counter):
        return b"\x00\x00\x00\x00" + struct.pack("!Q", counter)

    def send(self, message):
        counter, self._send_n = self._send_n, self._send_n + 1
        sealed = self._send.encrypt(self._nonce(counter), json.dumps(message).encode(), None)
        self._send_frame(struct.pack("!Q", counter) + sealed)

    def recv(self):
        frame = self._recv_frame()
        (counter,) = struct.unpack("!Q", frame[:8])
        if counter != self._recv_n:
            raise WrongCode("frame out of order")
        try:
            plain = self._recv.decrypt(self._nonce(counter), frame[8:], None)
        except InvalidTag:
            raise WrongCode("frame did not authenticate") from None
        self._recv_n += 1
        return json.loads(plain)

    def _confirm(self):
        self.send({"t": "confirm"})
        if self.recv() != {"t": "confirm"}:
            raise WrongCode("no confirmation")


def pair(role, code, send_frame, recv_frame):
    """Run the key exchange as "helper" or "host" and return a Channel.

    Both sides send their half and then read the other's. Raises WrongCode
    if the codes differ.
    """
    side = SPAKE2_Symmetric(code.encode(), idSymmetric=APP_ID)
    send_frame(side.start())
    shared = side.finish(recv_frame())
    other = "host" if role == "helper" else "helper"
    channel = Channel(
        send_frame,
        recv_frame,
        _direction_key(shared, ("%s to %s" % (role, other)).encode()),
        _direction_key(shared, ("%s to %s" % (other, role)).encode()),
    )
    channel._confirm()
    return channel
