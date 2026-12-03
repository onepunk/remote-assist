# remote-assist

Remote tech support for Claude Code. One person shares their Linux, WSL or macOS machine; a helper they chose connects from their own Claude Code session and works on it. The person being helped approves the connection and each action.

Free and open source. It is plain Python you can read: no compiled program of ours runs on your machine.

## Install

Both people need Claude Code 2.1.331 or later, Python 3.9 or later, and Python's `cryptography` library.

- **Ubuntu and WSL:** nothing to install; both come with the system.
- **macOS:** `python3 -m pip install --user cryptography`

Then, in Claude Code:

```
/plugin marketplace add onepunk/remote-assist
/plugin install remote-assist@remote-assist
```

## Use

`/remote-assist` shows a menu: **Get help**, **Give help**, **End session**.

**Get help.** Choose it, or type `/remote-assist share`. You get a code like `7-crossover-clockwork-pineapple` to read out to your helper. Then, in your Claude session:

- You approve the connection, then each command or file change, in a dialog.
- The helper's latest action and its output show above your prompt.
- After 3 approvals you can tick "Approve all" for ordinary commands.
- Commands that need root are handed to you to run yourself with `sudo`. Your password never goes through Claude.
- Esc stops the session.

**Give help.** Choose it, or type `/remote-assist connect`, and enter the code. While connected:

- What you ask Claude is done on the other machine, and your prompts are marked `[remote]`.
- Your Claude session can use only the remote tools, so nothing on the other machine can steer Claude into touching yours.
- `/remote-assist disconnect` ends the session; `/remote-assist unlock` gives the session its local tools back.

## What to know before you share

- Only allow someone you contacted yourself.
- An approved command runs as you, with your access to your files.
- Anything the helper installs or schedules stays after the session ends.
- Every request is logged on your machine, in `~/.local/state/remote-assist/sessions/`.
- On machines with passwordless sudo or `docker`-style groups, an ordinary command can become root; the connect dialog says so and asks you to type `yes`.
- Nothing keeps running afterwards: the session lives inside Claude Code and ends when you stop it or close Claude Code.

How it works and where its protection stops: [docs/security.md](docs/security.md). To report a security problem, see [SECURITY.md](SECURITY.md).

## The code and the relay

The code works the way [Magic Wormhole](https://github.com/magic-wormhole/magic-wormhole) does. The number at the front tells the relay which session to join. The whole code is the password for a key exchange (SPAKE2) between the two machines, so the words never go to the relay, and everything after that is encrypted between the two machines (ChaCha20-Poly1305). A code works once: a wrong guess closes the session.

The relay at `relay.remote-assist.dev` is free and needs no account.

- **It can't read or change a session.**
- **It sees** that a session exists, when each side connects and leaves, how much data passes, and each side's IP address (for rate limits).
- **It keeps** a hash of a session token and the session's number while the session runs, then a "used" marker for 24 hours. No session logs, accounts, cookies or analytics.

You can't verify what code a server runs, so the design doesn't depend on it. The relay's [privacy page](https://relay.remote-assist.dev/privacy) says the same, and `/version` names the commit it runs.

## Run your own relay

The relay is the Cloudflare Worker in `relay/`.

1. In `relay/wrangler.jsonc`, set `routes` to a domain on your Cloudflare account.
2. `cd relay && npm ci --legacy-peer-deps && npx wrangler deploy --var RELAY_COMMIT:$(git rev-parse HEAD)`
3. On both machines, set `REMOTE_ASSIST_RELAY=https://<your domain>` before starting Claude Code.

Edit the pages in `relay/src/pages.ts` to describe your service.

## Reading the code

Everything the plugin runs is in `plugin/`:

| File | What it does |
|---|---|
| `guard.py` | The safety hook: keeps a helper's Claude session to the remote tools until unlocked |
| `server.py`, `ra/mcp.py`, `ra/tools.py` | The tools Claude Code calls |
| `ra/host.py` | The shared machine's side: approvals, then doing what was approved |
| `ra/helper.py` | The helper's side |
| `ra/hostops.py` | Running a command, reading and writing a file |
| `ra/code.py`, `ra/secure.py` | The code, the key exchange and the encrypted channel |
| `ra/relay.py`, `ra/ws.py` | The connection to the relay |
| `ra/scan.py` | The scan shown before you unlock |
| `vendor/spake2` | The SPAKE2 library Magic Wormhole uses, copied in unchanged (MIT) |
| `hooks/register.tsx` | The band, panel and toasts in Claude Code |

Tests: `sh tests/run.sh` (starts its own relay; needs Node for that), `npm test` in `relay/`, `claude plugin test plugin`. More in [docs/maintaining.md](docs/maintaining.md).

Licence: Apache-2.0.
