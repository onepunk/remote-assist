#!/bin/sh
# Runs the Python tests against a relay of their own (wrangler dev on a
# private port), then stops it. Needs Node and `npm ci --legacy-peer-deps`
# in relay/.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
port=11502
state=$(mktemp -d)
cd "$root/relay"
npx wrangler dev --ip 127.0.0.1 --port "$port" --persist-to "$state" \
	--show-interactive-dev-session=false --var TEST_NO_RATE_LIMIT:1 >"$state/relay.log" 2>&1 &
relay=$!
trap 'kill "$relay" 2>/dev/null || true' EXIT
i=0
until curl -fs "http://127.0.0.1:$port/aup" >/dev/null 2>&1; do
	i=$((i + 1))
	[ "$i" -lt 90 ] || { echo "the relay did not start:"; cat "$state/relay.log"; exit 1; }
	sleep 1
done
cd "$root"
REMOTE_ASSIST_TEST_RELAY="http://127.0.0.1:$port" python3 -W ignore::ResourceWarning -m unittest discover -s tests "$@"
