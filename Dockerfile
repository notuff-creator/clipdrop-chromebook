FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PYTHONUNBUFFERED=1 \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    YTDLP_PATH=/opt/viceclips-venv/bin/yt-dlp \
    PATH="/opt/viceclips-venv/bin:/opt/viceclips-tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl unzip ffmpeg python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*

# Install the official PyPI wheels, not the PyInstaller binary. The yt-dlp
# wheel is Unlicense; yt-dlp-ejs is Unlicense with MIT/ISC bundled components.
# Verify both immutable wheel hashes before installing.
RUN set -eux; \
    python3 -m venv /opt/viceclips-venv; \
    mkdir -p /opt/viceclips-tools /tmp/viceclips-wheels; \
    /opt/viceclips-venv/bin/pip download --no-deps --only-binary=:all: --dest /tmp/viceclips-wheels \
      yt-dlp==2026.11.23 yt-dlp-ejs==0.8.0; \
    printf '%s  %s\n' 'e9188e0c559905f7ee05acc1ba0b6fb3f310e7565bf6dea5f62b5300e0775e35' '/tmp/viceclips-wheels/yt_dlp-2026.11.23-py3-none-any.whl' | sha256sum -c -; \
    printf '%s  %s\n' '79300e5fca7f937a1eeede11f0456862c1b41107ce1d726871e0207424f4bdb4' '/tmp/viceclips-wheels/yt_dlp_ejs-0.8.0-py3-none-any.whl' | sha256sum -c -; \
    /opt/viceclips-venv/bin/pip install --no-deps /tmp/viceclips-wheels/*.whl; \
    rm -rf /tmp/viceclips-wheels; \
    curl -fsSL https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip -o /tmp/deno.zip; \
    printf '%s  %s\n' 'e890975bc2549807bbcc0b584ffafda72cc7c93349dd99c80483dd784f6c4609' '/tmp/deno.zip' | sha256sum -c -; \
    unzip -q /tmp/deno.zip -d /tmp/deno-unpack; \
    install -m 755 /tmp/deno-unpack/deno /opt/viceclips-tools/deno; \
    rm -rf /tmp/deno.zip /tmp/deno-unpack; \
    /opt/viceclips-venv/bin/yt-dlp --version | grep -Fx '2026.11.23'; \
    /opt/viceclips-venv/bin/yt-dlp --list-extractors | grep -qi 'youtube'; \
    /opt/viceclips-venv/bin/yt-dlp --list-extractors | grep -qi 'tiktok'; \
    /opt/viceclips-tools/deno --version | head -n 1 | grep -E '^deno 2\\.'; \
    ffmpeg -version | head -n 1; \
    ffprobe -version | head -n 1

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
EXPOSE 10000
CMD ["npm", "start"]
