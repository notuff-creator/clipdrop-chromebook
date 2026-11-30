# ClipDrop — Chromebook PWA (Render deployment)

This is a browser-installable Chromebook app. The browser UI is a PWA; actual video processing runs on the hosted Node/Python/FFmpeg server. No terminal is needed on the Chromebook.

## Deploy without Replit or a Chromebook terminal

This package is configured for **Render Free Web Service** and requires a GitHub repository as the source. Render currently supports free Docker web services, but free instances spin down after 15 minutes of inactivity and can take about a minute to wake. Free services can restart and do not have persistent disks; this app therefore keeps download files only temporarily in the container's temp directory.

### A. Upload the project to GitHub using Chrome

1. Download and extract `clipdrop-render-chromebook.zip` on the Chromebook using the Files app.
2. Open https://github.com and sign in or create an account.
3. Create a new repository. Give it a name such as `clipdrop-chromebook`. For easiest setup, make it **Public**; do not upload private keys or personal files.
4. Open the new repository and choose **Add file → Upload files**.
5. Upload the contents of the extracted project folder to the repository root. The root must show `Dockerfile`, `server.js`, `package.json`, `requirements.txt`, `render.yaml`, `.dockerignore`, and the `public` folder. Commit the upload.

If the browser file picker does not let you upload a folder, upload the root files first, then open **Add file → Upload files** again while inside the repo and upload all files inside the `public` folder into a new `public` folder (GitHub creates the folder based on uploaded paths only if you use the web editor / folder drag-drop). Verify that `public/index.html`, `public/manifest.webmanifest`, `public/service-worker.js`, and `public/icons/` exist in the repo before deploying.

### B. Deploy on Render

1. Open https://render.com and sign in.
2. Connect the GitHub account that contains your project.
3. In the Render dashboard choose **New → Web Service** and select the `clipdrop-chromebook` repository.
4. Choose **Docker** as the runtime/environment and **Free** as the instance type. The `Dockerfile` installs Node.js, Python, FFmpeg, and yt-dlp dependencies.
5. Create the Web Service and wait for its first deployment to finish.
6. Open the `onrender.com` URL Render gives you. Confirm the ClipDrop home screen appears and `/api/health` returns `{"ok":true,"service":"ClipDrop"}`.

You can also use the included `render.yaml` with Render Blueprint if the dashboard offers that workflow, but the manual Web Service setup above is the direct route.

### C. Install it as a Chromebook app

1. Open the deployed `https://...onrender.com` link in Chrome.
2. Use the install icon in the address bar if Chrome shows it, or open the three-dot menu.
3. Choose **Cast, save, and share → Install page as app** (menu wording can vary).
4. Confirm Install. ClipDrop should appear in the Chromebook Launcher.

A school-managed Chromebook may block app installation. You can still use the website in a normal Chrome tab if access is allowed.

## What is included

- Installable PWA manifest and custom 192/512 px icons.
- Offline cache for the app shell; downloads require an active internet connection and the server to be awake.
- Public video pages supported by the installed yt-dlp version and direct HTTP/HTTPS media URLs.
- Quality choices up to 1080p, 720p, 480p, and 360p when offered by the source.
- MP3 extraction when a source is supported and FFmpeg is available.
- Download progress, maximum three concurrent jobs, 2 GB per-file limit, temporary file expiry after 30 minutes.

## Important limits

- This does not download literally every video. It does not bypass DRM, private videos, paywalls, login restrictions, or platform access controls. Download only videos you own or have permission to save, and follow the source platform's terms.
- The app has not been deployed to your Render account from this package. You must complete the browser steps above; I cannot sign in or publish into your accounts for you.
- Render Free is intended for testing/hobby projects, not production. It sleeps after 15 minutes idle, can restart, and lacks persistent disks. Completed temporary files can disappear on restart or sleep. One free service uses the included free instance-hour allowance; usage limits may change.
- Video downloads use compute and outbound bandwidth. Large or frequent downloads may hit platform usage limits. Review current pricing and terms before public use.
- This is a personal-use starter. Do not expose it publicly without adding user authentication, per-user rate limits, stronger outbound network protections, storage quotas, and abuse monitoring.

## Local development (optional; not required for Chromebook use)

Node.js 20+, Python 3, and FFmpeg are needed. Run `npm install`, `python3 -m pip install -r requirements.txt`, then `npm start`.
