# Third-party notices

## Legacy Tyrrrz YoutubeDownloader Core archive

- Project: https://github.com/Tyrrrz/YoutubeDownloader
- Legacy source remains in `vendor/Tyrrrz/YoutubeDownloader.Core/` with its MIT license at [vendor/Tyrrrz/LICENSE.txt](vendor/Tyrrrz/LICENSE.txt).
- This source archive is **not built into the production container and is not called by the ViceClips server**. All supported media URLs now use yt-dlp.
- The archived bridge references `YoutubeExplode` 6.6.3, `YoutubeExplode.Converter` 6.6.3, `Gress` 2.2.0 and `PowerKit` 2.5.0; these dependencies are not installed in the production image.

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


## Grab for Fenn downloader workflow

- Project: https://github.com/lucaslapos8-cloud/fenn-grab
- Original author: Lujlap
- License: MIT
- The ViceClips helper in `grab-downloader.js` adapts Grab's yt-dlp command construction, format-aware video/audio selection, progress-template parsing, post-processing stages and final-output-path tracking. Fenn's Windows-only UI, installer and local-browser cookie integration are not used by the hosted ViceClips service.

MIT License

Copyright (c) 2026 Lujlap

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
