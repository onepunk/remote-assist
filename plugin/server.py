#!/usr/bin/env python3
"""remote-assist's tool server. Claude Code starts it; see ra/mcp.py."""
import os
import signal
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "vendor")]

from ra import paths  # noqa: E402
from ra.mcp import Server  # noqa: E402
from ra.tools import INSTRUCTIONS, App  # noqa: E402


def main():
    app = App()
    server = Server(paths.NAME, "Remote Assist", paths.VERSION, INSTRUCTIONS, app.tools())

    def leave(*_):
        app.close()
        os._exit(0)

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, leave)
    try:
        server.serve()  # until Claude Code closes our input
    finally:
        app.close()


if __name__ == "__main__":
    main()
