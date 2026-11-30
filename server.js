const express = require("express");
const path = require("path");
const os = require("os");
const fs = require("fs");
const fsp = require("fs/promises");
const { spawn } = require("child_process");
const dns = require("dns").promises;
const net = require("net");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = path.join(os.tmpdir(), "clipdrop-jobs");
const jobs = new Map();
const MAX_ACTIVE = 3;
const MAX_SIZE = "2G";
const TTL_MS = 30 * 60 * 1000;

app.use(express.json({ limit: "16kb" }));
app.use(express.static(path.join(__dirname, "public")));

function isPrivateIPv4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return p[0] === 10 || p[0] === 127 || p[0] === 0 ||
    (p[0] === 169 && p[1] === 254) ||
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) ||
    (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
    p[0] >= 224;
}
function isPrivateIPv6(ip) {
  const x = ip.toLowerCase();
  return x === "::1" || x === "::" || x.startsWith("fc") ||
    x.startsWith("fd") || x.startsWith("fe80:") || x.startsWith("::ffff:127.");
}
async function validateUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("Enter a valid video URL."); }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("Only HTTP and HTTPS links are supported.");
  if (u.username || u.password) throw new Error("URLs containing login credentials are not supported.");
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error("Local network addresses are not allowed.");
  }
  if (net.isIP(host)) {
    if ((net.isIPv4(host) && isPrivateIPv4(host)) || (net.isIPv6(host) && isPrivateIPv6(host))) {
      throw new Error("Private network addresses are not allowed.");
    }
  } else {
    let records;
    try { records = await dns.lookup(host, { all: true }); }
    catch { throw new Error("The URL host could not be resolved."); }
    if (!records.length || records.some(r =>
      (net.isIPv4(r.address) && isPrivateIPv4(r.address)) ||
      (net.isIPv6(r.address) && isPrivateIPv6(r.address)))) {
      throw new Error("This host is not available for public downloads.");
    }
  }
  return u.toString();
}
function publicJob(job) {
  return { id: job.id, status: job.status, progress: job.progress,
    title: job.title, message: job.message, error: job.error || null,
    filename: job.filename || null };
}
function activeCount() {
  return [...jobs.values()].filter(j => j.status === "processing").length;
}
async function cleanup() {
  await fsp.mkdir(ROOT, { recursive: true });
  for (const [id, job] of jobs) {
    if (Date.now() - job.createdAt > TTL_MS && job.status !== "processing") {
      await fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
      jobs.delete(id);
    }
  }
}
setInterval(cleanup, 5 * 60 * 1000).unref();

app.post("/api/download", async (req, res) => {
  try {
    const url = await validateUrl(String(req.body.url || "").trim());
    const quality = String(req.body.quality || "best");
    const audioOnly = Boolean(req.body.audioOnly);
    const allowed = ["best", "1080", "720", "480", "360"];
    if (!allowed.includes(quality)) return res.status(400).json({ error: "Invalid quality selection." });
    if (activeCount() >= MAX_ACTIVE) return res.status(429).json({ error: "The server is busy. Try again in a moment." });

    const id = crypto.randomUUID();
    const dir = path.join(ROOT, id);
    await fsp.mkdir(dir, { recursive: true });
    const output = path.join(dir, "%(title).150B [%(id)s].%(ext)s");
    const args = [
      "-m", "yt_dlp", "--no-playlist", "--newline", "--progress",
      "--max-filesize", MAX_SIZE, "--socket-timeout", "20",
      "--restrict-filenames", "--output", output
    ];
    if (audioOnly) {
      args.push("-x", "--audio-format", "mp3", "--audio-quality", "0");
    } else {
      const formats = {
        best: "bestvideo*+bestaudio/best",
        "1080": "bestvideo[height<=1080]+bestaudio/best[height<=1080]",
        "720": "bestvideo[height<=720]+bestaudio/best[height<=720]",
        "480": "bestvideo[height<=480]+bestaudio/best[height<=480]",
        "360": "bestvideo[height<=360]+bestaudio/best[height<=360]"
      };
      args.push("-f", formats[quality], "--merge-output-format", "mp4");
    }
    args.push(url);

    const job = { id, dir, createdAt: Date.now(), status: "processing",
      progress: 0, title: "Preparing download", message: "Starting downloader" };
    jobs.set(id, job);
    const child = spawn("python3", args, { cwd: dir });
    job.child = child;
    let stderr = "";
    const parseLine = line => {
      const pct = line.match(/(\d+(?:\.\d+)?)%/);
      if (pct) job.progress = Math.min(99, Math.max(job.progress, Number(pct[1])));
      const dest = line.match(/Destination:\s*(.+)$/);
      if (dest) job.title = path.basename(dest[1]);
      if (/^\[download\]/.test(line)) job.message = line.replace(/^\[download\]\s*/, "").slice(0, 180);
    };
    let buffer = "";
    child.stdout.on("data", chunk => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      lines.forEach(parseLine);
    });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-6000); });
    child.on("error", err => {
      job.status = "failed";
      job.error = "Could not start the downloader. Check that Python and yt-dlp are installed.";
      job.message = err.message;
    });
    child.on("close", async code => {
      if (job.status === "failed") return;
      if (code !== 0) {
        job.status = "failed";
        job.error = stderr.includes("Unsupported URL")
          ? "This source is not supported. Try a direct video file URL or another supported public source."
          : (stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300) || "Download failed.");
        return;
      }
      const entries = await fsp.readdir(dir).catch(() => []);
      const candidates = entries.filter(name => !name.endsWith(".part") && !name.endsWith(".ytdl"));
      if (!candidates.length) {
        job.status = "failed"; job.error = "The download finished but no output file was found."; return;
      }
      const full = path.join(dir, candidates[0]);
      const stat = await fsp.stat(full);
      if (!stat.isFile() || stat.size === 0) {
        job.status = "failed"; job.error = "The downloaded file is empty."; return;
      }
      job.filePath = full;
      job.filename = path.basename(full);
      job.progress = 100;
      job.status = "completed";
      job.message = "Ready to download";
    });
    res.json({ id });
  } catch (e) {
    res.status(400).json({ error: e.message || "Unable to process this URL." });
  }
});

app.get("/api/status/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Download job not found or expired." });
  res.json(publicJob(job));
});
app.get("/api/file/:id", async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== "completed" || !job.filePath) {
    return res.status(404).send("File is not ready or has expired.");
  }
  res.download(job.filePath, job.filename);
});
app.get("/api/health", (_req, res) => res.json({ ok: true }));

app.listen(PORT, "0.0.0.0", () => console.log(`ClipDrop running on port ${PORT}`));
