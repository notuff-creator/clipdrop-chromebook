'use strict';

const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs');
const fsp = require('fs/promises');
const { spawn } = require('child_process');
const dns = require('dns').promises;
const net = require('net');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const { QUALITY, buildYtDlpArgs, cleanError, createProgressParser, readFinalPath } = require('./grab-downloader');

const app = express();
const PORT = Number(process.env.PORT) || 10000;
const ROOT = path.join(os.tmpdir(), 'viceclips-jobs');
const jobs = new Map();
const clips = new Map();
const downloadTickets = new Map();
const windowsWorkers = new Map();
const workerPairCodes = new Map();
const uploadSessions = new Map();
const workerPairAttempts = new Map();
const queue = [];
const MAX_ACTIVE = 1;
const MAX_BYTES = Number(process.env.VICECLIPS_MAX_UPLOAD_BYTES) || (1024 * 1024 * 1024);
const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
const TTL_MS = 60 * 60 * 1000;
const HOSTS = ['youtube.com','youtu.be','vimeo.com','dailymotion.com','soundcloud.com','tiktok.com','twitch.tv','kick.com'];
const VIDEO_EXT = ['mp4','webm','mkv'];
const AUDIO_EXT = ['mp3','m4a','opus','flac','wav'];
app.use(express.json({ limit: '32kb' }));

function tokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
const SESSION_COOKIE = 'viceclips_session';
const SESSION_REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_TEMP_MS = 12 * 60 * 60 * 1000;

function getCookie(req, name) {
  const prefix = name + '=';
  for (const part of String(req.headers.cookie || '').split(';')) {
    const value = part.trim();
    if (value.startsWith(prefix)) return value.slice(prefix.length);
  }
  return '';
}

function makeSessionValue(secret, remember, role = 'customer') {
  const expiresAt = Date.now() + (remember ? SESSION_REMEMBER_MS : SESSION_TEMP_MS);
  const safeRole = role === 'owner' ? 'owner' : 'customer';
  const payload = Buffer.from(JSON.stringify({ exp: expiresAt, remembered: !!remember, role: safeRole })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return { value: payload + '.' + signature, expiresAt, role: safeRole };
}

function makeCustomerRedirectTicket(secret) {
  if (typeof secret !== 'string' || secret.length < 12) return '';
  const payload = Buffer.from(JSON.stringify({
    role: 'customer',
    exp: Date.now() + 2 * 60 * 1000
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return payload + '.' + signature;
}

function verifyCustomerRedirectTicket(ticket, secret) {
  if (typeof ticket !== 'string' || typeof secret !== 'string' || secret.length < 12) return false;
  const parts = ticket.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  const signature = crypto.createHmac('sha256', secret).update(parts[0]).digest('base64url');
  if (!tokenEqual(signature, parts[1])) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return payload.role === 'customer' && Number.isFinite(payload.exp) && payload.exp > Date.now();
  } catch {
    return false;
  }
}

function readSession(req, secret) {
  if (!secret || secret.length < 32) return null;
  const value = getCookie(req, SESSION_COOKIE);
  const parts = value.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expectedSignature = crypto.createHmac('sha256', secret).update(parts[0]).digest('base64url');
  if (!tokenEqual(expectedSignature, parts[1])) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!Number.isFinite(payload.exp) || payload.exp <= Date.now()) return null;
    return {
      expiresAt: payload.exp,
      remembered: payload.remembered === true,
      // Pre-role sessions are treated as customer sessions, not owner sessions.
      role: payload.role === 'owner' ? 'owner' : payload.role === 'customer' ? 'customer' : 'legacy'
    };
  } catch {
    return null;
  }
}

function sessionCookieHeader(value, remember) {
  const parts = [
    SESSION_COOKIE + '=' + value,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Strict'
  ];
  if (remember) parts.push('Max-Age=' + Math.floor(SESSION_REMEMBER_MS / 1000));
  return parts.join('; ');
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
}

function privateApi(req, res, next) {
  const expected = process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '';
  if (expected.length < 32) return res.status(503).json({ error: 'Private backend is not configured. Set VICECLIPS_PRIVATE_ACCESS_TOKEN in the hosting environment.' });
  const supplied = req.get('X-ViceClips-Private-Token') || '';
  const session = readSession(req, expected);
  if (!tokenEqual(expected, supplied) && (!session || session.role === 'legacy')) return res.status(401).json({ error: 'Enter the ViceClips owner or customer access code to continue.' });
  next();
}

function tokenHash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}
function windowsWorkerApi(req, res, next) {
  const authorization = String(req.get('Authorization') || '');
  const match = authorization.match(/^Bearer ([A-Za-z0-9_-]{32,})$/);
  if (!match) return res.status(401).json({ error: 'Windows helper is not paired. Pair it again from ViceClips.' });

  // The central host uses a stable secret stored in the hosting provider's
  // environment. Its registration is rebuilt on heartbeat after every deploy.
  // This lets the owner PC reconnect automatically without re-pairing.
  const persistentToken = String(process.env.VICECLIPS_WINDOWS_WORKER_TOKEN || '');
  if (persistentToken.length >= 32 && tokenEqual(persistentToken, match[1])) {
    const id = 'central-windows-host';
    let worker = windowsWorkers.get(id);
    if (!worker) {
      worker = {
        id,
        name: String(process.env.VICECLIPS_WINDOWS_WORKER_NAME || 'Central Windows Host').slice(0, 48),
        tokenHash: tokenHash(persistentToken),
        lastSeen: 0,
        createdAt: Date.now()
      };
      windowsWorkers.set(id, worker);
    }
    worker.lastSeen = Date.now();
    req.worker = worker;
    return next();
  }

  // Keep compatibility with already-paired temporary workers when the
  // persistent central-host secret has not yet been configured.
  const digest = tokenHash(match[1]);
  let worker = null;
  for (const candidate of windowsWorkers.values()) {
    if (tokenEqual(candidate.tokenHash, digest)) { worker = candidate; break; }
  }
  if (!worker) return res.status(401).json({ error: 'Windows helper token is invalid or has been revoked. Pair it again from ViceClips.' });
  worker.lastSeen = Date.now();
  req.worker = worker;
  next();
}
function onlineWindowsWorkers() {
  const now = Date.now();
  return [...windowsWorkers.values()].filter(worker => now - worker.lastSeen < 30000);
}

