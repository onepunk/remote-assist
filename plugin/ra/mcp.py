"""A small tool server for Claude Code, on the standard library.

Claude Code starts this program and talks to it in JSON, one message per
line, on its input and output (the Model Context Protocol, version
2026-07-28). Only what this plugin needs is here: saying what the server
is, listing its tools, calling them, progress lines, cancelling a call,
and asking the person a question in a dialog (a tool returns Ask, Claude
Code shows the form, and calls the tool again with the answer).
"""
import json
import sys
import threading

PROTOCOL = "2026-07-28"
META = "io.modelcontextprotocol/"


class Text:
    """A tool's finished answer."""

    def __init__(self, text, error=False):
        self.text, self.error = text, error


class Ask:
    """A dialog to show; the tool is called again with the person's answer.

    state comes back as call.state, the answer as call.answer(key)."""

    def __init__(self, key, message, fields, state):
        self.key, self.message, self.fields, self.state = key, message, fields, state


class Call:
    """One call of a tool."""

    def __init__(self, server, params, request_id):
        meta = params.get("_meta") or {}
        self.name = params.get("name", "")
        self.args = params.get("arguments") or {}
        self.state = params.get("requestState") or ""
        self._answers = params.get("inputResponses") or {}
        client = meta.get(META + "clientInfo") or {}
        self.client, self.client_version = client.get("name", ""), client.get("version", "")
        elicitation = (meta.get(META + "clientCapabilities") or {}).get("elicitation")
        self.dialogs = isinstance(elicitation, dict) and ("form" in elicitation or "url" not in elicitation)
        self.tool_use_id = meta.get("claudecode/toolUseId")  # the id the hooks see for this call
        self.cancelled = threading.Event()
        self._server, self._token, self._steps = server, meta.get("progressToken"), 0
        self.id = request_id

    def answer(self, key):
        """The person's answer to the dialog asked with this key:
        {"action": "accept" | "decline" | "cancel", "content": {...}}, or None."""
        a = self._answers.get(key)
        return a if isinstance(a, dict) else None

    def progress(self, message):
        """Show a line under the running tool call (the person sees it; Claude doesn't)."""
        if self._token is not None:
            self._steps += 1
            self._server.notify("notifications/progress", {"progressToken": self._token, "progress": self._steps, "message": message})


class Server:
    def __init__(self, name, title, version, instructions, tools):
        """tools: {name: (description, input schema properties, handler(Call) -> Text | Ask)}"""
        self.info = {"name": name, "title": title, "version": version}
        self.instructions, self.tools = instructions, tools
        self._out, self._write = sys.stdout, threading.Lock()
        self._running = {}  # request id -> Call

    def notify(self, method, params):
        self._send({"jsonrpc": "2.0", "method": method, "params": params})

    def _send(self, message):
        with self._write:
            self._out.write(json.dumps(message) + "\n")
            self._out.flush()

    def _result(self, request_id, body):
        self._send({"jsonrpc": "2.0", "id": request_id, "result": dict(body, _meta={META + "serverInfo": self.info})})

    def serve(self, stream=None):
        """Read requests until Claude Code closes the input."""
        for line in stream or sys.stdin:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            method, rid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
            if method == "server/discover":
                self._result(rid, {
                    "resultType": "complete", "ttlMs": 0, "cacheScope": "public", "supportedVersions": [PROTOCOL],
                    "capabilities": {"tools": {"listChanged": False}}, "instructions": self.instructions,
                })
            elif method == "subscriptions/listen":
                self.notify("notifications/subscriptions/acknowledged", {
                    "_meta": {META + "subscriptionId": rid}, "notifications": params.get("notifications", {}),
                })
            elif method == "tools/list":
                listed = [
                    {"name": n, "description": d, "inputSchema": {"type": "object", "properties": props, "additionalProperties": False}}
                    for n, (d, props, _) in self.tools.items()
                ]
                self._result(rid, {"resultType": "complete", "ttlMs": 0, "cacheScope": "public", "tools": listed})
            elif method == "tools/call":
                call = Call(self, params, rid)
                self._running[rid] = call
                threading.Thread(target=self._call, args=(call,), daemon=True).start()
            elif method == "notifications/cancelled":
                call = self._running.get(params.get("requestId"))
                if call is not None:
                    call.cancelled.set()
            elif method == "ping":
                self._result(rid, {"resultType": "complete"})
            elif rid is not None:  # anything else, including the older protocol's "initialize"
                self._send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "not supported: this server speaks MCP %s" % PROTOCOL}})

    def _call(self, call):
        try:
            tool = self.tools.get(call.name)
            out = tool[2](call) if tool else Text("unknown tool", error=True)
        except Exception as e:  # a tool must always answer
            out = Text("%s failed: %s" % (call.name, type(e).__name__), error=True)
        finally:
            self._running.pop(call.id, None)
        if isinstance(out, Ask):
            self._result(call.id, {
                "resultType": "input_required", "content": None, "requestState": out.state,
                "inputRequests": {out.key: {"method": "elicitation/create", "params": {
                    "mode": "form", "message": out.message, "requestedSchema": {"type": "object", "properties": out.fields},
                }}},
            })
        else:
            self._result(call.id, {"resultType": "complete", "content": [{"type": "text", "text": out.text}], "isError": bool(out.error)})
