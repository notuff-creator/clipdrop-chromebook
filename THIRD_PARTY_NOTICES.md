# Third-party notices

## Tyrrrz YoutubeDownloader Core

- Project: https://github.com/Tyrrrz/YoutubeDownloader
- Component reused: `YoutubeDownloader.Core` source only; the Avalonia desktop UI is not included.
- Upstream license: MIT License, copyright (c) 2018-2026 Oleksii Holub.
- The upstream MIT license is included at [vendor/Tyrrrz/LICENSE.txt](vendor/Tyrrrz/LICENSE.txt).
- Upstream source is vendored under `vendor/Tyrrrz/YoutubeDownloader.Core/`.
- The original project's published desktop application is YouTube-only. ViceClips calls this Core for YouTube video jobs; other supported platforms continue through yt-dlp.
- NuGet dependencies used by the server bridge: `YoutubeExplode` 6.6.3, `YoutubeExplode.Converter` 6.6.3, `Gress` 2.2.0 and `PowerKit` 2.5.0. Versions are centrally pinned in `Directory.Packages.props`.
- The upstream Core's optional `Tagging/` metadata files are excluded from the server build because ViceClips only uses resolving and downloading. This avoids pulling the unused `TagLibSharp` LGPL component into the deployed bridge.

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

The Docker build pins the yt-dlp and yt-dlp-ejs wheels and verifies their SHA-256 hashes before installation. The yt-dlp runtime also includes curl-cffi 0.17.0 (MIT) with cffi 2.1.1 (MIT-0), pycparser 3.12 (BSD-3-Clause) and certifi 2026.10.19 (MPL-2.0), all installed from pinned wheels with SHA-256 verification. This provides browser TLS impersonation targets used by some yt-dlp extractors; it does not bypass account login, platform access controls, or server-side IP restrictions.

## Important media rights notice

The licenses above apply to the downloader software only. They do not place YouTube, TikTok or any other platform's videos in the public domain, and they do not grant permission to copy, download, edit, distribute or monetize media. ViceClips is intended for public content that the user owns or is authorized to process, and it does not implement login, DRM, paywall or access-control bypasses.