function privateIPv4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4) return true;
  return p[0] === 0 || p[0] === 10 || p[0] === 127 || p[0] >= 224 ||
    (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127);
}
function privateIPv6(ip) {
  const x = ip.toLowerCase();
  return x === '::' || x === '::1' || x.startsWith('fc') || x.startsWith('fd') ||
    x.startsWith('fe80:') || x.startsWith('::ffff:127.');
}
async function validateMediaUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('Enter a valid video URL.'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) throw new Error('Use a normal HTTPS public video URL without login credentials or a custom port.');
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (!HOSTS.some(domain => host === domain || host.endsWith('.' + domain))) throw new Error('This platform is not in the supported public-source list.');
  let addresses;
  try { addresses = await dns.lookup(host, { all: true }); } catch { throw new Error('The source host could not be resolved.'); }
  if (!addresses.length || addresses.some(item => (net.isIPv4(item.address) && privateIPv4(item.address)) || (net.isIPv6(item.address) && privateIPv6(item.address)))) {
    throw new Error('The source host resolved to a non-public address and was blocked.');
  }
  if (/\/live(?:\/|$)/i.test(u.pathname)) throw new Error('Active live streams are not supported.');
  return u.toString();
}
function sendInlineMedia(res,filePath) {
  const filename = path.basename(filePath).replace(/["\\\\\r\n]/g,'_');
  res.setHeader('Content-Disposition','inline; filename="'+filename+'"');
  res.setHeader('Cache-Control','private, no-store');
  res.sendFile(filePath,error => {
    if (error && !res.headersSent) res.status(error.statusCode || 500).end();
  });
}
function apiError(res, error, code) {
  res.status(code || 400).json({ error: error && error.message ? error.message : 'The request could not be completed.' });
}

const UPLOAD_TYPES = {
  mp4: { mime: ['video/mp4', 'application/mp4'], signature: 'mp4' },
  webm: { mime: ['video/webm'], signature: 'ebml' },
  mkv: { mime: ['video/x-matroska', 'video/mkv'], signature: 'ebml' }
};
function cleanUploadFilename(raw) {
  let value = String(raw || 'video').slice(0, 700);
  try { value = decodeURIComponent(value); } catch { /* keep the raw header */ }
  value = value.replace(/\\/g, '/');
  value = path.posix.basename(value).replace(/[\r\n\0]/g, '').trim();
  value = value.replace(/[^A-Za-z0-9 ._()\[\]-]/g, '_').replace(/^\.+/, '').slice(0, 140);
  if (!value || value === '.' || value === '..') value = 'uploaded-video.mp4';
  return value;
}
async function hasSupportedVideoSignature(filePath, signature) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(16);
    const result = await handle.read(buffer, 0, buffer.length, 0);
    if (result.bytesRead < 12) return false;
    if (signature === 'mp4') return buffer.toString('ascii', 4, 8) === 'ftyp';
    return buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3;
  } finally { await handle.close(); }
}
async function probeUploadedVideo(filePath) {
  if (process.env.NODE_ENV === 'test') return;
  const executable = process.env.FFPROBE_PATH || '/usr/bin/ffprobe';
  await new Promise((resolve, reject) => {
    const child = spawn(executable, ['-v','error','-select_streams','v:0','-show_entries','stream=codec_type','-of','default=noprint_wrappers=1:nokey=1',filePath], {shell:false});
    let output = '';
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.on('error', err => reject(new Error('Video validation is unavailable on the server: ' + err.message)));
    child.on('close', code => {
      if (code === 0 && output.trim().split(/\s+/).includes('video')) resolve();
      else reject(new Error('This file could not be verified as a playable video. Export it as MP4 or WebM and try again.'));
    });
  });
}
function publicJob(j) {
  return { id: j.id, status: j.status, progress: j.progress || 0, title: j.title || '',
    message: j.message || '', stage: j.stage || null, speedBytesPerSecond: j.speedBytesPerSecond ?? null,
    etaSeconds: j.etaSeconds ?? null, error: j.error || null, filename: j.filename || null, audioOnly: !!j.audioOnly };
}
function prune() {
  const now = Date.now();
  for (const [ticket, grant] of downloadTickets) if (grant.expiresAt <= now) downloadTickets.delete(ticket);
  for (const [codeHash, grant] of workerPairCodes) if (grant.expiresAt <= now) workerPairCodes.delete(codeHash);
  for (const [ip, attempt] of workerPairAttempts) if (now - attempt.startedAt > 5 * 60 * 1000) workerPairAttempts.delete(ip);
  for (const [id, session] of uploadSessions) {
    if (!session.uploading && now - session.createdAt > 30 * 60 * 1000) {
      uploadSessions.delete(id);
      if (session.dir) fsp.rm(session.dir, {recursive:true,force:true}).catch(() => {});
    }
  }
  for (const [id, j] of jobs) {
    if (now - j.createdAt > TTL_MS && j.status !== 'downloading') {
      if (j.dir) fsp.rm(j.dir, { recursive: true, force: true }).catch(() => {});
      jobs.delete(id);
    }
  }
  for (const [id, c] of clips) {
    if (now - c.createdAt > TTL_MS && c.status !== 'processing') {
      if (c.dir) fsp.rm(c.dir, { recursive: true, force: true }).catch(() => {});
      clips.delete(id);
    }
  }
}
setInterval(prune, 5 * 60 * 1000).unref();

