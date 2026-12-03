"""The code a person reads out to their helper, as in Magic Wormhole:

    7-crossover-clockwork

The number (the "nameplate") tells the relay which session to join. The
whole code, number included, is the password for the key exchange, so the
words never go to the relay. Words alternate between the two PGP lists,
which makes a dropped or swapped word easy to hear.
"""
import secrets

from .words import EVEN, ODD

WORDS = 3  # 24 bits, and one guess per session (Magic Wormhole defaults to 2)


def make(nameplate, words=WORDS):
    """A new code for this nameplate. Starts with an odd word, as Magic Wormhole does."""
    chosen = [secrets.choice(ODD if i % 2 == 0 else EVEN) for i in range(words)]
    return "-".join([str(nameplate)] + chosen)


def parse(code):
    """Tidy a typed or pasted code and return (nameplate, code).

    Spaces work as well as dashes, and capitals don't matter.
    """
    parts = code.strip().lower().replace(" ", "-").split("-")
    parts = [p for p in parts if p]
    if len(parts) < 2 or not parts[0].isdigit():
        raise ValueError("a code looks like 7-crossover-clockwork")
    return parts[0], "-".join(parts)
