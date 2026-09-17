# Our own "cloud computer with a browser": one long-lived headful Chromium running under
# Xvfb inside a container, its DevTools (CDP) port fronted by a small token-checked proxy
# (proxy.mjs). The Chrome profile lives at /data/profile — mount a persistent volume there
# and cookies / localStorage / IndexedDB survive restarts and redeploys, the same way
# Browserbase's persistent Context does, except it's a box you own and can shell into.
FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
      xvfb \
      curl \
      ca-certificates \
      dumb-init \
      fonts-liberation \
      fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*

ENV CHROME_BIN=/usr/bin/chromium

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY proxy.mjs entrypoint.sh ./
RUN chmod +x entrypoint.sh

# The proxy listens here. Railway injects its own $PORT at runtime; entrypoint.sh honours it.
EXPOSE 9223

# dumb-init reaps Xvfb / Chrome zombies and forwards SIGTERM so redeploys shut down cleanly.
ENTRYPOINT ["dumb-init", "--"]
CMD ["./entrypoint.sh"]