function runNext() {
  const active = [...jobs.values()].some(j => j.status === 'downloading' && j.engine !== 'windows');
  if (active || !queue.length) return;
  const j = jobs.get(queue.shift());
  if (!j) return runNext();
  startJob(j);
}
function startYtDlpJob(job) {
  job.status = 'downloading';
  job.stage = 'Starting';
  job.message = 'Connecting to source';
  job.speedBytesPerSecond = null;
  job.etaSeconds = null;
  const pathFile = path.join(job.dir, '.viceclips-final-path');
  const args = buildYtDlpArgs(job, {
    pathFile,
    denoPath: process.env.DENO_PATH || '/opt/viceclips-tools/deno'
  });
  const exe = process.env.YTDLP_PATH || '/opt/viceclips-venv/bin/yt-dlp';
  const progress = createProgressParser(job);
  let stdoutBuffer = '';
  let stderrBuffer = '';
  let diagnosticBuffer = '';
  let stderrTail = '';

  const forwardYtDlpDiagnostics = chunk => {
    diagnosticBuffer += chunk.toString('utf8');
    const lines = diagnosticBuffer.split('\n');
    diagnosticBuffer = lines.pop() || '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      const isYouTube = line.includes('[youtube]');
      const isUsefulDiagnostic =
        line.includes('PO Token Providers') ||
        (line.includes('Generating a ') && line.includes('PO Token')) ||
        line.includes('LOGIN_REQUIRED') ||
        line.includes('Sign in to confirm');
      if (isYouTube && isUsefulDiagnostic) {
        console.info('[yt-dlp:' + job.id + '] ' + line.slice(0, 700));
      }
    }
  };

  const consume = (stream, chunk) => {
    let buffer = stream === 'stdout' ? stdoutBuffer : stderrBuffer;
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/[\r\n]+/);
    buffer = lines.pop() || '';
    for (const line of lines) progress.parse(line);
    if (stream === 'stdout') stdoutBuffer = buffer;
    else stderrBuffer = buffer;
  };

  const child = spawn(exe, args, { cwd: job.dir, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  job.child = child;
  child.stdout.on('data', chunk => consume('stdout', chunk));
  child.stderr.on('data', chunk => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-10000);
    forwardYtDlpDiagnostics(chunk);
    consume('stderr', chunk);
  });

  child.on('error', async error => {
    if (job.status !== 'downloading') return;
    job.status = 'failed';
    job.error = 'Could not start the media downloader: ' + error.message;
    job.finishedAt = Date.now();
    job.child = null;
    await fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
    runNext();
  });

  child.on('close', async code => {
    job.child = null;
    if (job.status === 'failed') return;
    progress.parse(stdoutBuffer);
    progress.parse(stderrBuffer);

    if (code !== 0) {
      job.status = 'failed';
      job.error = job.error || cleanError(stderrTail) || ('yt-dlp exited with code ' + code);
      job.finishedAt = Date.now();
      await fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
      return runNext();
    }

    try {
      const pathContents = await fsp.readFile(pathFile, 'utf8').catch(() => '');
      let filePath = readFinalPath(pathContents, job.dir);
      if (!filePath) {
        const entries = await fsp.readdir(job.dir);
        const allowedExt = new Set(['mp4', 'webm', 'mkv', 'mp3', 'm4a', 'opus', 'flac', 'wav']);
        const candidates = [];
        for (const name of entries) {
          if (name.endsWith('.part') || name.endsWith('.ytdl')) continue;
          if (!allowedExt.has(path.extname(name).slice(1).toLowerCase())) continue;
          const candidate = path.join(job.dir, name);
          const stat = await fsp.stat(candidate).catch(() => null);
          if (stat && stat.isFile()) candidates.push({ filePath: candidate, mtimeMs: stat.mtimeMs });
        }
        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        filePath = candidates[0]?.filePath || null;
      }

      if (!filePath) throw new Error('yt-dlp finished but did not report a completed media file.');
      const baseDir = path.resolve(job.dir);
      const relative = path.relative(baseDir, path.resolve(filePath));
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw new Error('The downloader returned a file outside the job folder, so it was rejected.');
      }
      const stat = await fsp.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile() || stat.size < 1) throw new Error('The resulting media file is empty or missing.');
      if (stat.size > MAX_BYTES) throw new Error('The resulting file exceeds ViceClips’ 1 GB per-file limit.');

      job.filePath = filePath;
      job.filename = path.basename(filePath);
      job.progress = 100;
      job.stage = 'Completed';
      job.message = 'Ready to download';
      job.speedBytesPerSecond = null;
      job.etaSeconds = null;
      job.status = 'completed';
      job.finishedAt = Date.now();
      runNext();
    } catch (error) {
      job.status = 'failed';
      job.error = error.message || 'The download could not be finalized.';
      job.finishedAt = Date.now();
      await fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
      runNext();
    }
  });
}

function startJob(job) {
  return startYtDlpJob(job);
}
app.get('/api/health',(_req,res) => res.json({ok:true,service:'ViceClips',version:'1.2.0',downloader:'yt-dlp',ffmpeg:fs.existsSync(process.env.FFMPEG_PATH || '/usr/bin/ffmpeg'),ytdlp:fs.existsSync(process.env.YTDLP_PATH || '/opt/viceclips-venv/bin/yt-dlp'),deno:fs.existsSync(process.env.DENO_PATH || '/opt/viceclips-tools/deno'),privateApiConfigured:(process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '').length >= 32}));
app.get('/api/config',(_req,res) => res.json({service:'ViceClips',version:'1.2.0',downloader:'yt-dlp',privateApiConfigured:(process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '').length >= 32,ytdlpConfigured:fs.existsSync(process.env.YTDLP_PATH || '/opt/viceclips-venv/bin/yt-dlp'),denoConfigured:fs.existsSync(process.env.DENO_PATH || '/opt/viceclips-tools/deno')}));

app.get('/api/session',(req,res) => {
  const expected = process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '';
  const inviteCode = process.env.VICECLIPS_GUEST_ACCESS_CODE || '';
  const parsedSession = readSession(req, expected);
  const session = parsedSession && parsedSession.role !== 'legacy' ? parsedSession : null;
  if (parsedSession && parsedSession.role === 'legacy') clearSessionCookie(res);
  const publicAppUrl = String(process.env.VICECLIPS_PUBLIC_APP_URL || '').trim();
  const redirectTicket = session && session.role === 'customer' && publicAppUrl
    ? makeCustomerRedirectTicket(inviteCode)
    : '';
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    authenticated: !!session,
    remembered: !!(session && session.remembered),
    role: session ? session.role : null,
    expiresAt: session ? session.expiresAt : null,
    ...(redirectTicket ? { redirectUrl: publicAppUrl, redirectTicket } : {})
  });
});

