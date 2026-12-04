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

The website and authenticated queue run on Render. By default, Render can perform downloads itself. For a download from a Windows network, an optional Windows helper polls the website over HTTPS, runs yt-dlp locally, and uploads the finished media back to the same job. The helper makes outbound HTTPS requests only; it does not open a listening port or expose the PC to inbound connections. The ChromeOS website still needs no terminal or local software.


## Optional Windows download helper

Use this when YouTube or another source blocks the Render server's network:

1. Open ViceClips on your Windows 10/11 64-bit PC and sign in.
2. In Clip Studio, select **My Windows PC** under **Download engine**, then choose **Connect Windows PC**.
3. Download the PowerShell helper shown in the pairing panel. The downloaded script is automatically pointed at the same ViceClips website you opened. The one-time code expires after five minutes. Download a fresh helper after switching between Render and Railway; it will ask you to pair with that host again.
4. Open PowerShell in the folder where the script was downloaded and run:
   `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\Start-ViceClips-Worker.ps1`
5. Enter the one-time pairing code. The helper downloads the official yt-dlp and Deno Windows executables plus an FFmpeg essentials build, stores them under your user profile, and starts polling for jobs.
6. Keep the helper window open while using the Windows PC engine. Completed files are uploaded to the ViceClips workspace and appear in the normal queue and Clip Studio.

The helper stores its worker token encrypted for the current Windows account using Windows DPAPI. It never receives the Render private access token and does not ask for Google cookies or account passwords. The helper is optional; selecting **ViceClips cloud server** keeps downloads on Render. A different local network may help when the cloud IP is blocked, but it cannot guarantee access if the source also blocks the Windows connection or requires sign-in. Use only media you own or are authorized to download and process. Uploading large files back to Render also uses your upload bandwidth and the workspace's temporary storage.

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

## Importing a video from Chromebook

When a hosting server cannot access a video URL (for example, YouTube returns `LOGIN_REQUIRED`), you can still use ViceClips without installing anything on ChromeOS:

1. Open ViceClips in Chrome and unlock your workspace.
2. In **Clip Studio**, find **Import a video file** under the URL downloader.
3. Select a video from the Chromebook Files app, or drag it onto the import area. MP4, WebM and MKV are supported, up to **1 GB per file**. ViceClips uploads in small resumable chunks so a single large request does not have to stay open for the entire file.
4. Confirm the rights checkbox, wait for the upload progress to finish, then edit the imported source in Clip Studio and render a vertical MP4.

For a video you own on YouTube, use YouTube Studio's own Download option first, then import that downloaded file. This is a dependable Chromebook file-upload workflow; it does not promise that every third-party video URL can be downloaded by a cloud server.

Uploaded files use the same temporary workspace storage and retention window as downloaded sources. They are removed after the retention window or a server restart; they are not permanent cloud storage.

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
