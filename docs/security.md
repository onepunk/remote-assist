# How it works, and where its protection stops

To report a problem, see [SECURITY.md](../SECURITY.md).

## The person being helped

- **You approve everything.** The connection, and then each command, file read and file write, is a dialog in your own Claude session. Your Claude never sees what the helper does: the tools it calls return only fixed text.
- **An approved command runs as you.** It has your access to your files, and it could change your shell start-up files. So run admin commands in a terminal you opened before the session.
- **Admin commands are handed to you.** The plugin never runs anything as root. It shows you the command; you run it yourself with `sudo` in your own terminal, and may paste back the output. Your password is never typed into Claude or a dialog.
- **"Approve all" covers ordinary commands only**, for the rest of that session. Admin commands still ask.
- **Machines that share sudo logins between terminals.** Where sudo is configured without per-terminal logins, running an admin command yourself leaves a sudo login the helper's ordinary commands could use for a few minutes. When the plugin detects this after a hand-off it tells you and turns "Approve all" off. Run `sudo -k` to end the sudo login.
- **Some machines can't gate admin commands one by one.** With passwordless sudo, or membership of the `docker`, `lxd` or `incus` groups, an approved ordinary command can become root. The connect dialog names the cause and asks you to type `yes`.
- **The helper's name is whatever they typed.** The dialog says "name not verified". Only allow someone you contacted yourself.
- **Stopping does not undo.** Esc ends the session and stops a running command. Anything the helper deliberately installed or detached (a service, a cron job, a `nohup` job) stays.
- **Limits.** A session ends after 15 minutes with no request, and after 2 hours at most.
- **The log.** `~/.local/state/remote-assist/sessions/<id>.jsonl` (or under `$XDG_STATE_HOME`) lists every request and what was returned.
- **A hook that answers dialogs for you would defeat this.** Don't install an `Elicitation` hook that approves automatically.

## The helper

Text from the other machine reaches the helper's Claude. It could try to steer Claude into changing the helper's own machine, or into reading local secrets and sending them over. So:

- **A Claude session that uses the remote tools is locked.** From its first remote tool call it may use only this plugin's tools, plus `TodoWrite`, `ToolSearch` and `AskUserQuestion`. Every local tool is refused, reads included. Other Claude sessions on the machine are not affected.
- **Disconnecting does not unlock**, because the remote text is still in the conversation. `/remote-assist unlock` shows a scan of what came back and unlocks only if you type `unlock`. The scan is an aid: finding nothing proves nothing. When unsure, start a new Claude session.
- **One Claude session, one remote session.** A session that has connected can't connect or share again, unlocked or not.
- **A connect that fails in the plugin's own words leaves no lock**: a wrong code, a refusal, no answer. Any other failure leaves the session locked.
- **Remote output is marked as data.** It reaches Claude inside a block labelled untrusted, whose tags carry a random id so the content can't close its own block; invisible characters are removed.
- **The hook is what enforces the lock** (`plugin/guard.py`, run by Claude Code before every tool call). `connect` refuses to run unless the hook recorded that very call. A tool counts as the plugin's own only when Claude Code reports that it comes from the plugin's server; a server that copies the tool names is refused.
- **What the hook does not cover.** It sees tool calls only. Shell commands a skill runs with `!`, and anything else outside tool calls, are not checked.
- **If the hook can't run at all**, Claude Code lets calls through. That keeps sessions that never used the plugin from being held up by a fault in it, at the cost that a locked session would then be unprotected. If the hook runs but fails inside, it refuses whenever any session is locked.

## The code

- The code looks like `7-crossover-clockwork-pineapple`, as in [Magic Wormhole](https://github.com/magic-wormhole/magic-wormhole): a short session number and three words from the PGP word list (about 16.7 million combinations).
- **One guess.** The whole code is the password for a SPAKE2 key exchange. A wrong code fails the exchange and closes the session for good.
- **Session numbers are short, so they can be found by trying.** A stranger can spoil a waiting session by joining with wrong words (you'd share again), and has a 1 in 16.7 million chance of guessing right. Someone who did guess right would appear as a helper asking to connect, with a name of their choosing; you would still have to allow them, and then each action.
- **The key exchange library is pure Python** (`plugin/vendor/spake2`, the one Magic Wormhole uses), so it is not hardened against timing measurement the way compiled cryptography is. With one guess per code, we judge that acceptable.
- **Encryption** uses ChaCha20-Poly1305 from Python's `cryptography` library, with a separate key per direction and a counter that must go up by one, so frames can't be replayed, dropped or reordered unnoticed.

## The relay

- It pairs one sharing machine with one helper and forwards encrypted frames. It never has the words of a code or any key.
- It sees connection times, data volume and IP addresses, and enforces per-address rate limits, an hourly session quota, and a 2 h 10 min session limit.
- A small number of addresses can use up the quota and deny new sessions to everyone until it resets. Anyone can run their own relay (see the README).
- Both sides must run the same protocol version: the relay turns away a helper whose version differs from the sharing machine's.

## What runs on your machine

Plain Python from `plugin/`, started by Claude Code: the tool server while Claude Code is open, and the hook for an instant before each tool call. No installer, no background service, nothing scheduled. A session lives inside the tool server and ends with it.
