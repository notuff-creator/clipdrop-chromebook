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


## Always-on shared Windows host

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

## Smart Highlights beta

The current Smart Highlights feature is a **visual scene-activity scanner**, not a semantic highlight AI model. The customer selects a completed video, chooses how many moments to suggest and a target clip length, then the hosted control plane queues a task for the paired Windows worker.

The Windows worker temporarily downloads the source from the protected worker endpoint, uses FFmpeg scene-change detection, and sends timestamps back to the backend. The backend ranks candidate windows by nearby scene-change density, avoids heavily overlapping suggestions, and displays the ranges with a visual-activity score. Customers can open a suggested range in Clip Studio.

This beta does **not** yet understand dialogue, jokes, emotion, game events, speaker identity, or story context. The score is not a virality prediction. Full semantic selection needs a transcription model plus video/audio understanding and must be validated against real creator footage.

## Local clip rendering

Clip render requests are now queued to the same Windows worker. The worker downloads the source through the authenticated worker endpoint and renders locally with FFmpeg. Current export controls include:

- Vertical 9:16, square 1:1, and landscape 16:9 output.
- Fill-frame crop or fit-with-letterboxing.
- Optional static brand text overlay and text colour.
- Optional loudness normalization.
- MP4 output, then upload of the finished clip to the workspace for preview and download.

The optional text overlay is a single static layer, not animated captions or word-level subtitles.

## Brand Kit and Social Studio

The Brand Kit saves a channel name, tagline, default overlay and text colour in the current browser. The saved overlay and colour can be applied to new local renders.

Social Studio creates editable titles, descriptions and hashtags for TikTok, YouTube Shorts and Instagram Reels. Its Hook Lab offers three editable opening-line drafts. These are local writing templates, not generative AI. Publishing, social account OAuth, scheduling and platform analytics are not connected yet.

## Clip Vault and Platform Packs

The creator workflow add-on adds:

- **Saved Moments:** bookmark timestamp ranges suggested by Smart Highlights. Moment bookmarks are stored in the current browser's local storage.
- **Quick Render:** send one suggested moment directly to the existing Windows-host FFmpeg renderer without manually entering the in/out points in Clip Studio.
- **One Moment, Every Format:** select saved moments and create 9:16 vertical, 1:1 square, and 16:9 widescreen versions in one batch. Batch jobs are submitted sequentially because the current Windows host processes one task at a time.
- **Recent Exports:** preview and download completed render jobs from the current browser workspace while the backend still retains them.
- **Export Recipes:** save and reuse aspect ratio, framing, audio normalization, and Brand Kit overlay defaults in the current browser.

The Clip Vault is a workflow enhancement over the existing render API. It does not add a new AI model. Saved moments, export history, and recipes are browser-local and are not yet synced between devices or isolated by customer account. Rendered files still use the existing temporary backend storage and can disappear after cleanup or a service restart.

## AI Studio: Speech, semantic highlights and captions

AI Studio adds a speech-aware workflow to the existing Windows worker:

1. The Windows helper downloads the selected source from the protected worker endpoint.
2. FFmpeg extracts mono 16 kHz FLAC audio in three-minute chunks.
3. The helper sends each audio chunk to the hosted backend over its authenticated worker channel.
4. The backend sends those audio chunks to Groq Whisper Large V3 Turbo and stores word-level timestamps.
5. AI Studio can send the timestamped transcript to Groq GPT-OSS 20B to select distinct moments based on the spoken content, custom instructions and content category.
6. A customer can render a selected range with synchronized karaoke, bold or clean captions. The backend creates an ASS subtitle track; the Windows helper burns it into the video with FFmpeg.
7. Captions and voice transcript text can be reviewed in AI Studio. Transcript exports are available as text.

### Required AI configuration

Set `VICECLIPS_GROQ_API_KEY` in the hosting service's environment settings (Render for the current private control plane). Do not put the key in GitHub or browser JavaScript. Redeploy after setting it. The AI Studio status panel checks whether the backend has the key.

Groq receives the extracted audio for speech recognition and the transcript text for highlight selection. These provider calls can incur usage charges and are subject to the provider's file, model, account and rate limits. The current worker sends at most 22 MB per audio chunk and splits source audio every three minutes. A source with no usable audio track cannot be transcribed. Groq also receives up to three sampled JPEG frames when AI Reframe is enabled, the supplied moment description when AI social copy is requested, and narration text when translation or speech generation is requested. Generated speech is returned to the browser and, when selected for rendering, uploaded temporarily to ViceClips as a WAV asset.

### AI Studio controls

