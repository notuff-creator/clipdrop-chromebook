# ViceClips — Private Creator Studio

The ClipDrop Chromebook project has been repurposed as ViceClips. This repository contains the private ChromeOS/PWA edition and its Linux media backend. It is a developer workspace, not the customer release.

## What is in this repository

- A graphite / iOS-inspired ViceClips dashboard that installs as a ChromeOS PWA.
- URL import for supported, public media pages.
- A browser-side queue with status and recent-download history.
- Video quality and audio/video output choices.
- A manual vertical clip maker for video sources downloaded through the app.
- A private Render backend key exchanged once for a signed, secure, HttpOnly remembered-device session.
- A Docker deployment for Node.js, yt-dlp, yt-dlp-ejs, Deno, FFmpeg and FFprobe.
- YouTube, TikTok, Twitch, Kick and other supported public sources through one yt-dlp extraction pipeline; no downloader API key is required.

## Architecture

The Chromebook runs the website. The Render Docker service performs all media extraction with yt-dlp and uses FFmpeg for stream merging and vertical rendering. Deno and yt-dlp-ejs are installed alongside yt-dlp to support YouTube's JavaScript challenge workflow. No Chromebook terminal, Linux mode, Node.js, .NET, yt-dlp or FFmpeg installation is required on the Chromebook.

## Deploy

1. Rename this GitHub repository to viceclips-private-chromebook in Settings → General → Repository name.
2. Change repository visibility to Private in Settings → General → Danger Zone → Change visibility. The repository is currently public; do this before adding any private notes or secrets.
3. In Render, choose New → Blueprint, connect this repository, and apply render.yaml.
4. Wait for the Docker deployment. The service health endpoint is /api/health.
5. Keep the generated `VICECLIPS_PRIVATE_ACCESS_TOKEN` private. Never share it with your friend or commit it to GitHub.
6. In Render → Environment, set `VICECLIPS_GUEST_ACCESS_CODE` to a strong, random code with at least 12 characters, then save and redeploy. This is the only code your invited friend needs.
7. Open the HTTPS Render URL in ChromeOS Chrome. Enter the invite code on the welcome screen and leave **Remember this device for 30 days** checked. The browser receives a signed, Secure, HttpOnly session cookie; the Render key is never sent to the browser.
8. Install ViceClips from Chrome's Install app control or menu.

The Render Blueprint currently uses the Free plan for an initial deployment test. Free instances can sleep and have constrained CPU and memory; this is not a production plan for a paid customer service. Upgrade the instance and load-test it before inviting customers.

## Use

1. Open Import & Download, paste a public video URL, and confirm you have the required rights.
2. Select video/audio output and quality, then add it to the queue.
3. Start the queue and wait for the item to complete.
4. Download the source file or open Clip Studio.
5. Choose a source, enter a start and end time, and render a vertical 9:16 MP4.
6. Download the rendered clip.

## Limitations

- This private starter includes manual trim and vertical rendering, not automated AI highlight detection, transcript-based clip ranking, auto-captioning, or full multi-track editing.
- All supported sources use yt-dlp's public extractors. A source may still fail because of platform changes, login requirements, cookies, DRM, paywalls, geographic restrictions or server-side IP restrictions. Extractors and platform availability can change.
- See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for yt-dlp, yt-dlp-ejs and dependency notices. The old Tyrrrz bridge source is retained in the repository as a legacy archive only; it is not built into or used by the production container.
- Open-source licensing applies to the downloader software, not to videos. It does not grant permission to download, copy, edit or republish copyrighted content; use only media you own or are licensed to use.
- A rights checkbox records your confirmation; it does not prove or create permission.
- Jobs and files are held in temporary server storage and are cleared after the retention window or a restart.
- The invite code is for a small, trusted shared workspace. Everyone using it shares the same server queue and temporary job storage; browser-side history stays on each person's own browser. It is not separate customer accounts and does not provide per-user permissions, quotas or billing. Never share the Render private access token.
- Automated tests verify the downloader runtime, installed YouTube JavaScript support, extractor availability and app pipeline. They do not guarantee that a real URL will download: external platforms can still block the server or change their extraction requirements.

## Optional Piped YouTube backup

If the direct YouTube downloader is refused by the hosting IP, a download can optionally fall back to an official public Piped API instance. The user must tick the Piped backup checkbox for that queue item. ViceClips dynamically reads the instance list published by the Piped project and tries the documented unauthenticated `/streams/:videoId` endpoint. A selected public instance receives the YouTube video ID and may proxy media bytes; do not enable this for private or unlisted links. No Google account cookies are used. Public instances are volunteer-operated and can be unavailable, rate-limited, or return no compatible stream, so this is a best-effort fallback rather than a guaranteed service.

## YouTube extraction support

The Docker image includes the yt-dlp-compatible BgUtils PO-token plugin (2.0.2) and its Deno-based token generation script. For YouTube requests, ViceClips tries the documented `mweb`, `tv`, and `web_safari` player clients and configures the local script provider. This may resolve a missing-attestation or some bot-check failures, but cannot guarantee access when YouTube enforces an IP-based sign-in restriction. The app never stores Google account cookies or credentials.

## YouTube hosting limitation

The hosted service runs from a cloud-provider IP address. YouTube may reject anonymous requests from some hosting IPs with `LOGIN_REQUIRED` / “Sign in to confirm you're not a bot”, even when a video is public and yt-dlp, Deno, and FFmpeg are installed correctly. The downloader reports this as a hosting-side restriction. IPv4 preference is enabled, but it cannot remove YouTube's IP restriction. ViceClips does not accept Google cookies, use account credentials, rotate proxies, or bypass sign-in checks. When YouTube rejects the hosted IP, use a permitted direct media URL or import a video file you own or are authorized to process.

## Local checks

Node.js 20+ is required.

- npm install
- npm test
- npm run check
- npm start

The container installs the media binaries itself; do not install them on the Chromebook.

## Optional Invidious local-proxy backup

If Piped public instances are unavailable, the same opt-in backup can try the short list of public Invidious instances published by the Invidious project. ViceClips calls `/api/v1/videos/:id?local=1` so returned stream URLs are relayed by that instance. The downloaded media URL is required to use the same Invidious host; direct Google video hosts are rejected. Instance owners may log requests and IP addresses, and their reliability is not guaranteed. The fallback remains disabled unless the user explicitly enables the third-party backup checkbox.
