#!/usr/bin/env bash
# Boot order: virtual display -> headful Chromium bound to a localhost-only CDP port ->
# wait until CDP answers -> hand off to the token-checked proxy as PID 1's child.
set -euo pipefail

PROFILE_DIR="${PROFILE_DIR:-/data/profile}"
SCREEN_GEOMETRY="${SCREEN_GEOMETRY:-1280x1720x24}"
CDP_PORT=9222                     # localhost only; never exposed directly
PROXY_PORT="${PORT:-9223}"        # Railway sets $PORT; compose/local pass 9223

mkdir -p "$PROFILE_DIR"
# A container that was killed (redeploy, OOM) leaves these behind and Chrome then refuses to
# reuse the profile. Safe to clear — it's a single-tenant box, nothing else holds the lock.
rm -f "$PROFILE_DIR"/Singleton{Lock,Cookie,Socket} 2>/dev/null || true

Xvfb :99 -screen 0 "$SCREEN_GEOMETRY" -nolisten tcp &
export DISPLAY=:99

"${CHROME_BIN:-chromium}" \
  --user-data-dir="$PROFILE_DIR" \
  --remote-debugging-port="$CDP_PORT" \
  --remote-debugging-address=127.0.0.1 \
  --remote-allow-origins='*' \
  --no-first-run --no-default-browser-check \
  --no-sandbox --disable-dev-shm-usage --disable-gpu \
  --window-size=1280,1720 \
  --window-position=0,0 \
  about:blank &
CHROME_PID=$!

for _ in $(seq 1 120); do
  if curl -sf "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then
    echo "cloud-browser: CDP is up on ${CDP_PORT}"
    break
  fi
  if ! kill -0 "$CHROME_PID" 2>/dev/null; then
    echo "cloud-browser: Chromium exited before CDP came up" >&2
    exit 1
  fi
  sleep 0.5
done

export PORT="$PROXY_PORT"
exec node /app/proxy.mjs
