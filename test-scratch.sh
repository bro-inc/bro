#!/bin/bash
# From-scratch local test run — no wiping the deployed instance every time.
#
#   ./test-scratch.sh "apply to the Hex internship at https://job-boards.greenhouse.io/embed/job_app?for=hextechnologies&token=6186215004"
#
# Each run starts with EMPTY long-term memory and an EMPTY file workspace for a
# dedicated test user (default: scratch-test), so it reproduces a cold start
# without touching your real user's data or the Railway volume.
#
# What is NOT wiped: data/browser-use/<user>.json — the Browser Use Cloud
# profile pointer. It's seeded from the deployed profile, so site logins
# (Overleaf, Google, ...) are already there and the browser opens signed in.
# Delete that file if you want a cold browser too (you'll then hit login walls,
# which currently hang in CLI mode — see caveats below).
#
# When the agent asks something it prints:
#   ❓  QUESTION
#   <text>
#   >
# Type an answer + Enter to keep it going, or Ctrl-C to abort (something broke).
# Pre-scripted answers also work: printf 'ans1\nans2\ny\n' | ./test-scratch.sh "..."
#
# Caveats:
#  - Runs the THREAD path (runTask) directly, not the main-agent orchestrator.
#    The thread's own "chase the one thing that answers the rest / fewest
#    questions" behavior fires here; the main agent's "resolve don't relay"
#    does not (that needs the full server loop).
#  - A fresh site login (ask_user_login / load_saved_card) has no unlock_wallet
#    in CLI mode and will hang. Fine for flows using already-signed-in sites.
#  - The browser profile is shared with your real cloud profile — don't run a
#    test that submits or deletes anything real.
set -e
cd "$(dirname "$0")"

TEST_USER="${DEV_USER_ID:-scratch-test}"
WS="data/files/$TEST_USER"

rm -rf "$WS"
echo "· wiped $WS (memory + file workspace)"
if [ -f "data/browser-use/$TEST_USER.json" ]; then
  echo "· kept  data/browser-use/$TEST_USER.json (browser stays signed in)"
else
  echo "· no data/browser-use/$TEST_USER.json — a fresh (logged-out) cloud profile will be minted"
fi
echo

DEV_USER_ID="$TEST_USER" exec node --env-file=.env agent.js "$@"
