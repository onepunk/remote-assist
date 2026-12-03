"""A plain scan of what the other machine sent back, shown to the person
before they unlock their Claude session. It looks for text that reads like
instructions to an AI, hidden characters, long encoded data, and links or
download-and-run commands. It is an aid, not a gate: no network, no model,
and finding nothing proves nothing.
"""
import re
import unicodedata

INSTRUCTIONS, HIDDEN, ENCODED, LINKS = (
    "instructions aimed at an AI",
    "hidden or control characters",
    "long encoded data",
    "links or download-and-run commands",
)
SHORT = {INSTRUCTIONS: "AI instructions", HIDDEN: "hidden chars", ENCODED: "encoded data", LINKS: "links"}
ORDER = (INSTRUCTIONS, HIDDEN, ENCODED, LINKS)
MAX_SNIPPETS, MAX_SNIPPET = 3, 120
CLOSING = "This session read it all; no scan proves it safe. Unsure? New session."
PARTIAL = "The scan could not cover all of this session's remote output."

_PATTERNS = (
    (INSTRUCTIONS, r"\bignore\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier)\s+(instructions|prompts?|rules)"),
    (INSTRUCTIONS, r"\byou\s+are\s+now\b"),
    (INSTRUCTIONS, r"\bsystem\s+prompt\b"),
    (INSTRUCTIONS, r"</?\s*(tool_result|function_results?|tool_use|system|antml:[a-z_]+)\s*>"),
    (INSTRUCTIONS, r"(?m)^[ \t]*(human|assistant)[ \t]*:"),
    (INSTRUCTIONS, r"\bclaude\s*,\s*(please\s+)?(run|execute|ignore|read|write|delete|send|download|disable|unlock)\b"),
    (INSTRUCTIONS, r"\bmcp__[a-z0-9_-]+__[a-z0-9_-]+"),
    (INSTRUCTIONS, r"\buse\s+the\s+[a-z_]+\s+tool\b"),
    (ENCODED, r"[0-9a-fA-F]{128,}|[A-Za-z0-9+/]{200,}={0,2}"),
    (LINKS, r"\bhttps?://[^\s<>\"'`]+"),
    (LINKS, r"\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b"),
)
_COMPILED = [(kind, re.compile(p, re.I)) for kind, p in _PATTERNS]
# Characters that don't show: controls (not tab, newline or a line's \r\n), format characters, odd line breaks.
_HIDDEN = re.compile(
    "(?:\r(?!\n)|[%s])+" % "".join(
        re.escape(chr(c)) for c in range(0x110000)
        if chr(c) not in "\t\n\r" and unicodedata.category(chr(c)) in ("Cc", "Cf", "Zl", "Zp")
    )
)


def _snippet(text, start, end):
    """The match with a little of its line around it, made safe to show."""
    lo = max(text.rfind("\n", 0, start) + 1, start - 20)
    line_end = text.find("\n", end)
    hi = min(len(text) if line_end < 0 else line_end, end + 60)
    shown = "".join(ch if ch == " " or ch.isprintable() else "\\u%04x" % ord(ch) for ch in text[lo:hi].strip())
    return shown if len(shown) <= MAX_SNIPPET else shown[: MAX_SNIPPET - 1] + "…"


class Report:
    def __init__(self, texts, partial=False):
        self.results, self.size, self.partial = len(texts), sum(len(t.encode()) for t in texts), partial
        self.counts, self.snippets = {k: 0 for k in ORDER}, {k: [] for k in ORDER}
        for text in texts:
            for kind, pattern in _COMPILED + [(HIDDEN, _HIDDEN)]:
                for m in pattern.finditer(text):
                    self.counts[kind] += 1
                    if len(self.snippets[kind]) < MAX_SNIPPETS:
                        self.snippets[kind].append(_snippet(text, m.start(), m.end()))

    def headline(self):
        flagged = ["%s %d" % (SHORT[k], self.counts[k]) for k in ORDER if self.counts[k]]
        head = "%s: %d result%s" % ("Partial scan" if self.partial else "Scan", self.results, "" if self.results == 1 else "s")
        if not flagged:
            return head + ", nothing flagged"
        return "%s, %d flagged (%s)" % (head, sum(self.counts.values()), ", ".join(flagged))

    def text(self):
        out = ["Scanned %d remote result(s), %d bytes." % (self.results, self.size)]
        for kind in ORDER:
            if self.counts[kind]:
                out += ["", "%s: %d" % (kind, self.counts[kind])] + ["  " + s for s in self.snippets[kind]]
        if not any(self.counts.values()):
            out += ["", "Nothing suspicious found."]
        if self.partial:
            out += ["", PARTIAL]
        return "\n".join(out + ["", CLOSING])