app.post('/api/session',(req,res) => {
  const expected = process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '';
  const inviteCode = process.env.VICECLIPS_GUEST_ACCESS_CODE || '';
  const ownerSetupCode = process.env.VICECLIPS_WINDOWS_WORKER_SETUP_CODE || '';
  if (expected.length < 32) return res.status(503).json({ error: 'The private backend is not configured on the hosting service.' });
  if (inviteCode && inviteCode.length < 12) {
    return res.status(503).json({ error: 'Workspace invite access needs a code of at least 12 characters. Ask the owner to update the hosting environment.' });
  }

  const suppliedToken = typeof req.body.token === 'string' ? req.body.token.trim() : '';
  const suppliedCode = typeof req.body.accessCode === 'string' ? req.body.accessCode.trim() : '';
  const suppliedTicket = typeof req.body.redirectTicket === 'string' ? req.body.redirectTicket.trim() : '';
  const ticketAuthenticated = !!suppliedTicket && verifyCustomerRedirectTicket(suppliedTicket, inviteCode);
  const ownerAuthenticated = tokenEqual(expected, suppliedToken) ||
    (ownerSetupCode.length >= 32 && tokenEqual(ownerSetupCode, suppliedCode));
  const guestAuthenticated = inviteCode.length >= 12 && tokenEqual(inviteCode, suppliedCode);

  if (!ownerAuthenticated && !guestAuthenticated && !ticketAuthenticated) {
    if (inviteCode.length < 12) {
      return res.status(503).json({ error: 'Invite access is not configured yet. Ask the owner to add VICECLIPS_GUEST_ACCESS_CODE in the hosting environment.' });
    }
    return res.status(401).json({ error: 'That owner or customer code is not correct.' });
  }

  const role = ownerAuthenticated ? 'owner' : 'customer';
  const remember = req.body.remember !== false;
  const session = makeSessionValue(expected, remember, role);
  res.setHeader('Set-Cookie', sessionCookieHeader(session.value, remember));
  res.setHeader('Cache-Control', 'no-store');

  const publicAppUrl = String(process.env.VICECLIPS_PUBLIC_APP_URL || '').trim();
  const redirectTicket = role === 'customer' && publicAppUrl
    ? makeCustomerRedirectTicket(inviteCode)
    : '';
  res.json({
    authenticated: true,
    remembered: remember,
    role,
    expiresAt: session.expiresAt,
    ...(redirectTicket ? { redirectUrl: publicAppUrl, redirectTicket } : {})
  });
});

app.delete('/api/session',(_req,res) => {
  clearSessionCookie(res);
  res.setHeader('Cache-Control', 'no-store');
  res.status(204).end();
});


app.get('/api/worker/status', privateApi, (_req, res) => {
  const online = onlineWindowsWorkers();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ online: online.length > 0, count: online.length, workers: online.map(worker => ({ id: worker.id, name: worker.name })) });
});

app.post('/api/worker/pair', privateApi, (req, res) => {
  const ownerSetupCode = String(process.env.VICECLIPS_WINDOWS_WORKER_SETUP_CODE || '');
  const suppliedSetupCode = typeof req.body.setupCode === 'string' ? req.body.setupCode.trim() : '';
  if (ownerSetupCode.length < 32) {
    return res.status(503).json({ error: 'Owner-only host setup is not configured on the server.' });
  }
  if (!tokenEqual(ownerSetupCode, suppliedSetupCode)) {
    return res.status(403).json({ error: 'Only the website owner can pair the shared Windows host. Enter the separate owner setup code.' });
  }
  const code = crypto.randomBytes(6).toString('hex').toUpperCase();
  const expiresAt = Date.now() + 5 * 60 * 1000;
  workerPairCodes.set(tokenHash(code), { expiresAt });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ code, expiresAt, helperUrl: '/Start-ViceClips-Worker.ps1' });
});

app.post('/api/worker/pair/exchange', (req, res) => {
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
  const now = Date.now();
  let attempts = workerPairAttempts.get(ip);
  if (!attempts || now - attempts.startedAt > 5 * 60 * 1000) {
    attempts = { startedAt: now, count: 0 };
    workerPairAttempts.set(ip, attempts);
  }
  attempts.count += 1;
  if (attempts.count > 20) return res.status(429).json({ error: 'Too many pairing attempts. Wait five minutes and try again.' });

  const code = typeof req.body.code === 'string' ? req.body.code.trim().toUpperCase() : '';
  const codeHash = tokenHash(code);
  const grant = workerPairCodes.get(codeHash);
  if (!grant || grant.expiresAt <= now) {
    workerPairCodes.delete(codeHash);
    return res.status(401).json({ error: 'Pairing code is invalid or expired. Generate a new code in ViceClips.' });
  }
  workerPairCodes.delete(codeHash);
  const persistentToken = String(process.env.VICECLIPS_WINDOWS_WORKER_TOKEN || '');
  const hasPersistentToken = persistentToken.length >= 32;
  const workerToken = hasPersistentToken ? persistentToken : crypto.randomBytes(32).toString('base64url');
  const id = hasPersistentToken ? 'central-windows-host' : crypto.randomUUID();
  const name = hasPersistentToken
    ? String(process.env.VICECLIPS_WINDOWS_WORKER_NAME || 'Central Windows Host').slice(0, 48)
    : (String(req.body.name || 'Windows PC').replace(/[^A-Za-z0-9 ._-]/g, '').trim().slice(0, 48) || 'Windows PC');
  windowsWorkers.set(id, { id, name, tokenHash: tokenHash(workerToken), lastSeen: now, createdAt: now });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ workerId: id, workerToken, name });
});

app.post('/api/worker/heartbeat', windowsWorkerApi, (req, res) => {
  res.json({ ok: true, serverTime: Date.now() });
});

