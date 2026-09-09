#!/bin/bash
# From-scratch local test run. Wipes long-term memory + the file workspace for a dedicated test
# user (DEV_USER_ID, default scratch-test) so every run is a cold start, without touching your
# real user's data or the Railway volume. Runs the THREAD path (runTask) directly.
#
#   ./test-scratch.sh [--cdp | --cloud | --state] "whatever you want the agent to do"
#
# e.g.  ./test-scratch.sh --cdp "go and apply to the Hex internship at https://job-boards.greenhouse.io/embed/job_app?for=hextechnologies&token=6186215004"
#
# Browser:
#   --cdp    (default when a debug Chrome is reachable) attach to your already-running Chrome
#            over CDP and open tabs in it — your real profile, your real logins. Set LOCAL_CDP_URL
#            to override the endpoint; otherwise it probes http://127.0.0.1:9223 then :9222.
#   --cloud  Browser Use Cloud, reusing data/browser-use/$USER.json.
#   --state  fresh disposable Chrome seeded from LOCAL_STORAGE_STATE_FILE.
#
# Interactive: at  ❓  QUESTION / <text> / >  type an answer + Enter, or Ctrl-C to abort.
# Pre-scripted:  printf 'a\nb\ny\n' | ./test-scratch.sh --cdp "..."
#
# Caveat: this drives your real browser. A run that reaches a Submit/Book/Pay step will act for
# real unless you decline the y/N confirm (or the prompt says not to). A fresh site login hangs
# in CLI mode (no unlock_wallet) — fine for sites the profile is already signed into.
set -e
cd "$(dirname "$0")"

MODE=""
QUIET=1   # keep the per-turn log firehose in diag.log/tasks.log, not the terminal
while :; do
  case "$1" in
    --cdp)     MODE=cdp;   shift ;;
    --cloud)   MODE=cloud; shift ;;
    --state)   MODE=state; shift ;;
    --verbose) QUIET=0;    shift ;;
    *) break ;;
  esac
done
[ -n "$MODE" ] || MODE="${BROWSER:-auto}"
[ "$QUIET" = 1 ] && export SCRATCH_QUIET=1

TEST_USER="${DEV_USER_ID:-scratch-test}"
WS="data/files/$TEST_USER"

probe_cdp() {
  for u in "${LOCAL_CDP_URL:-}" http://127.0.0.1:9223 http://127.0.0.1:9222; do
    [ -n "$u" ] || continue
    if curl -sf "$u/json/version" >/dev/null 2>&1; then echo "$u"; return 0; fi
  done
  return 1
}

if [ "$MODE" = auto ]; then
  if probe_cdp >/dev/null; then MODE=cdp; else MODE=cloud; fi
fi

rm -rf "$WS"
echo "· wiped $WS (memory + file workspace)"

case "$MODE" in
  cdp)
    URL="$(probe_cdp)" || { echo "✗ no debug Chrome on 9223/9222 and LOCAL_CDP_URL unset."; echo "  start one: ./test-chrome.sh   (or relaunch Chrome with --remote-debugging-port=9223)"; exit 1; }
    export LOCAL_CDP_URL="$URL"
    ver="$(curl -sf "$URL/json/version" | sed -n 's/.*"Browser": *"\([^"]*\)".*/\1/p')"
    tabs="$(curl -sf "$URL/json/list" | grep -c '"type": "page"' || true)"
    echo "· browser: attaching to $URL — $ver, $tabs open tab(s). Agent opens its own tab here."
    ;;
  cloud)
    [ -f "data/browser-use/$TEST_USER.json" ] \
      && echo "· browser: Browser Use Cloud, profile data/browser-use/$TEST_USER.json" \
      || echo "· browser: Browser Use Cloud — fresh logged-out profile will be minted"
    ;;
  state)
    export LOCAL_STORAGE_STATE_FILE="${LOCAL_STORAGE_STATE_FILE:-./data/local-storage-state.json}"
    [ -f "$LOCAL_STORAGE_STATE_FILE" ] || { echo "✗ no storage-state at $LOCAL_STORAGE_STATE_FILE — see export-storage-state.js"; exit 1; }
    echo "· browser: disposable Chrome seeded from $LOCAL_STORAGE_STATE_FILE"
    ;;
  *) echo "✗ unknown mode: $MODE"; exit 1 ;;
esac

[ -n "$1" ] || { echo; echo "✗ give the agent something to do:  ./test-scratch.sh --cdp \"go apply to ...\""; exit 1; }
echo

DEV_USER_ID="$TEST_USER" exec node --no-deprecation --env-file=.env agent.js "$@"