- Select a source video and spoken language, then generate a word-timestamped transcript.
- Ask AI to find highlights for gaming, podcasts, livestreams, sports, tutorials or general videos.
- Add instructions such as "Find the funniest reactions" or "Keep full setup and payoff; avoid long introductions."
- Review AI-selected clip times, scores and reasons; save strong moments to Clip Vault.
- Render with karaoke word progression, bold captions or clean subtitle styling.
- Use sampled-frame AI Reframe to ask the vision model for two or three subject positions, then interpolate the crop between those samples. A manual left-to-right focus slider remains as fallback. This is sampled reframing, not continuous face/object tracking.
- Choose a second video already imported into ViceClips as a B-roll source, set its source time and the overlay's position/length in the clip, and render it as a picture-in-picture insert. This uses customer-provided footage; it does not search for licensed stock or generate footage.
- Generate voiceovers in English or Saudi Arabic, optionally translate a short script, preview the WAV segment(s), and download them. Text is split into short requests to respect the speech model's input limit.
- Use Social Studio's Content Calendar to store planned captions, target platforms and scheduled dates in this browser; copy captions and manually mark entries published.

The AI highlight model currently analyzes transcript context. It does not yet inspect every video frame, verify game events visually, identify speakers, or predict actual platform virality. The existing Smart Highlights scanner remains a separate visual-scene-change beta. AI Reframe samples a small number of frames rather than tracking every frame. B-roll is an imported user video, not AI-generated/stock footage. Generated voiceover WAV segments can now be saved temporarily as audio assets, selected as an additional timeline track, positioned at a chosen clip timestamp and mixed with the source audio by FFmpeg. The source audio is lowered during the mix; the voiceover is not automatically translated from the video's original speech unless the customer selects the text-translation option. The Content Calendar is a local planner, not an automatic publisher.

### Updating the Windows worker

After deploying a version that changes `public/Start-ViceClips-Worker.ps1`, download the updated Windows helper from the owner setup panel and run it once on the same Windows account. The installed Scheduled Task runs a copy under the user's AppData folder; updating the website alone does not replace that already-installed script. The existing DPAPI worker token should be reused when the helper is pointed at the same ViceClips backend.

## SaaS database foundation

`database/schema.sql` defines PostgreSQL tables for users, workspaces, membership roles, sessions, projects, assets, jobs, brand kits, subscriptions, credit balances and ledger entries, OAuth connections, scheduled posts and audit events.

This is the schema foundation, not a completed account/billing rollout. The current Express app still uses invite-code sessions, in-memory job maps and temporary media storage. The schema is not yet connected to the request handlers. Real customer accounts, tenant isolation, persistent job recovery, permanent object storage, Stripe checkout/webhooks and social OAuth publishing must be integrated and tested before taking public subscriptions.

The Content Calendar is a browser-local checklist, not an automatic publisher. Direct publishing and analytics require separate approved OAuth applications, platform review/permissions and encrypted token storage.

## Limitations

- Semantic AI highlight selection is transcript-based; full multimodal video understanding, automatic gameplay-event verification and speaker identity tracking are not implemented.
- AI Reframe uses a few sampled frames; it is not continuous face/object tracking.
- Customer-provided B-roll picture-in-picture is supported; licensed stock-footage search and AI-generated B-roll are not implemented.
- Voiceovers can be generated as separate English or Saudi Arabic WAV segments; the editor does not yet mix those generated segments into the final clip audio track.
- The Content Calendar is local planning only. Social OAuth, automatic publishing and platform analytics are not implemented.
- A full multi-track timeline editor with draggable video, B-roll, music, voiceover and caption layers is still future work.
- Jobs, queue state, source files and finished clips remain in temporary server storage and in-memory maps. They are not durable across a backend restart; this is not yet production-ready multi-tenant SaaS storage.
- The current access-code workspace is shared. It is not yet separate customer accounts with tenant isolation, billing, metered credits or per-user quotas.
- The owner Windows PC must remain powered on, signed in and connected to the internet. Only one worker processes its tasks at a time.
- Some public URLs can fail because a platform changes its extractor or requires sign-in, cookies, DRM, a subscription, or blocks the worker's network. The app does not bypass DRM or platform access controls.
- Use only videos you own or are authorized to download, analyze, edit and publish. A rights checkbox or creator credit does not create permission.
- The Render Blueprint uses a low-cost test configuration. Upgrade and load-test hosting, storage and worker capacity before charging customers.

## Current customer workflow

1. Sign in to the ViceClips customer workspace.
2. Import a supported video URL or upload an MP4, WebM or MKV file.
3. Open **Smart Highlights**, choose the source, number of suggestions and target duration, then confirm rights and start the visual scan.
4. Review candidate timestamps and select **Open in editor**.
5. In **Clip Studio**, adjust the in/out points, select an aspect ratio and framing, optionally apply a brand text overlay and normalize audio.
6. Render the clip on the connected Windows PC, then preview and download it.
7. Use **Brand Kit** to save your channel identity and **Social Studio** to prepare copy for manual publishing.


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