app.get('/api/worker/next', windowsWorkerApi, (req, res) => {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (job.engine === 'windows' && job.status === 'downloading' && job.leaseAt && now - job.leaseAt > 5 * 60 * 1000) {
      const owner = windowsWorkers.get(job.assignedWorkerId);
      if (!owner || now - owner.lastSeen > 5 * 60 * 1000) {
        job.status = 'queued';
        job.assignedWorkerId = null;
        job.leaseAt = null;
        job.stage = 'Waiting for Windows helper';
        job.message = 'The previous worker disconnected. Waiting for another attempt.';
      }
    }
  }
  const job = [...jobs.values()].find(item => item.engine === 'windows' && item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id));
  if (!job) return res.json({ job: null });
  job.status = 'downloading';
  job.assignedWorkerId = req.worker.id;
  job.leaseAt = now;
  job.stage = 'Starting on Windows';
  job.message = 'Windows helper accepted the job';
  res.json({ job: {
    id: job.id, url: job.url, mode: job.mode, audioOnly: job.audioOnly,
    quality: job.quality, format: job.format, audioQuality: job.audioQuality,
    options: job.options
  } });
});

app.post('/api/worker/jobs/:id/progress', windowsWorkerApi, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.engine !== 'windows' || job.status !== 'downloading' || job.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That Windows download job is no longer assigned to this helper.' });
  }
  const progress = Number(req.body.progress);
  if (Number.isFinite(progress)) job.progress = Math.min(99, Math.max(job.progress || 0, progress));
  job.stage = String(req.body.stage || job.stage || 'Downloading').slice(0, 80);
  job.message = String(req.body.message || job.stage).slice(0, 180);
  const speed = Number(req.body.speedBytesPerSecond);
  const eta = Number(req.body.etaSeconds);
  job.speedBytesPerSecond = Number.isFinite(speed) && speed >= 0 ? speed : null;
  job.etaSeconds = Number.isFinite(eta) && eta >= 0 ? eta : null;
  job.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/jobs/:id/fail', windowsWorkerApi, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.engine !== 'windows' || job.assignedWorkerId !== req.worker.id || !['downloading', 'queued'].includes(job.status)) {
    return res.status(404).json({ error: 'That Windows download job is no longer assigned to this helper.' });
  }
  job.status = 'failed';
  job.error = String(req.body.error || 'The Windows downloader could not complete this job.').slice(0, 360);
  job.message = job.error;
  job.finishedAt = Date.now();
  job.leaseAt = Date.now();
  job.speedBytesPerSecond = null;
  job.etaSeconds = null;
  res.json({ ok: true });
});

app.put('/api/worker/jobs/:id/file', windowsWorkerApi, async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.engine !== 'windows' || job.status !== 'downloading' || job.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That Windows download job is no longer assigned to this helper.' });
  }
  const expectedBytes = Number(req.get('Content-Length'));
  if (!Number.isFinite(expectedBytes) || expectedBytes < 1 || expectedBytes > MAX_BYTES) {
    return res.status(413).json({ error: 'The uploaded media must be between 1 byte and 1 GB.' });
  }
  let filename;
  try { filename = decodeURIComponent(String(req.get('X-ViceClips-Filename') || 'download').slice(0, 500)); }
  catch { filename = 'download'; }
  filename = path.basename(filename).replace(/[^A-Za-z0-9 ._()\[\]-]/g, '_').slice(0, 180);
  const extension = path.extname(filename).slice(1).toLowerCase();
  const allowed = job.audioOnly ? new Set(AUDIO_EXT) : new Set(VIDEO_EXT);
  if (!allowed.has(extension)) return res.status(400).json({ error: 'The Windows helper uploaded an unsupported media format.' });
  const target = path.join(job.dir, 'windows-result.' + extension);
  const temporary = target + '.' + crypto.randomUUID() + '.part';
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > MAX_BYTES) return callback(new Error('Upload exceeded the 1 GB file limit.'));
      callback(null, chunk);
    }
  });
  try {
    await pipeline(req, limiter, fs.createWriteStream(temporary, { flags: 'wx' }));
    const stat = await fsp.stat(temporary);
    if (!stat.isFile() || stat.size !== expectedBytes || stat.size < 1) throw new Error('The uploaded file size did not match its Content-Length.');
    if (stat.size > MAX_BYTES) throw new Error('The uploaded file exceeds ViceClips’ 1 GB per-file limit.');
    await fsp.rename(temporary, target);
    job.filePath = target;
    job.filename = filename || path.basename(target);
    job.title = job.filename;
    job.progress = 100;
    job.stage = 'Completed';
    job.message = 'Ready to download';
    job.speedBytesPerSecond = null;
    job.etaSeconds = null;
    job.status = 'completed';
    job.finishedAt = Date.now();
    job.leaseAt = Date.now();
    res.json({ ok: true, filename: job.filename, bytes: stat.size });
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    res.status(400).json({ error: error.message || 'The Windows upload failed.' });
  }
});



