FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PYTHONUNBUFFERED=1 \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    PATH="/opt/viceclips-tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl unzip ffmpeg python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*

# Pinned yt-dlp build and Deno JavaScript runtime for supported YouTube extraction.
RUN set -eux; \
    mkdir -p /opt/viceclips-tools; \
    curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/yt-dlp_linux -o /opt/viceclips-tools/yt-dlp; \
    printf '%s  %s\n' '249ddb058234276bc449b9cd9492aad9f133bda5923c61a9e39983ae114ef17d' '/opt/viceclips-tools/yt-dlp' | sha256sum -c -; \
    chmod 755 /opt/viceclips-tools/yt-dlp; \
    curl -fsSL https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip -o /tmp/deno.zip; \
    curl -fsSL https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip.sha256sum -o /tmp/deno.zip.sha256sum; \
    cd /tmp && sha256sum -c deno.zip.sha256sum; \
    unzip -q /tmp/deno.zip -d /tmp/deno-unpack; \
    install -m 755 /tmp/deno-unpack/deno /opt/viceclips-tools/deno; \
    rm -rf /tmp/deno.zip /tmp/deno.zip.sha256sum /tmp/deno-unpack; \
    /opt/viceclips-tools/yt-dlp --version | grep -Fx '2026.11.23'; \
    /opt/viceclips-tools/deno --version | head -n 1 | grep -E '^deno 2\.'; \
    ffmpeg -version | head -n 1; \
    ffprobe -version | head -n 1

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
EXPOSE 10000
CMD ["npm", "start"]
