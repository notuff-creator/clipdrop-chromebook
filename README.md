# ViceClips — Private Creator Studio

The ClipDrop Chromebook project has been repurposed as ViceClips. This repository contains the private ChromeOS/PWA edition and its Linux media backend. It is a developer workspace, not the customer release.

## What is in this repository

- A graphite / iOS-inspired ViceClips dashboard that installs as a ChromeOS PWA.
- URL import for supported, public media pages.
- A browser-side queue with status and recent-download history.
- Video quality and audio/video output choices.
- A manual vertical clip maker for video sources downloaded through the app.
- A private backend token for downloader and clip-rendering API routes.
- A Docker deployment for Node.js, yt-dlp, Deno, FFmpeg and FFprobe.

## Architecture

The Chromebook runs the website. The Linux Docker service performs media downloads and FFmpeg rendering. No Chromebook terminal, Linux mode, Node.js, yt-dlp or FFmpeg installation is required.

## Deploy

1. Rename this GitHub repository to viceclips-private-chromebook in Settings → General → Repository name.
2. Change repository visibility to Private in Settings → General → Danger Zone → Change visibility. The repository is currently public; do this before adding any private notes or secrets.
3. In Render, choose New → Blueprint, connect this repository, and apply render.yaml.
4. Wait for the Docker deployment. The service health endpoint is /api/health.
5. In Render → Environment, copy VICECLIPS_PRIVATE_ACCESS_TOKEN. Never commit it to GitHub.
6. Open the HTTPS Render URL in ChromeOS Chrome. Open Settings in ViceClips, paste the token, and connect.
7. Install ViceClips from Chrome's Install app control or menu.

The Render Blueprint selects a paid Starter instance because video processing needs an always-on server with adequate CPU and memory. Review Render's current pricing before deploying.

## Use

1. Open Import & Download, paste a public video URL, and confirm you have the required rights.
2. Select video/audio output and quality, then add it to the queue.
3. Start the queue and wait for the item to complete.
4. Download the source file or open Clip Studio.
5. Choose a source, enter a start and end time, and render a vertical 9:16 MP4.
6. Download the rendered clip.

## Limitations

- This private starter includes manual trim and vertical rendering, not automated AI highlight detection, transcript-based clip ranking, auto-captioning, or full multi-track editing.
- Downloads support only public media that is accessible without login, cookies, DRM, paywalls, or access-control bypasses. Supported platforms and their terms can change.
- A rights checkbox records your confirmation; it does not prove or create permission.
- Jobs and files are held in temporary server storage and are cleared after the retention window or a restart.
- The backend token protects API endpoints; it is not a complete user-account system. Keep the repository private and do not share the service URL or token.
- A live Render deployment and real YouTube extraction must be tested after deployment. Automated tests do not guarantee all source URLs will work.

## Local checks

Node.js 20+ is required.

- npm install
- npm test
- npm run check
- npm start

The container installs the media binaries itself; do not install them on the Chromebook.
