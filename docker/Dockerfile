# syntax=docker/dockerfile:1
# Densemble for Linux (linux/amd64, linux/arm64). Build from the repository root:
#   docker compose -f docker/compose.yaml build
# Contract: oleh/programming/projects/densemble/specs/007-linux-docker/contracts/container.md
# No secrets, configuration or speech models are ever part of the image.

ARG NODE_IMAGE=node:24.21.0-bookworm-slim

# --- whisper-cli and its speech-detection tool (recordings chunking, spec 020 D1), pinned to the version used on
# macOS; portable CPU build (no host-specific instructions)
FROM ${NODE_IMAGE} AS whisper
ARG WHISPER_CPP_VERSION=v1.9.4
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch "${WHISPER_CPP_VERSION}" https://github.com/ggml-org/whisper.cpp /src/whisper.cpp
RUN cmake -S /src/whisper.cpp -B /build -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=OFF -DBUILD_SHARED_LIBS=OFF \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
 && cmake --build /build --target whisper-cli whisper-vad-speech-segments -j"$(nproc)" \
 && install -m 0755 /build/bin/whisper-cli /build/bin/whisper-vad-speech-segments /usr/local/bin/

# --- yt-dlp for reels (spec 020 D2): the official zipapp of a pinned release, checked against that release's
# SHA2-256SUMS; it runs on the runtime's python3. `densemble tools update-yt-dlp` keeps a newer copy in /state.
FROM ${NODE_IMAGE} AS yt-dlp
ARG YTDLP_VERSION=2026.12.12
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; cd /tmp; base="https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}"; \
    curl -fsSL -o yt-dlp "$base/yt-dlp"; curl -fsSL -o SHA2-256SUMS "$base/SHA2-256SUMS"; \
    grep -E '  yt-dlp$' SHA2-256SUMS | sha256sum -c -; \
    install -m 0755 yt-dlp /usr/local/bin/yt-dlp

# --- dependencies from the lockfile; npm picks the linux engine/native packages by os/cpu/libc
FROM ${NODE_IMAGE} AS deps
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY tsconfig.json tsconfig.build.json vitest.config.ts ./
COPY src src
RUN npm run build

# --- offline test suite on Linux: docker build -f docker/Dockerfile --target test -t densemble:test .
FROM build AS test
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-noto-core fontconfig \
 && rm -rf /var/lib/apt/lists/*
COPY --from=whisper /usr/local/bin/whisper-cli /usr/local/bin/whisper-vad-speech-segments /usr/local/bin/
COPY Makefile .nvmrc ./
COPY tests tests
COPY docker docker
# Not root: permission tests must see what a normal user sees.
RUN chown -R node:node /app
USER node
CMD ["npm", "test"]

FROM deps AS prod-deps
RUN npm prune --omit=dev --no-audit --no-fund

# --- runtime
FROM ${NODE_IMAGE} AS runtime
# ffmpeg/whisper for voice; tini as PID 1 reaps orphaned engine children; git + openssh-client for workspace Git
# sync; Noto Sans for reel subtitles (Cyrillic, Latin, ¿ ¡ ñ); lsof + procps for the recordings folder watcher;
# python3 runs yt-dlp; the rest is the agents' shell toolbox.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg libgomp1 tini ca-certificates git openssh-client curl jq ripgrep python3 less \
      fonts-noto-core fontconfig lsof procps \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 densemble \
 && useradd --uid 10001 --gid 10001 --home-dir /state/home --no-create-home --shell /bin/bash densemble
COPY --from=whisper /usr/local/bin/whisper-cli /usr/local/bin/whisper-vad-speech-segments /usr/local/bin/
COPY --from=yt-dlp /usr/local/bin/yt-dlp /usr/local/bin/yt-dlp
WORKDIR /app
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=build /app/dist dist
# Module instructions and READMEs are read from src/ at runtime.
COPY --from=build /app/src src
COPY package.json ./
ENV NODE_ENV=production DENSEMBLE_CONTAINER=1 DENSEMBLE_CONFIG=/config/config.json HOME=/state/home
USER 10001:10001
ENTRYPOINT ["tini", "--", "node", "/app/dist/main.js"]
CMD ["start"]
