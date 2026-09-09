#!/bin/bash
# Launch a dedicated Chrome for local-CDP testing (used by: BROWSER=cdp ./test-scratch.sh ...).
#
#   ./test-chrome.sh          # opens a Chrome window with a debugging port
#
# Sign into whatever the test needs (Overleaf, Google, ...) in that window the first time, then
# just leave it running — the profile at chrome-profile-copy/ persists between runs, so you only
# log in once. test-scratch.sh with BROWSER=cdp attaches to this and opens its tabs here.
#
# Env: CDP_PORT (default 9223), CDP_PROFILE (default ./chrome-profile-copy),
#      CHROME_EXECUTABLE_PATH (default the standard macOS install).
set -e
cd "$(dirname "$0")"
PORT="${CDP_PORT:-9223}"
PROFILE="${CDP_PROFILE:-$PWD/chrome-profile-copy}"
CHROME="${CHROME_EXECUTABLE_PATH:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"

echo "· debugging endpoint: http://127.0.0.1:$PORT"
echo "· profile dir:        $PROFILE"
echo "· leave this window open while you run test-scratch.sh"
echo
exec "$CHROME" \
  --remote-debugging-port="$PORT" \
  --user-data-dir="$PROFILE" \
  --no-first-run --no-default-browser-check
