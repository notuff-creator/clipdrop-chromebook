FROM node:22-bookworm-slim AS youtube-build
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates bash libicu72 \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh \
    && bash /tmp/dotnet-install.sh --version 11.0.100 --install-dir /usr/share/dotnet --no-path \
    && rm -f /tmp/dotnet-install.sh
ENV DOTNET_ROOT=/usr/share/dotnet
ENV PATH="/usr/share/dotnet:$PATH"
WORKDIR /src
COPY Directory.Build.props Directory.Packages.props ./
COPY vendor/Tyrrrz/YoutubeDownloader.Core ./vendor/Tyrrrz/YoutubeDownloader.Core
COPY DownloaderBridge ./DownloaderBridge
RUN dotnet publish DownloaderBridge/DownloaderBridge.csproj --configuration Release --output /out --no-self-contained

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PYTHONUNBUFFERED=1 \
    DOTNET_ROOT=/usr/share/dotnet \
    DOTNET_PATH=/usr/share/dotnet/dotnet \
    YOUTUBE_DOWNLOADER_DLL=/opt/viceclips-youtube/DownloaderBridge.dll \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    YTDLP_PATH=/opt/viceclips-venv/bin/yt-dlp \
    PATH="/opt/viceclips-venv/bin:/opt/viceclips-tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl unzip ffmpeg python3 python3-venv libicu72 \
    && rm -rf /var/lib/apt/lists/*

# Copy only the .NET host and shared runtime, not the full SDK.
COPY --from=youtube-build /usr/share/dotnet/dotnet /usr/share/dotnet/dotnet
COPY --from=youtube-build /usr/share/dotnet/host/fxr /usr/share/dotnet/host/fxr
COPY --from=youtube-build /usr/share/dotnet/shared/Microsoft.NETCore.App /usr/share/dotnet/shared/Microsoft.NETCore.App
COPY --from=youtube-build /out /opt/viceclips-youtube

# yt-dlp Python wheel is Unlicense; yt-dlp-ejs is Unlicense with MIT/ISC bundled components.
# Verify pinned wheel hashes before installing; Deno is pinned separately below.
RUN set -eux; \
    python3 -m venv /opt/viceclips-venv; \
    mkdir -p /opt/viceclips-tools /tmp/viceclips-wheels; \
    /opt/viceclips-venv/bin/pip download --no-deps --only-binary=:all: --dest /tmp/viceclips-wheels \
      yt-dlp==2026.11.23 yt-dlp-ejs==0.8.0 curl-cffi==0.17.0 cffi==2.1.1 \
      pycparser==3.12 certifi==2026.10.19; \
    printf '%s  %s\n' 'e9188e0c559905f7ee05acc1ba0b6fb3f310e7565bf6dea5f62b5300e0775e35' '/tmp/viceclips-wheels/yt_dlp-2026.11.23-py3-none-any.whl' | sha256sum -c -; \
    printf '%s  %s\n' '79300e5fca7f937a1eeede11f0456862c1b41107ce1d726871e0207424f4bdb4' '/tmp/viceclips-wheels/yt_dlp_ejs-0.8.0-py3-none-any.whl' | sha256sum -c -; \
    printf '%s  %s\n' 'af0782d5e340b65fd76701630f0284a8f8243d77df5f2637efd09a4b009f4e24' '/tmp/viceclips-wheels/curl_cffi-0.17.0-cp310-abi3-manylinux2014_x86_64.manylinux_2_17_x86_64.whl' | sha256sum -c -; \
    printf '%s  %s\n' '34e261f78cb6ceaaa36f42f2613f4380d94d9c759a9c73c769ee6e0247364632' '/tmp/viceclips-wheels/cffi-2.1.1-cp311-cp311-manylinux2014_x86_64.manylinux_2_17_x86_64.whl' | sha256sum -c -; \
    printf '%s  %s\n' 'a076f3f489b39b43ed13563a1dafe42447445bec2e294154ec5c57fcdda4c85e' '/tmp/viceclips-wheels/pycparser-3.12-py3-none-any.whl' | sha256sum -c -; \
    printf '%s  %s\n' '42d35340cc5b9ba78e818ddbff0c5b1c2b779de448a340fd1b989f5fa8670e1b' '/tmp/viceclips-wheels/certifi-2026.10.19-py3-none-any.whl' | sha256sum -c -; \
    /opt/viceclips-venv/bin/pip install --no-deps /tmp/viceclips-wheels/*.whl; \
    rm -rf /tmp/viceclips-wheels; \
    curl -fsSL https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip -o /tmp/deno.zip; \
    printf '%s  %s\n' 'e890975bc2549807bbcc0b584ffafda72cc7c93349dd99c80483dd784f6c4609' '/tmp/deno.zip' | sha256sum -c -; \
    unzip -q /tmp/deno.zip -d /tmp/deno-unpack; \
    install -m 755 /tmp/deno-unpack/deno /opt/viceclips-tools/deno; \
    rm -rf /tmp/deno.zip /tmp/deno-unpack; \
    /opt/viceclips-venv/bin/yt-dlp --version | grep -Fx '2026.11.23'; \
    /opt/viceclips-venv/bin/python -c 'import certifi, cffi, curl_cffi, pycparser; print("curl_cffi " + curl_cffi.__version__)'; \
    /opt/viceclips-venv/bin/yt-dlp --list-impersonate-targets | grep -qi 'firefox'; \
    /opt/viceclips-venv/bin/yt-dlp --list-extractors | grep -qi 'youtube'; \
    /opt/viceclips-venv/bin/yt-dlp --list-extractors | grep -qi 'tiktok'; \
    /opt/viceclips-tools/deno --version | head -n 1 | grep -q '^deno 2'; \
    /usr/share/dotnet/dotnet --list-runtimes | grep -q 'Microsoft.NETCore.App 11'; \
    test -s /opt/viceclips-youtube/DownloaderBridge.dll; \
    ffmpeg -version | head -n 1; \
    ffprobe -version | head -n 1

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
EXPOSE 10000
CMD ["npm", "start"]