app.post('/api/imports', privateApi, async (req, res) => {
  try {
    const expectedBytes = Number(req.body.size);
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 12) return res.status(400).json({error:'Choose a video file that is at least 12 bytes.'});
    if (expectedBytes > MAX_BYTES) return res.status(413).json({error:'This video exceeds ViceClips’ 1 GB per-file limit.'});
    const filename = cleanUploadFilename(req.body.filename);
    const extension = path.extname(filename).slice(1).toLowerCase();
    const type = UPLOAD_TYPES[extension];
    if (!type) return res.status(415).json({error:'Choose an MP4, WebM or MKV video file.'});
    const mime = String(req.body.mime || '').toLowerCase().split(';')[0].trim();
    if (mime && mime !== 'application/octet-stream' && !type.mime.includes(mime)) {
      return res.status(415).json({error:'The selected file type does not match its .' + extension + ' extension.'});
    }
    const id = crypto.randomUUID();
    const dir = path.join(ROOT, id);
    await fsp.mkdir(dir, {recursive:true});
    const temporary = path.join(dir, 'source.uploading');
    await fsp.writeFile(temporary, Buffer.alloc(0), {flag:'wx'});
    uploadSessions.set(id, {id,dir,temporary,filename,extension,signature:type.signature,expectedBytes,receivedBytes:0,createdAt:Date.now(),uploading:false});
    res.status(201).json({id,chunkBytes:UPLOAD_CHUNK_BYTES,maxBytes:MAX_BYTES});
  } catch (error) { apiError(res,error,400); }
});
app.put('/api/imports/:id/chunk', privateApi, async (req, res) => {
  const session = uploadSessions.get(req.params.id);
  if (!session) return res.status(404).json({error:'Upload session not found or expired. Start the import again.'});
  const offset = Number(req.get('X-ViceClips-Upload-Offset'));
  const chunkBytes = Number(req.get('Content-Length'));
  if (session.uploading) return res.status(409).json({error:'A chunk is already being uploaded for this video.'});
  if (!Number.isSafeInteger(offset) || offset !== session.receivedBytes) return res.status(409).json({error:'Upload chunk is out of order. Retry from the displayed progress.'});
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > UPLOAD_CHUNK_BYTES || offset + chunkBytes > session.expectedBytes) {
    return res.status(413).json({error:'The upload chunk has an invalid size.'});
  }
  if (String(req.get('Content-Type') || '').toLowerCase().split(';')[0].trim() !== 'application/octet-stream') {
    return res.status(415).json({error:'The video chunk had an unsupported content type.'});
  }
  session.uploading = true;
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > chunkBytes || received > UPLOAD_CHUNK_BYTES) return callback(new Error('The upload chunk exceeded its declared size.'));
      callback(null, chunk);
    }
  });
  try {
    await pipeline(req, limiter, fs.createWriteStream(session.temporary, {flags:'r+',start:offset}));
    if (received !== chunkBytes) throw new Error('The uploaded chunk size did not match its Content-Length.');
    const stat = await fsp.stat(session.temporary);
    if (stat.size !== offset + chunkBytes) throw new Error('The uploaded chunk was not written at the expected offset.');
    session.receivedBytes = stat.size;
    session.createdAt = Date.now();
    res.json({ok:true,receivedBytes:session.receivedBytes,totalBytes:session.expectedBytes});
  } catch (error) {
    await fsp.truncate(session.temporary, offset).catch(() => {});
    session.receivedBytes = offset;
    if (session.cancelled) {
      uploadSessions.delete(session.id);
      await fsp.rm(session.dir,{recursive:true,force:true}).catch(() => {});
    }
    if (!res.headersSent && !res.destroyed) res.status(400).json({error:error.message || 'The video chunk could not be uploaded.'});
  } finally {
    session.uploading = false;
  }
});
app.post('/api/imports/:id/complete', privateApi, async (req, res) => {
  const session = uploadSessions.get(req.params.id);
  if (!session) return res.status(404).json({error:'Upload session not found or expired. Start the import again.'});
  if (session.uploading) return res.status(409).json({error:'Wait for the current video chunk to finish.'});
  if (session.receivedBytes !== session.expectedBytes) return res.status(409).json({error:'The video upload is incomplete. Continue uploading before finishing.'});
  try {
    if (!await hasSupportedVideoSignature(session.temporary, session.signature)) throw new Error('The file contents do not match a supported MP4, WebM or MKV video.');
    await probeUploadedVideo(session.temporary);
    const target = path.join(session.dir, 'source.' + session.extension);
    await fsp.rename(session.temporary, target);
    const now = Date.now();
    const job = {
      id:session.id, dir:session.dir, url:'Uploaded from this device', engine:'upload', sourceKind:'upload',
      mode:'video', audioOnly:false, quality:'source', format:session.extension,
      status:'completed', progress:100, title:session.filename, filename:session.filename, filePath:target,
      message:'Imported and ready to edit', stage:'Completed', createdAt:session.createdAt, finishedAt:now
    };
    jobs.set(session.id, job);
    uploadSessions.delete(session.id);
    res.status(201).json({id:job.id,status:'completed',filename:job.filename,bytes:session.expectedBytes});
  } catch (error) {
    uploadSessions.delete(session.id);
    await fsp.rm(session.dir,{recursive:true,force:true}).catch(() => {});
    res.status(400).json({error:error.message || 'The video could not be verified.'});
  }
});
app.delete('/api/imports/:id', privateApi, async (req, res) => {
  const session = uploadSessions.get(req.params.id);
  if (session && session.uploading) {
    session.cancelled = true;
  } else if (session) {
    uploadSessions.delete(req.params.id);
    await fsp.rm(session.dir,{recursive:true,force:true}).catch(() => {});
  }
  res.status(204).end();
});

app.put('/api/import', privateApi, async (req, res) => {
  let dir = null;
  let temporary = null;
  try {
    const expectedBytes = Number(req.get('Content-Length'));
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 12) {
      return res.status(400).json({error:'Choose a video file that is at least 12 bytes.'});
    }
    if (expectedBytes > MAX_BYTES) {
      return res.status(413).json({error:'This video exceeds ViceClips’ 1 GB per-file limit.'});
    }
    const filename = cleanUploadFilename(req.get('X-ViceClips-Filename'));
    const extension = path.extname(filename).slice(1).toLowerCase();
    const type = UPLOAD_TYPES[extension];
    if (!type) return res.status(415).json({error:'Choose an MP4, WebM or MKV video file.'});
    const mime = String(req.get('X-ViceClips-File-Type') || '').toLowerCase().split(';')[0].trim();
    if (mime && mime !== 'application/octet-stream' && !type.mime.includes(mime)) {
      return res.status(415).json({error:'The selected file type does not match its .' + extension + ' extension.'});
    }
    const requestType = String(req.get('Content-Type') || '').toLowerCase().split(';')[0].trim();
    if (requestType !== 'application/octet-stream') {
      return res.status(415).json({error:'The video upload request had an unsupported content type.'});
    }
    const id = crypto.randomUUID();
    dir = path.join(ROOT, id);
    await fsp.mkdir(dir, {recursive:true});
    const target = path.join(dir, 'source.' + extension);
    temporary = target + '.' + crypto.randomUUID() + '.part';
    let received = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > MAX_BYTES || received > expectedBytes) return callback(new Error('The upload exceeded its declared size or the 1 GB file limit.'));
        callback(null, chunk);
      }
    });
    await pipeline(req, limiter, fs.createWriteStream(temporary, {flags:'wx'}));
    const stat = await fsp.stat(temporary);
    if (!stat.isFile() || stat.size !== expectedBytes || stat.size > MAX_BYTES) {
      throw new Error('The uploaded file size did not match the selected video.');
    }
    if (!await hasSupportedVideoSignature(temporary, type.signature)) {
      throw new Error('The file contents do not match a supported MP4, WebM or MKV video.');
    }
    await probeUploadedVideo(temporary);
    await fsp.rename(temporary, target);
    temporary = null;
    const now = Date.now();
    const job = {
      id, dir, url:'Uploaded from this device', engine:'upload', sourceKind:'upload',
      mode:'video', audioOnly:false, quality:'source', format:extension,
      status:'completed', progress:100, title:filename, filename, filePath:target,
      message:'Imported and ready to edit', stage:'Completed', createdAt:now, finishedAt:now
    };
    jobs.set(id, job);
    res.status(201).json({id, status:'completed', filename, bytes:stat.size});
  } catch (error) {
    if (temporary) await fsp.rm(temporary, {force:true}).catch(() => {});
    if (dir) await fsp.rm(dir, {recursive:true,force:true}).catch(() => {});
    if (!res.headersSent && !res.destroyed) {
      const status = /exceed|1 GB/i.test(error.message || '') ? 413 : 400;
      res.status(status).json({error:error.message || 'The video could not be imported.'});
    }
  }
});

