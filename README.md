# remote-assist

Remote tech support for Claude Code. If you're stuck on a problem with your Linux, WSL or macOS machine, you can share it with someone you trust, and they can work on it from their own Claude Code session. You approve the connection and every action they take.

remote-assist is free and open source. The plugin is written in plain Python with no build step, so the code you can read in this repository is exactly what runs on your machine.

## Install

Both people need Claude Code 2.1.331 or later, Python 3.9 or later, and Python's `cryptography` library. Ubuntu and WSL already include Python and the library, so there is nothing extra to install. On macOS, add the library with `python3 -m pip install --user cryptography`.

Then install the plugin from inside Claude Code:

```
/plugin marketplace add onepunk/remote-assist
/plugin install remote-assist@remote-assist
```

## Use

Running `/remote-assist` opens a menu with three choices: **Get help**, **Give help** and **End session**.

### Getting help

Choose **Get help**, or type `/remote-assist share`. Claude gives you a code such as `7-crossover-clockwork-pineapple` to read out to your helper. Once they connect, the session runs inside your own Claude session:

- A dialog asks you to approve the connection, and then each command or file change the helper requests.
- The helper's most recent action and its output are shown above your prompt.
- After three approvals you can tick "Approve all" so that ordinary commands no longer ask.
- Commands that need root are handed to you to run yourself with `sudo`, so your password never passes through Claude.
- Pressing Esc ends the session.

### Giving help

Choose **Give help**, or type `/remote-assist connect`, and enter the code you were given. While you are connected:

- Whatever you ask Claude to do happens on the other machine, and your prompts are marked `[remote]` as a reminder.
- Your Claude session can use only the remote tools. This is deliberate: it means nothing on the other machine can trick Claude into touching yours.
- `/remote-assist disconnect` ends the session, and `/remote-assist unlock` gives your Claude session its local tools back.

## What to know before you share

- Only share with someone you contacted yourself.
- An approved command runs as you, with the same access to your files that you have.
- Anything the helper installs or schedules stays on your machine after the session ends.
- Every request is logged on your machine in `~/.local/state/remote-assist/sessions/`.
- If your account has passwordless sudo, or belongs to a group like `docker`, an ordinary command can gain root access. The connect dialog warns you when this applies and asks you to type `yes` before continuing.
- Nothing keeps running afterwards. The session lives inside Claude Code and ends when you stop it or close Claude Code.

For a fuller account of how remote-assist works and where its protection stops, see [docs/security.md](docs/security.md). To report a security problem, see [SECURITY.md](SECURITY.md).

## The code and the relay

The code works the same way as in [Magic Wormhole](https://github.com/magic-wormhole/magic-wormhole). The number at the front tells the relay which session to join. The full code then serves as the password for a key exchange (SPAKE2) between the two machines, which means the words are never sent to the relay. Everything after that is encrypted between the two machines with ChaCha20-Poly1305. Each code works only once, and a wrong guess closes the session.

The two machines find each other through a relay at `relay.remote-assist.dev`, which is free to use and needs no account. The relay cannot read or change a session. It can see that a session exists, when each side connects and leaves, how much data passes through, and each side's IP address, which it uses for rate limiting. While a session is running it stores a hash of a session token and the session's number, and clears its session record when it detects a disconnect or the session expires. It keeps no session logs and has no accounts, cookies or analytics.

Because nobody can verify what code a server is really running, the design doesn't rely on trusting the relay. The [privacy page](https://remote-assist.dev/privacy) describes the same behaviour, and the relay's `/version` page names the commit it was deployed from.

## Run your own relay

The relay is the Cloudflare Worker in `relay/`. To run your own:

1. In `relay/wrangler.jsonc`, change `routes` to a domain on your Cloudflare account.
2. Deploy it with `cd relay && npm ci --legacy-peer-deps && npx wrangler deploy --var RELAY_COMMIT:$(git rev-parse HEAD)`.
3. On both machines, set `REMOTE_ASSIST_RELAY=https://<your domain>` before starting Claude Code.

The relay's public pages are in `relay/src/pages.ts`, including the link to the privacy page, so edit them to describe your own service.

## Reading the code

Everything the plugin runs is in `plugin/`:

| File | What it does |
|---|---|
| `guard.py` | The safety hook that limits a helper's Claude session to the remote tools until it is unlocked |
| `server.py`, `ra/mcp.py`, `ra/tools.py` | The tools Claude Code calls |
| `ra/host.py` | The shared machine's side: it asks for approval, then carries out what was approved |
| `ra/helper.py` | The helper's side |
| `ra/hostops.py` | Running a command, and reading and writing files |
| `ra/code.py`, `ra/secure.py` | The code, the key exchange and the encrypted channel |
| `ra/relay.py`, `ra/ws.py` | The connection to the relay |
| `ra/scan.py` | The scan you are shown before unlocking |
| `vendor/spake2` | The SPAKE2 library that Magic Wormhole uses, included unchanged (MIT) |
| `hooks/register.tsx` | The band, panel and toasts shown in Claude Code |

There are three test suites. `sh tests/run.sh` tests the plugin against a relay it starts itself, which requires Node. `npm test` in `relay/` tests the relay, and `claude plugin test plugin` tests the Claude Code interface. [docs/maintaining.md](docs/maintaining.md) has more detail.

## Licence

Apache-2.0.
