# Third-party notices

## yt-dlp

- Package: `yt-dlp` 2026.11.23 (official PyPI wheel)
- Source: https://github.com/yt-dlp/yt-dlp
- License: Unlicense
- PyPI artifact: https://pypi.org/project/yt-dlp/2026.11.23/
- The production image installs the Python wheel rather than the PyInstaller `yt-dlp_linux` executable, avoiding the executable bundle's additional GPL-licensed components.

## yt-dlp-ejs

- Package: `yt-dlp-ejs` 0.8.0
- Source: https://github.com/yt-dlp/ejs
- License: Unlicense, with `meriyah` (ISC) and `astring` (MIT) components in the prebuilt wheel.
- PyPI artifact: https://pypi.org/project/yt-dlp-ejs/0.8.0/

The Docker build pins both wheel versions and verifies their SHA-256 hashes before installation. The exact package versions and hashes are recorded in `Dockerfile`.

## Important media rights notice

The licenses above apply to the downloader software only. They do not place YouTube, TikTok or any other platform's videos in the public domain, and they do not grant permission to copy, download, edit, distribute or monetize media. ViceClips is intended for public content that the user owns or is authorized to process, and it does not implement login, DRM, paywall or access-control bypasses.
