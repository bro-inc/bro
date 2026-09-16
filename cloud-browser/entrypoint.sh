#!/usr/bin/env bash
# Boot order: virtual display -> hand off to the proxy as PID 1's child. Chrome itself is no
# longer launched here — the proxy launches it lazily on the first real request and lets it die
# when its last tab closes, relaunching fresh on the next one (see proxy.mjs's ensureChrome).
# That's the whole point: an idle container costs ~0 instead of Chrome's fixed ~400MB floor.
set -euo pipefail

PROFILE_DIR="${PROFILE_DIR:-/data/profile}"
SCREEN_GEOMETRY="${SCREEN_GEOMETRY:-1280x1720x24}"
PROXY_PORT="${PORT:-9223}"        # Railway sets $PORT; compose/local pass 9223

mkdir -p "$PROFILE_DIR"
# A container that was killed (redeploy, OOM) leaves these behind and Chrome then refuses to
# reuse the profile. Safe to clear — it's a single-tenant box, nothing else holds the lock.
# proxy.mjs also clears this before every lazy launch, not just this first one — Chrome now
# starts and stops many times per container lifetime, not once.
rm -f "$PROFILE_DIR"/Singleton{Lock,Cookie,Socket} 2>/dev/null || true
# Same idea for Xvfb's own lock file — confirmed live: a `railway service restart` (kills and
# restarts the process in place, same /tmp) left /tmp/.X99-lock behind from the still-running
# prior Xvfb, so the new one refused to bind display :99, Chrome came up with no $DISPLAY, and
# the container crash-looped forever on every subsequent restart. /tmp isn't guaranteed fresh
# across a restart the way a full redeploy's container is, so clear this explicitly too.
rm -f /tmp/.X99-lock 2>/dev/null || true

# Xvfb stays up for the container's whole life, independent of Chrome's own start/stop cycle —
# it's just the X server, there's nothing per-Chrome-session about it and no reason to pay its
# startup cost every time Chrome relaunches.
Xvfb :99 -screen 0 "$SCREEN_GEOMETRY" -nolisten tcp &
export DISPLAY=:99

export PORT="$PROXY_PORT"
export PROFILE_DIR
exec node /app/proxy.mjs
