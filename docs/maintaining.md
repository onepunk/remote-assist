# Maintaining

## Layout

- `plugin/`: everything users run (see the README's table). No build step: the plugin is these files.
- `relay/`: the Cloudflare Worker that pairs the two machines.
- `tests/`: Python tests of the plugin.

## Tests

- `sh tests/run.sh`: the plugin's tests. It starts a relay of its own (`wrangler dev` on port 11502), so run `npm ci --legacy-peer-deps` in `relay/` first. `tests/test_tools.py` runs two real tool servers and the hook, the way Claude Code does.
- `npm test` in `relay/`.
- `claude plugin test plugin`: the band, panel and toasts (`plugin/hooks/register.tsx`).

`tests/fixtures/` holds messages recorded between Claude Code 2.1.335 and a tool server: the format `plugin/ra/mcp.py` speaks.

## Versions

- The plugin's version is in `plugin/ra/paths.py` and `plugin/.claude-plugin/plugin.json`. There are no release files to build: tag the commit.
- `MIN_CLAUDE_CODE` (`plugin/ra/tools.py`) and `engines` in `plugin.json` name the oldest Claude Code that works: the first whose hooks module API has everything `register.tsx` uses. Check a candidate with `claude plugin test plugin` under that build.
- `PROTO` (`plugin/ra/relay.py`): raise it when the two sides' messages change, so the relay turns away mismatched versions.

## Texts that must stay equal

- `guard.py` `LOCAL_CONNECT_FAILURES`, `ra/helper.py` `LOCAL_FAILURES` and the copy in `hooks/register.tsx` (checked by `tests/test_guard.py`).
- What the band parses from tool results (`Connected to`, `Code:`/`Mode:`, `Remote session ended`, `Unlocked:`): `hooks/register.tsx` and `hooks/register.test.ts`.

## The vendored library

`plugin/vendor/spake2` is spake2 0.9 from PyPI (the version Magic Wormhole pins), without its tests. To update it, download the wheel, check its SHA-256 against PyPI, and replace the files; don't edit them. `plugin/ra/words.py` is the PGP word list from Magic Wormhole's `_wordlist.py`.
