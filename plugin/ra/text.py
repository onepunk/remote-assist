"""Making text from the other machine safe to show."""
import unicodedata

MAX_LINE = 200


def clean(s):
    """Show control and invisible characters as escapes, so they can't act on a
    terminal or disguise what a line says. Tabs stay."""
    out = []
    for ch in str(s):
        code = ord(ch)
        if ch == "\t":
            out.append(ch)
        elif ch == "\n":
            out.append("\\n")
        elif code < 0x20 or code == 0x7F:
            out.append("\\x%02x" % code)
        elif unicodedata.category(ch) in ("Cc", "Cf", "Zl", "Zp"):
            out.append("\\u%04x" % code)
        else:
            out.append(ch)
    return "".join(out)


def one_line(s):
    """An already cleaned line, cut to MAX_LINE characters."""
    return s if len(s) <= MAX_LINE else s[: MAX_LINE - 1] + "…"


def block(s):
    """A multi-line text from the other machine, indented and cleaned line by
    line, so nothing in it can pass for the dialog's own words."""
    return "\n".join("    " + clean(line) for line in str(s).split("\n")) + "\n"


def name(s, limit=64):
    """A self-declared name: letters, digits and . _ @ - + only."""
    return "".join(ch for ch in str(s) if ch.isascii() and (ch.isalnum() or ch in "._@-+"))[:limit]