app.post('/api/download',privateApi,async(req,res) => {
  try {
    if (req.body.rightsConfirmed !== true) throw new Error('Confirm that you own this media or have permission to download and edit it.');
    const url = await validateMediaUrl(String(req.body.url || '').trim());
    const audioOnly = req.body.mode === 'audio';
    const quality = String(req.body.quality || 'best');
    const format = String(req.body.format || (audioOnly ? 'mp3' : 'mp4')).toLowerCase();
    if (!QUALITY[quality]) throw new Error('Choose a supported video quality.');
    if (audioOnly ? !AUDIO_EXT.includes(format) : !VIDEO_EXT.includes(format)) throw new Error('Choose a supported output format.');
    const engine = req.body.engine === 'windows' ? 'windows' : 'server';
    if (engine === 'windows' && !onlineWindowsWorkers().length) return res.status(503).json({ error: 'The Windows helper is offline. Pair and start the helper on your Windows PC, then retry this download.' });
    const waitingWindows = [...jobs.values()].filter(j => j.engine === 'windows' && ['queued', 'downloading'].includes(j.status)).length;
    if ([...jobs.values()].filter(j => j.status === 'downloading' && j.engine !== 'windows').length + queue.length + waitingWindows >= MAX_ACTIVE + 5) return res.status(429).json({error:'The private download queue is full. Wait for a job to finish.'});
    const audioQuality = String(req.body.audioQuality || 'best');
    if (!['best', '320', '192', '128'].includes(audioQuality)) throw new Error('Choose a supported audio bitrate.');
    const options = {
      embedThumbnail: req.body.embedThumbnail !== false,
      embedMetadata: req.body.embedMetadata !== false,
      embedChapters: req.body.embedChapters === true,
      writeSubtitles: req.body.writeSubtitles === true,
      subtitleLanguages: String(req.body.subtitleLanguages || 'en.*'),
      sponsorBlock: req.body.sponsorBlock === true
    };
    if (options.writeSubtitles && !/^[\w.*,-]{1,80}$/.test(options.subtitleLanguages)) {
      throw new Error('Choose a valid subtitle language selection.');
    }
    const id = crypto.randomUUID();
    const dir = path.join(ROOT,id);
    await fsp.mkdir(dir,{recursive:true});
    const job = {id,dir,url,mode:audioOnly?'audio':'video',audioOnly,quality,format,audioQuality,options,engine,status:'queued',progress:0,title:'Preparing source',message:engine === 'windows' ? 'Waiting for Windows helper' : 'Waiting in queue',createdAt:Date.now()};
    jobs.set(id,job);
    if (engine === 'server') { queue.push(id); runNext(); }
    res.status(202).json({id,status:job.status});
  } catch(e) { apiError(res,e,400); }
});
app.get('/api/status/:id',privateApi,(req,res) => {
  const j = jobs.get(req.params.id);
  if (!j) return res.status(404).json({error:'Download job not found or expired.'});
  res.json(publicJob(j));
});
app.post('/api/file-ticket/:id',privateApi,(req,res) => {
  const j = jobs.get(req.params.id);
  if (!j || j.status !== 'completed' || !j.filePath) return res.status(404).json({error:'The file is not ready or has expired.'});
  const ticket = crypto.randomBytes(32).toString('hex');
  downloadTickets.set(ticket,{kind:'source',id:j.id,expiresAt:Date.now()+5*60*1000});
  res.json({url:'/api/file/'+encodeURIComponent(j.id)+'?ticket='+ticket});
});
app.post('/api/preview-ticket/:id',privateApi,(req,res) => {
  const j = jobs.get(req.params.id);
  if (!j || j.status !== 'completed' || !j.filePath) return res.status(404).json({error:'The source preview is not ready or has expired.'});
  const ticket = crypto.randomBytes(32).toString('hex');
  downloadTickets.set(ticket,{kind:'source-preview',id:j.id,expiresAt:Date.now()+5*60*1000});
  res.json({url:'/api/preview/'+encodeURIComponent(j.id)+'?ticket='+ticket});
});
app.get('/api/preview/:id',(req,res) => {
  const ticket = String(req.query.ticket || '');
  const grant = downloadTickets.get(ticket);
  if (!grant || grant.kind !== 'source-preview' || grant.id !== req.params.id || grant.expiresAt <= Date.now()) {
    return res.status(401).send('Preview link is invalid or expired. Reopen the source in ViceClips.');
  }
  const j = jobs.get(req.params.id);
  if (!j || j.status !== 'completed' || !j.filePath) return res.status(404).send('The preview source is not ready or has expired.');
  sendInlineMedia(res,j.filePath);
});
app.get('/api/file/:id',(req,res) => {
  const ticket = String(req.query.ticket || '');
  const grant = downloadTickets.get(ticket);
  if (!grant || grant.kind !== 'source' || grant.id !== req.params.id || grant.expiresAt <= Date.now()) {
    return res.status(401).send('Download link is invalid or expired. Request a new link in ViceClips.');
  }
  const j = jobs.get(req.params.id);
  if (!j || j.status !== 'completed' || !j.filePath) return res.status(404).send('The file is not ready or has expired.');
  res.download(j.filePath,j.filename);
});
app.post('/api/clip',privateApi,async(req,res) => {
  try {
    const source = jobs.get(String(req.body.sourceId || ''));
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) throw new Error('Choose a completed video download first.');
    const start = Number(req.body.start);
    const end = Number(req.body.end);
    const duration = end - start;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || duration < 1 || duration > 180) throw new Error('Choose a clip between 1 and 180 seconds with a valid start and end.');
    const id = crypto.randomUUID();
    const dir = path.join(ROOT,'clip-' + id);
    await fsp.mkdir(dir,{recursive:true});
    const output = path.join(dir,'ViceClips-' + id + '.mp4');
    const c = {id,dir,status:'processing',progress:0,message:'Rendering vertical MP4',createdAt:Date.now(),filename:path.basename(output)};
    clips.set(id,c);
    const args = ['-hide_banner','-y','-ss',String(start),'-i',source.filePath,'-t',String(duration),
      '-vf','scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1',
      '-c:v','libx264','-preset','veryfast','-crf','21','-c:a','aac','-b:a','160k','-movflags','+faststart',output];
    const child = spawn(process.env.FFMPEG_PATH || '/usr/bin/ffmpeg',args,{shell:false});
    let stderr = '';
    child.stderr.on('data',chunk => {
      stderr += chunk.toString();
      const t = stderr.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g);
      if (t && duration) {
        const last = t[t.length-1].match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (last) c.progress = Math.min(99,Math.round((Number(last[1])*3600 + Number(last[2])*60 + Number(last[3])) / duration * 100));
      }
      if (stderr.length > 5000) stderr = stderr.slice(-3000);
    });
    child.on('error',e => { c.status='failed'; c.error='Could not start FFmpeg: ' + e.message; });
    child.on('close',async code => {
      if (code !== 0) { c.status='failed'; c.error=(stderr.trim().split('\n').slice(-2).join(' ').slice(0,320)) || 'FFmpeg could not render this clip.'; return; }
      const stat = await fsp.stat(output).catch(() => null);
      if (!stat || !stat.size) { c.status='failed'; c.error='FFmpeg created an empty clip.'; return; }
      c.filePath=output; c.progress=100; c.status='completed'; c.message='Your vertical clip is ready';
    });
    res.status(202).json({id});
  } catch(e) { apiError(res,e,400); }
});
app.get('/api/clip/:id',privateApi,(req,res) => {
  const c = clips.get(req.params.id);
  if (!c) return res.status(404).json({error:'Clip job not found or expired.'});
  res.json({id:c.id,status:c.status,progress:c.progress,message:c.message,error:c.error || null,filename:c.filename});
});
app.post('/api/clip/:id/file-ticket',privateApi,(req,res) => {
  const c = clips.get(req.params.id);
  if (!c || c.status !== 'completed' || !c.filePath) return res.status(404).json({error:'Clip is not ready or has expired.'});
  const ticket = crypto.randomBytes(32).toString('hex');
  downloadTickets.set(ticket,{kind:'clip',id:c.id,expiresAt:Date.now()+5*60*1000});
  res.json({url:'/api/clip/'+encodeURIComponent(c.id)+'/file?ticket='+ticket});
});
app.post('/api/clip/:id/preview-ticket',privateApi,(req,res) => {
  const c = clips.get(req.params.id);
  if (!c || c.status !== 'completed' || !c.filePath) return res.status(404).json({error:'The rendered preview is not ready or has expired.'});
  const ticket = crypto.randomBytes(32).toString('hex');
  downloadTickets.set(ticket,{kind:'clip-preview',id:c.id,expiresAt:Date.now()+5*60*1000});
  res.json({url:'/api/clip/'+encodeURIComponent(c.id)+'/preview?ticket='+ticket});
});
app.get('/api/clip/:id/preview',(req,res) => {
  const ticket = String(req.query.ticket || '');
  const grant = downloadTickets.get(ticket);
  if (!grant || grant.kind !== 'clip-preview' || grant.id !== req.params.id || grant.expiresAt <= Date.now()) {
    return res.status(401).send('Clip preview link is invalid or expired. Reopen the rendered clip in ViceClips.');
  }
  const c = clips.get(req.params.id);
  if (!c || c.status !== 'completed' || !c.filePath) return res.status(404).send('The rendered preview is not ready or has expired.');
  sendInlineMedia(res,c.filePath);
});
app.get('/api/clip/:id/file',(req,res) => {
  const ticket = String(req.query.ticket || '');
  const grant = downloadTickets.get(ticket);
  if (!grant || grant.kind !== 'clip' || grant.id !== req.params.id || grant.expiresAt <= Date.now()) {
    return res.status(401).send('Clip link is invalid or expired. Request a new link in ViceClips.');
  }
  const c = clips.get(req.params.id);
  if (!c || c.status !== 'completed' || !c.filePath) return res.status(404).send('Clip is not ready or has expired.');
  res.download(c.filePath,c.filename);
});

app.use(express.static(path.join(__dirname,'public'),{extensions:['html']}));
app.get('*',(_req,res) => res.sendFile(path.join(__dirname,'public','index.html')));
if (require.main === module) {
  app.listen(PORT,'0.0.0.0',() => console.log('ViceClips listening on port ' + PORT));
}
app.locals.jobs = jobs;
app.locals.clips = clips;
app.locals.downloadTickets = downloadTickets;
app.locals.windowsWorkers = windowsWorkers;
app.locals.workerPairCodes = workerPairCodes;
app.locals.maxUploadBytes = MAX_BYTES;
app.locals.uploadSessions = uploadSessions;
app.locals.uploadChunkBytes = UPLOAD_CHUNK_BYTES;
module.exports = app;
