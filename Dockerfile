FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PYTHONUNBUFFERED=1 \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    YTDLP_PATH=/opt/viceclips-venv/bin/yt-dlp \
    DENO_PATH=/opt/viceclips-tools/deno \
    PATH="/opt/viceclips-venv/bin:/opt/viceclips-tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl unzip ffmpeg python3 python3-venv chromium xvfb xauth \
    && rm -rf /var/lib/apt/lists/*

# yt-dlp and yt-dlp-ejs use the Unlicense. Pin wheel hashes for reproducible builds.
# Deno is pinned separately and provides the recommended JS runtime for YouTube.
RUN set -eux; \
    python3 -m venv /opt/viceclips-venv; \
    mkdir -p /opt/viceclips-tools /opt/bgutil-ytdlp-pot-provider/server /tmp/viceclips-wheels; \
    /opt/viceclips-venv/bin/pip download --no-deps --only-binary=:all: --dest /tmp/viceclips-wheels \
      yt-dlp==2026.11.23 yt-dlp-ejs==0.8.0 curl-cffi==0.17.0 cffi==2.1.1 \
      pycparser==3.12 certifi==2026.10.19 bgutil-ytdlp-pot-provider==2.0.2; \
    printf '%s  %s\n' 'e9188e0c559905f7ee05acc1ba0b6fb3f310e7565bf6dea5f62b5300e0775e35' '/tmp/viceclips-wheels/yt_dlp-2026.11.23-py3-none-any.whl' | sha256sum -c -; \
    printf '%s  %s\n' '79300e5fca7f937a1eeede11f0456862c1b41107ce1d726871e0207424f4bdb4' '/tmp/viceclips-wheels/yt_dlp_ejs-0.8.0-py3-none-any.whl' | sha256sum -c -; \
    printf '%s  %s\n' 'af0782d5e340b65fd76701630f0284a8f8243d77df5f2637efd09a4b009f4e24' '/tmp/viceclips-wheels/curl_cffi-0.17.0-cp310-abi3-manylinux2014_x86_64.manylinux_2_17_x86_64.whl' | sha256sum -c -; \
    printf '%s  %s\n' '34e261f78cb6ceaaa36f42f2613f4380d94d9c759a9c73c769ee6e0247364632' '/tmp/viceclips-wheels/cffi-2.1.1-cp311-cp311-manylinux2014_x86_64.manylinux_2_17_x86_64.whl' | sha256sum -c -; \
    printf '%s  %s\n' 'a076f3f489b39b43ed13563a1dafe42447445bec2e294154ec5c57fcdda4c85e' '/tmp/viceclips-wheels/pycparser-3.12-py3-none-any.whl' | sha256sum -c -; \
    printf '%s  %s\n' '42d35340cc5b9ba78e818ddbff0c5b1c2b779de448a340fd1b989f5fa8670e1b' '/tmp/viceclips-wheels/certifi-2026.10.19-py3-none-any.whl' | sha256sum -c -; \
    /opt/viceclips-venv/bin/pip install --no-deps /tmp/viceclips-wheels/*.whl; \
    /opt/viceclips-venv/bin/pip install --no-cache-dir yt-dlp-getpot-wpc==1.1.2; \
    rm -rf /tmp/viceclips-wheels; \
    curl -fsSL https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip -o /tmp/deno.zip; \
    printf '%s  %s\n' 'e890975bc2549807bbcc0b584ffafda72cc7c93349dd99c80483dd784f6c4609' '/tmp/deno.zip' | sha256sum -c -; \
    unzip -q /tmp/deno.zip -d /tmp/deno-unpack; \
    install -m 755 /tmp/deno-unpack/deno /opt/viceclips-tools/deno; \
    rm -rf /tmp/deno.zip /tmp/deno-unpack; \
    curl -fsSL https://github.com/Brainicism/bgutil-ytdlp-pot-provider/archive/26475e9d3665b972c4aeb83b4dbaafcf64b88438.tar.gz -o /tmp/bgutil-pot.tar.gz; \
    tar -xzf /tmp/bgutil-pot.tar.gz --strip-components=1 -C /opt/bgutil-ytdlp-pot-provider; \
    cd /opt/bgutil-ytdlp-pot-provider/server; \
    /opt/viceclips-tools/deno install --frozen --allow-scripts=npm:canvas@3.2.3; \
    /opt/viceclips-tools/deno cache --frozen src/generate_once.ts; \
    cd /; rm -f /tmp/bgutil-pot.tar.gz; \
    /opt/viceclips-venv/bin/yt-dlp --version | grep -Fx '2026.11.23'; \
    /opt/viceclips-venv/bin/python -c 'import yt_dlp_plugins.extractor.getpot_bgutil as p; assert p.__version__ == "2.0.2"; print("BgUtils PO-token plugin " + p.__version__)'; \
    /opt/viceclips-venv/bin/python -c 'import yt_dlp_plugins.extractor.getpot_wpc as p; assert p.__version__ == "1.1.2"; print("WebPoClient PO-token plugin " + p.__version__)'; \
    chromium --version; \
    command -v xvfb-run; \
    test -s /opt/bgutil-ytdlp-pot-provider/server/src/generate_once.ts; \
    /opt/viceclips-venv/bin/python -c 'from importlib.metadata import version; assert version("yt-dlp-ejs") == "0.8.0"; print("yt-dlp-ejs " + version("yt-dlp-ejs"))'; \
    /opt/viceclips-venv/bin/python -c 'import certifi, cffi, curl_cffi, pycparser; print("curl_cffi " + curl_cffi.__version__)'; \
    /opt/viceclips-venv/bin/yt-dlp --list-impersonate-targets | grep -qi 'firefox'; \
    /opt/viceclips-venv/bin/yt-dlp --list-extractors | grep -qi 'youtube'; \
    /opt/viceclips-venv/bin/yt-dlp --list-extractors | grep -qi 'tiktok'; \
    /opt/viceclips-tools/deno --version | head -n 1 | grep -q '^deno 2'; \
    ffmpeg -version | head -n 1; \
    ffprobe -version | head -n 1

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
EXPOSE 10000
CMD ["xvfb-run", "-a", "-s", "-screen 0 1280x800x24", "npm", "start"]
