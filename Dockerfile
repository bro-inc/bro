# Python base so we get a real 3.10 interpreter (matches what's been tested with NeMo) without
# fighting Debian's default python3 version; Node is layered on via NodeSource. This is the one
# deploy-shape change that came with adding voice-recognition gating (voiceprints.js) — this app
# was pure-Node/buildpack before, with no Dockerfile at all. Ported from mans-best-friend's
# Dockerfile (that repo's own voice-gate sidecar setup), adjusted for this app's actual npm
# scripts/port. Adding this file changes how Railway builds this service — see the
# voiceprints.js/server.js commit message for what to check before this actually deploys.
FROM python:3.10-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
      curl gnupg ca-certificates build-essential libsndfile1 ffmpeg \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# CPU-only torch/torchaudio first — sidecar/requirements.txt has them unpinned, and left to its
# own devices pip would pull CUDA wheels (multi-GB, pointless: the sidecar runs CPU-only, same
# reasoning as mans-best-friend's Dockerfile). Installing these first means the later
# `-r requirements.txt` sees them already satisfied.
COPY sidecar/requirements.txt sidecar/requirements.txt
RUN python3 -m venv .venv-nemo \
    && .venv-nemo/bin/pip install --no-cache-dir --upgrade pip \
    && .venv-nemo/bin/pip install --no-cache-dir torch torchaudio --index-url https://download.pytorch.org/whl/cpu \
    && .venv-nemo/bin/pip install --no-cache-dir -r sidecar/requirements.txt

COPY . .

# Matches PORT's own fallback chain in server.js (Railway's PORT env var wins when set).
EXPOSE 8787
# No --env-file=.env here (unlike the local "server" npm script) — .env is .dockerignore'd (never
# baked into the image), and Railway injects real env vars directly into process.env instead.
CMD ["node", "server.js"]
