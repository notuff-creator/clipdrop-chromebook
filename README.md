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

The website and queue run on Render. One owner-controlled Windows PC is the central download host: it polls the website over HTTPS, runs yt-dlp locally, and uploads finished media back to the shared job. Every visitor automatically uses this same host. Visitors on Chromebooks or other devices do not install, pair, or activate anything. The Windows helper makes outbound HTTPS requests only; it does not open a listening port or expose the PC to inbound connections.


## Optional Windows download helper

Install this once on the single Windows PC that will act as the website's always-on shared download host:

1. On that Windows 10/11 64-bit PC, sign in to ViceClips as the owner and open **Clip Studio → Owner setup · connect the central Windows PC**.
2. Choose **Generate host pairing code**, then download the Windows host installer. The script is automatically configured for the exact ViceClips website you opened. The one-time code expires after five minutes.
3. On the Windows PC, open PowerShell in the download folder and run:
   `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\Start-ViceClips-Worker.ps1`
4. Enter the pairing code once. The setup downloads yt-dlp, Deno, FFmpeg and FFprobe into your user profile, stores the worker credential with Windows DPAPI, and registers a hidden Windows Scheduled Task.
5. The Scheduled Task starts automatically whenever this Windows account signs in, retries after failures, and reconnects to ViceClips. You can close the setup PowerShell window. Keep the Windows account signed in (you can lock the screen); after a full reboot, sign in once so the task starts.
6. Keep this PC powered on, connected to the internet, and set Windows sleep to **Never**. If this PC is shut down, signed out, asleep, or offline, shared downloads pause until it is available again.

After the owner sets this up, visitors simply open the website and sign in. Every download is routed to the same shared Windows host; no Chromebook or customer-side installer is needed.

The helper stores its worker token encrypted for the current Windows account using Windows DPAPI. The hosting backend validates it against a separate persistent environment secret, so a website redeploy does not force the Windows PC to pair again. It never receives the Render private access token and does not ask for Google cookies or account passwords. A home or office network may have different source access from a cloud IP, but it cannot guarantee access if a platform blocks that network or requires sign-in. Use only media you own or are authorized to download and process. Uploading large files back to Render also uses your upload bandwidth and the workspace's temporary storage.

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
- Jobs and files are held in temporary server storage and are cleared after the retention window or a restart. The Windows host can reconnect after a restart, but an in-progress job may still need to be submitted again.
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
