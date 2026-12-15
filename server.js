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
const { buildSceneSuggestions } = require('./highlight-engine');
const { normalizeTranscriptWords, buildTimedTranscript, validateAiSuggestions, buildAssCaptions } = require('./transcription-engine');
const { getPool, ensureSchema, closePool } = require('./database');
const { promisify } = require('util');
const scryptAsync = promisify(crypto.scrypt);

const app = express();
const PORT = Number(process.env.PORT) || 10000;
const ROOT = path.join(os.tmpdir(), 'viceclips-jobs');
const jobs = new Map();
const clips = new Map();
const voiceoverAssets = new Map();
const highlightJobs = new Map();
const transcriptionJobs = new Map();
const aiHighlightJobs = new Map();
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
app.use(express.json({ limit: '2mb' }));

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

function makeSessionValue(secret, remember, role = 'customer', identity = {}) {
  const expiresAt = Date.now() + (remember ? SESSION_REMEMBER_MS : SESSION_TEMP_MS);
  const safeRole = role === 'owner' ? 'owner' : 'customer';
  const payload = Buffer.from(JSON.stringify({
    exp: expiresAt,
    remembered: !!remember,
    role: safeRole,
    userId: identity.userId || null,
    workspaceId: identity.workspaceId || null
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return { value: payload + '.' + signature, expiresAt, role: safeRole, userId: identity.userId || null, workspaceId: identity.workspaceId || null };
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
      role: payload.role === 'owner' ? 'owner' : payload.role === 'customer' ? 'customer' : 'legacy',
      userId: typeof payload.userId === 'string' ? payload.userId : null,
      workspaceId: typeof payload.workspaceId === 'string' ? payload.workspaceId : null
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
  if (tokenEqual(expected, supplied)) {
    req.userId = null;
    req.workspaceId = 'legacy-shared';
    return next();
  }
  const session = readSession(req, expected);
  if (!session || session.role === 'legacy') return res.status(401).json({ error: 'Enter the ViceClips owner or customer access code to continue.' });
  if (session.userId && session.workspaceId) {
    const pool = getPool();
    if (!pool) return res.status(503).json({ error: 'Database-backed account sessions are unavailable because DATABASE_URL is not configured.' });
    const cookieValue = getCookie(req, SESSION_COOKIE);
    const sessionHash = crypto.createHash('sha256').update(cookieValue).digest();
    pool.query(
      'SELECT m.role FROM vc_sessions s JOIN vc_workspace_members m ON m.user_id = s.user_id WHERE s.token_hash = $1 AND s.user_id = $2 AND m.workspace_id = $3 AND s.expires_at > now() LIMIT 1',
      [sessionHash, session.userId, session.workspaceId]
    ).then(result => {
      if (!result.rows.length) {
        clearSessionCookie(res);
        return res.status(401).json({ error: 'Your account session expired or your workspace access changed. Sign in again.' });
      }
      req.userId = session.userId;
      req.workspaceId = session.workspaceId;
      req.workspaceRole = result.rows[0].role;
      return next();
    }).catch(error => {
      console.error('[database] account session check failed:', error.message);
      return res.status(503).json({ error: 'Account authentication is temporarily unavailable. Check the PostgreSQL connection.' });
    });
    return;
  }
  req.userId = null;
  req.workspaceId = 'legacy-shared';
  return next();
}

function workspaceMatches(req, record) {
  if (!record) return false;
  return (record.workspaceId || 'legacy-shared') === (req.workspaceId || 'legacy-shared');
}

function getWorkspaceRecord(req, collection, id) {
  const record = collection.get(id);
  return workspaceMatches(req, record) ? record : null;
}

async function createDatabaseSession(res, remember, role, identity) {
  const expected = process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '';
  const pool = getPool();
  if (!pool || expected.length < 32) throw new Error('PostgreSQL and VICECLIPS_PRIVATE_ACCESS_TOKEN must be configured before creating an account session.');
  const session = makeSessionValue(expected, remember, role, identity);
  const cookieValue = session.value;
  const tokenHash = crypto.createHash('sha256').update(cookieValue).digest();
  await pool.query(
    'INSERT INTO vc_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, to_timestamp($3 / 1000.0))',
    [identity.userId, tokenHash, session.expiresAt]
  );
  res.setHeader('Set-Cookie', sessionCookieHeader(cookieValue, remember));
  res.setHeader('Cache-Control', 'no-store');
  return session;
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
  for (const [id, task] of highlightJobs) {
    if (now - task.createdAt > TTL_MS && task.status !== 'processing') highlightJobs.delete(id);
  }
  for (const [id, c] of clips) {
    if (now - c.createdAt > TTL_MS && c.status !== 'processing') {
      if (c.dir) fsp.rm(c.dir, { recursive: true, force: true }).catch(() => {});
      clips.delete(id);
    }
  }
  for (const [id, asset] of voiceoverAssets) {
    if (now - asset.createdAt > TTL_MS) {
      if (asset.dir) fsp.rm(asset.dir, { recursive: true, force: true }).catch(() => {});
      voiceoverAssets.delete(id);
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
app.get('/api/health',(_req,res) => res.json({ok:true,service:'ViceClips',version:'1.3.0',downloader:'yt-dlp',smartHighlightScan:'scene-activity-beta',ffmpeg:fs.existsSync(process.env.FFMPEG_PATH || '/usr/bin/ffmpeg'),ytdlp:fs.existsSync(process.env.YTDLP_PATH || '/opt/viceclips-venv/bin/yt-dlp'),deno:fs.existsSync(process.env.DENO_PATH || '/opt/viceclips-tools/deno'),privateApiConfigured:(process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '').length >= 32}));
app.get('/api/config',(_req,res) => res.json({service:'ViceClips',version:'1.3.0',downloader:'yt-dlp',smartHighlightScan:'scene-activity-beta',privateApiConfigured:(process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '').length >= 32,ytdlpConfigured:fs.existsSync(process.env.YTDLP_PATH || '/opt/viceclips-venv/bin/yt-dlp'),denoConfigured:fs.existsSync(process.env.DENO_PATH || '/opt/viceclips-tools/deno')}));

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


function accountSlug(value) {
  const slug = String(value || 'creator').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,36);
  return (slug || 'creator') + '-' + crypto.randomBytes(4).toString('hex');
}

function accountSlug(value) {
  const slug = String(value || 'creator').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,36);
  return (slug || 'creator') + '-' + crypto.randomBytes(4).toString('hex');
}

async function makePasswordHash(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64);
  return ['scrypt', salt, Buffer.from(derived).toString('hex')].join('$');
}

async function verifyPassword(password, encoded) {
  const parts = String(encoded || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !/^[a-f0-9]{32}$/i.test(parts[1]) || !/^[a-f0-9]{128}$/i.test(parts[2])) return false;
  const expected = Buffer.from(parts[2], 'hex');
  const actual = Buffer.from(await scryptAsync(password, parts[1], 64));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

async function createDatabaseSession(res, remember, role, identity) {
  const expected = process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '';
  const pool = getPool();
  if (!pool || expected.length < 32) throw new Error('PostgreSQL and VICECLIPS_PRIVATE_ACCESS_TOKEN must be configured before creating an account session.');
  const session = makeSessionValue(expected, remember, role, identity);
  const tokenHash = crypto.createHash('sha256').update(session.value).digest();
  await pool.query(
    'INSERT INTO vc_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, to_timestamp($3 / 1000.0))',
    [identity.userId, tokenHash, session.expiresAt]
  );
  res.setHeader('Set-Cookie', sessionCookieHeader(session.value, remember));
  res.setHeader('Cache-Control', 'no-store');
  return session;
}

app.get('/api/accounts/status', (_req, res) => {
  res.json({ enabled: !!getPool(), databaseConfigured: !!String(process.env.DATABASE_URL || '').trim() });
});

app.post('/api/accounts/register', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Customer accounts need PostgreSQL. Add DATABASE_URL to the hosting environment and redeploy.' });
  try {
    await ensureSchema();
    const email = String(req.body.email || '').trim().toLowerCase();
    const displayName = String(req.body.displayName || '').trim().slice(0, 60);
    const password = String(req.body.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) throw new Error('Enter a valid email address.');
    if (displayName.length < 2) throw new Error('Enter a name with at least two characters.');
    if (password.length < 12 || password.length > 128) throw new Error('Use a password between 12 and 128 characters.');
    if ((process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '').length < 32) throw new Error('The account signing key is not configured on the server.');
    const passwordHash = await makePasswordHash(password);
    const client = await pool.connect();
    let user, workspace;
    try {
      await client.query('BEGIN');
      const userResult = await client.query(
        'INSERT INTO vc_users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id, email, display_name',
        [email, passwordHash, displayName]
      );
      user = userResult.rows[0];
      const workspaceResult = await client.query(
        'INSERT INTO vc_workspaces (name, slug, owner_user_id) VALUES ($1, $2, $3) RETURNING id, name, slug',
        [displayName + "'s Workspace", accountSlug(displayName), user.id]
      );
      workspace = workspaceResult.rows[0];
      await client.query(
        'INSERT INTO vc_workspace_members (workspace_id, user_id, role, joined_at) VALUES ($1, $2, $3, now())',
        [workspace.id, user.id, 'owner']
      );
      await client.query('INSERT INTO vc_credit_accounts (workspace_id, balance) VALUES ($1, 0)', [workspace.id]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (error.code === '23505') return res.status(409).json({ error: 'An account with that email already exists. Sign in instead.' });
      throw error;
    } finally {
      client.release();
    }
    const remember = req.body.remember !== false;
    const session = await createDatabaseSession(res, remember, 'customer', { userId: user.id, workspaceId: workspace.id });
    res.status(201).json({
      authenticated: true,
      account: { id: user.id, email: user.email, displayName: user.display_name },
      workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
      remembered: remember,
      expiresAt: session.expiresAt,
      emailVerificationRequired: false
    });
  } catch (error) {
    console.error('[accounts] registration failed:', error.message);
    apiError(res, error, 400);
  }
});

app.post('/api/accounts/login', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Customer accounts need PostgreSQL. Add DATABASE_URL to the hosting environment and redeploy.' });
  try {
    await ensureSchema();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!email || !password) throw new Error('Enter your email and password.');
    const userResult = await pool.query(
      'SELECT id, email, display_name, password_hash FROM vc_users WHERE lower(email) = $1 LIMIT 1',
      [email]
    );
    const user = userResult.rows[0];
    if (!user || !user.password_hash || !(await verifyPassword(password, user.password_hash))) {
      return res.status(401).json({ error: 'Email or password is incorrect.' });
    }
    const workspaceResult = await pool.query(
      "SELECT w.id, w.name, w.slug, m.role FROM vc_workspaces w JOIN vc_workspace_members m ON m.workspace_id = w.id WHERE m.user_id = $1 ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, w.created_at ASC LIMIT 1",
      [user.id]
    );
    const workspace = workspaceResult.rows[0];
    if (!workspace) return res.status(403).json({ error: 'This account is not a member of a ViceClips workspace.' });
    const remember = req.body.remember !== false;
    const session = await createDatabaseSession(res, remember, 'customer', { userId: user.id, workspaceId: workspace.id });
    res.json({
      authenticated: true,
      account: { id: user.id, email: user.email, displayName: user.display_name },
      workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug, role: workspace.role },
      remembered: remember,
      expiresAt: session.expiresAt
    });
  } catch (error) {
    console.error('[accounts] sign-in failed:', error.message);
    apiError(res, error, 400);
  }
});

app.get('/api/accounts/me', privateApi, async (req, res) => {
  if (!req.userId || !req.workspaceId || req.workspaceId === 'legacy-shared') {
    return res.status(404).json({ error: 'This session uses invite-code access rather than a personal account.' });
  }
  try {
    const pool = getPool();
    const result = await pool.query(
      'SELECT u.id, u.email, u.display_name, w.id AS workspace_id, w.name AS workspace_name, m.role FROM vc_users u JOIN vc_workspace_members m ON m.user_id = u.id JOIN vc_workspaces w ON w.id = m.workspace_id WHERE u.id = $1 AND w.id = $2 LIMIT 1',
      [req.userId, req.workspaceId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Account workspace not found.' });
    const row = result.rows[0];
    res.json({ account: { id: row.id, email: row.email, displayName: row.display_name }, workspace: { id: row.workspace_id, name: row.workspace_name, role: row.role } });
  } catch (error) {
    apiError(res, error, 503);
  }
});

app.delete('/api/accounts/session', privateApi, async (req, res) => {
  const pool = getPool();
  if (pool && req.userId) {
    const cookieValue = getCookie(req, SESSION_COOKIE);
    const tokenHash = crypto.createHash('sha256').update(cookieValue).digest();
    await pool.query('DELETE FROM vc_sessions WHERE user_id = $1 AND token_hash = $2', [req.userId, tokenHash]).catch(() => {});
  }
  clearSessionCookie(res);
  res.status(204).end();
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
  const recoverExpired = collection => {
    for (const task of collection.values()) {
      if (task.status !== 'processing' && task.status !== 'downloading') continue;
      if (!task.leaseAt || now - task.leaseAt <= 5 * 60 * 1000) continue;
      const owner = windowsWorkers.get(task.assignedWorkerId);
      if (!owner || now - owner.lastSeen > 5 * 60 * 1000) {
        task.status = 'queued';
        task.assignedWorkerId = null;
        task.leaseAt = null;
        task.message = 'The previous worker disconnected. Waiting for the Windows host.';
      }
    }
  };
  recoverExpired(jobs);
  recoverExpired(highlightJobs);
  recoverExpired(transcriptionJobs);
  recoverExpired(clips);

  const download = [...jobs.values()].find(item =>
    item.engine === 'windows' && item.status === 'queued' &&
    (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (download) {
    download.status = 'downloading';
    download.assignedWorkerId = req.worker.id;
    download.leaseAt = now;
    download.stage = 'Starting on Windows';
    download.message = 'Windows helper accepted the job';
    return res.json({ job: {
      jobType: 'download',
      id: download.id, url: download.url, mode: download.mode, audioOnly: download.audioOnly,
      quality: download.quality, format: download.format, audioQuality: download.audioQuality,
      options: download.options
    } });
  }

  const analysis = [...highlightJobs.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (analysis) {
    analysis.status = 'processing';
    analysis.assignedWorkerId = req.worker.id;
    analysis.leaseAt = now;
    analysis.progress = 5;
    analysis.message = 'Scanning visual scene changes on the Windows host';
    const source = jobs.get(analysis.sourceId);
    return res.json({ job: {
      jobType: 'analysis',
      id: analysis.id,
      sourceId: analysis.sourceId,
      sourceFilename: source?.filename || 'source.mp4'
    } });
  }

  const transcription = [...transcriptionJobs.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (transcription) {
    transcription.status = 'processing';
    transcription.assignedWorkerId = req.worker.id;
    transcription.leaseAt = now;
    transcription.progress = 3;
    transcription.message = 'Preparing audio for timestamped transcription';
    const source = jobs.get(transcription.sourceId);
    return res.json({ job: {
      jobType: 'transcription',
      id: transcription.id,
      sourceId: transcription.sourceId,
      sourceFilename: source?.filename || 'source.mp4'
    } });
  }

  const clip = [...clips.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (clip) {
    clip.status = 'processing';
    clip.assignedWorkerId = req.worker.id;
    clip.leaseAt = now;
    clip.progress = 5;
    clip.message = 'Preparing local clip render';
    const source = jobs.get(clip.sourceId);
    return res.json({ job: {
      jobType: 'clip',
      id: clip.id,
      sourceId: clip.sourceId,
      sourceFilename: source?.filename || 'source.mp4',
      start: clip.start,
      end: clip.end,
      aspectRatio: clip.aspectRatio,
      layout: clip.layout,
      overlayText: clip.overlayText,
      overlayColor: clip.overlayColor,
      audioEnhance: clip.audioEnhance,
      focalX: Number.isFinite(clip.focalX) ? clip.focalX : 50,
      smartReframe: clip.smartReframe === true,
      brollSourceId: clip.brollSourceId || '',
      brollSourceFilename: clip.brollSourceId ? (jobs.get(clip.brollSourceId)?.filename || 'broll.mp4') : '',
      brollSourceStart: Number(clip.brollSourceStart) || 0,
      brollAt: Number(clip.brollAt) || 0,
      brollDuration: Number(clip.brollDuration) || 0,
      voiceoverAssetId: clip.voiceoverAssetId || '',
      voiceoverAt: Number(clip.voiceoverAt) || 0,
      voiceoverVolume: Number.isFinite(clip.voiceoverVolume) ? clip.voiceoverVolume : 1,
      transcriptionId: clip.transcriptionId || '',
      captionStyle: clip.captionStyle || 'karaoke'
    } });
  }

  res.json({ job: null });
});

app.get('/api/worker/highlights/:id/source', windowsWorkerApi, (req, res) => {
  const task = getWorkspaceRecord(req, highlightJobs, req.params.id);
  const source = task && jobs.get(task.sourceId);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this highlight scan is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/highlights/:id/progress', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  const progress = Number(req.body.progress);
  if (Number.isFinite(progress)) task.progress = Math.min(99, Math.max(task.progress || 0, progress));
  task.message = String(req.body.message || 'Scanning visual scene changes').slice(0, 180);
  task.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/highlights/:id/result', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  try {
    const duration = Number(req.body.duration);
    const suggestions = buildSceneSuggestions({
      sceneTimes: req.body.sceneTimes,
      duration,
      clipCount: task.clipCount,
      clipSeconds: task.clipSeconds
    });
    task.duration = duration;
    task.sceneCount = Array.isArray(req.body.sceneTimes) ? req.body.sceneTimes.length : 0;
    task.suggestions = suggestions;
    task.progress = 100;
    task.status = 'completed';
    task.message = suggestions.length
      ? 'Visual activity scan complete. Review the suggested moments.'
      : 'The scan finished, but no strong scene changes were found.';
    task.finishedAt = Date.now();
    task.leaseAt = Date.now();
    res.json({ ok: true, suggestions: suggestions.length });
  } catch (error) {
    res.status(400).json({ error: error.message || 'The scan result was invalid.' });
  }
});

app.post('/api/worker/highlights/:id/fail', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  task.status = 'failed';
  task.error = String(req.body.error || 'The Windows host could not scan this source.').slice(0, 360);
  task.message = task.error;
  task.finishedAt = Date.now();
  task.leaseAt = Date.now();
  res.json({ ok: true });
});


app.get('/api/worker/transcriptions/:id/source', windowsWorkerApi, (req, res) => {
  const task = getWorkspaceRecord(req, transcriptionJobs, req.params.id);
  const source = task && jobs.get(task.sourceId);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this transcription is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/transcriptions/:id/progress', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  const duration = Number(req.body.duration);
  const chunkCount = Number(req.body.chunkCount);
  if (Number.isFinite(duration) && duration > 0) task.duration = duration;
  if (Number.isInteger(chunkCount) && chunkCount > 0 && chunkCount <= 360) task.chunkCount = chunkCount;
  task.message = String(req.body.message || 'Extracting speech audio').slice(0, 180);
  task.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/transcriptions/:id/chunks', windowsWorkerApi, async (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'VICECLIPS_GROQ_API_KEY is not configured on the hosting service.' });
  const index = Number(req.get('X-ViceClips-Chunk-Index'));
  const offsetSeconds = Number(req.get('X-ViceClips-Chunk-Offset-Seconds'));
  if (!Number.isInteger(index) || index !== task.nextChunkIndex || index < 0 || index >= 360) {
    return res.status(409).json({ error: 'Transcription audio chunks arrived out of order. Retry the transcription.' });
  }
  if (!Number.isFinite(offsetSeconds) || offsetSeconds < 0 || offsetSeconds > 24 * 60 * 60) {
    return res.status(400).json({ error: 'The audio chunk timestamp is invalid.' });
  }
  const maxBytes = 22 * 1024 * 1024;
  const parts = [];
  let received = 0;
  try {
    for await (const part of req) {
      received += part.length;
      if (received > maxBytes) throw new Error('An audio chunk exceeded 22 MB. Retry with shorter audio chunks.');
      parts.push(part);
    }
    if (received < 128) throw new Error('The audio chunk is empty or invalid.');
    const form = new FormData();
    form.append('file', new Blob([Buffer.concat(parts)], { type: 'audio/flac' }), 'viceclips-audio-' + index + '.flac');
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'word');
    form.append('timestamp_granularities[]', 'segment');
    form.append('temperature', '0');
    if (task.language) form.append('language', task.language);
    const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey },
      body: form,
      signal: AbortSignal.timeout(180000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The speech service returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'Speech transcription failed (' + response.status + ').');
    }
    const normalized = normalizeTranscriptWords(data, offsetSeconds);
    if (!normalized.length && String(data.text || '').trim()) {
      throw new Error('The speech service returned text without word timestamps. Please retry the transcription.');
    }
    task.words.push(...normalized);
    if (String(data.text || '').trim()) task.transcriptText += (task.transcriptText ? ' ' : '') + String(data.text).trim();
    task.nextChunkIndex += 1;
    task.progress = task.chunkCount
      ? Math.min(92, 8 + Math.round(task.nextChunkIndex / task.chunkCount * 82))
      : Math.min(92, task.progress + 8);
    task.message = 'Transcribed audio chunk ' + task.nextChunkIndex + (task.chunkCount ? ' of ' + task.chunkCount : '');
    task.leaseAt = Date.now();
    res.json({ ok: true, chunkIndex: index, words: normalized.length, progress: task.progress });
  } catch (error) {
    task.status = 'failed';
    task.error = String(error && error.message || 'The speech chunk could not be transcribed.').slice(0, 360);
    task.message = task.error;
    task.finishedAt = Date.now();
    res.status(400).json({ error: task.error });
  }
});

app.post('/api/worker/transcriptions/:id/complete', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  if (!task.words.length) {
    task.status = 'failed';
    task.error = 'No speech words were detected in this source.';
    task.message = task.error;
    task.finishedAt = Date.now();
    return res.status(422).json({ error: task.error });
  }
  task.words.sort((a, b) => a.start - b.start);
  task.status = 'completed';
  task.progress = 100;
  task.message = 'Transcript and word timestamps are ready.';
  task.finishedAt = Date.now();
  task.leaseAt = Date.now();
  res.json({ ok: true, words: task.words.length });
});

app.post('/api/worker/transcriptions/:id/fail', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  task.status = 'failed';
  task.error = String(req.body.error || 'The Windows host could not transcribe this source.').slice(0, 360);
  task.message = task.error;
  task.finishedAt = Date.now();
  res.json({ ok: true });
});


app.post('/api/worker/clips/:id/reframe', windowsWorkerApi, async (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id || clip.smartReframe !== true) {
    return res.status(404).json({ error: 'AI Reframe is not enabled for this assigned clip.' });
  }
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'VICECLIPS_GROQ_API_KEY is not configured on the hosting service.' });
  const frames = Array.isArray(req.body.frames) ? req.body.frames : [];
  if (frames.length < 2 || frames.length > 3) return res.status(400).json({ error: 'AI Reframe requires two or three sampled frames.' });
  try {
    const imageParts = [];
    const sampleTimes = [];
    for (let index = 0; index < frames.length; index++) {
      const frame = frames[index];
      const time = Number(frame.time);
      const encoded = String(frame.imageBase64 || '');
      if (!Number.isFinite(time) || time < 0 || time > clip.duration || encoded.length > 750000) {
        throw new Error('A sampled frame has invalid timing or size.');
      }
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length < 100 || bytes.length > 550000 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
        throw new Error('A sampled frame is not a valid JPEG image.');
      }
      sampleTimes.push(time);
      imageParts.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + bytes.toString('base64') } });
    }
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen/qwen3.8-27b',
        temperature: 0.1,
        max_completion_tokens: 700,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are a video reframing assistant. Inspect the supplied video frames in chronological order. Identify the main visible person or the central gameplay/action subject that should stay inside a vertical crop. For each image return its index and center_x as a number from 0 to 1 representing the horizontal center of the subject in the full frame. Prefer the main active subject over decorative UI, subtitles or background. If no clear person exists, choose the visual action center. Never invent an off-screen subject. Return JSON only: {"frames":[{"index":0,"center_x":0.5,"confidence":0.8}]}'
          },
          { role: 'user', content: [{ type: 'text', text: 'These are three chronological samples from a ' + clip.duration.toFixed(1) + ' second clip. Keep the same main subject or gameplay action centered through the clip. Return one horizontal center for each supplied frame in the same order.' }].concat(imageParts) }
        ]
      }),
      signal: AbortSignal.timeout(90000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The vision service returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'The vision model request failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let parsed;
    try { parsed = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('The vision model did not return valid framing data.'); }
    const returned = Array.isArray(parsed && parsed.frames) ? parsed.frames : [];
    const points = sampleTimes.map((time, index) => {
      const result = returned.find(item => Number(item.index) === index) || returned[index] || {};
      const centerX = Number(result.center_x);
      const confidence = Number(result.confidence);
      if (!Number.isFinite(centerX) || centerX < 0 || centerX > 1) throw new Error('The vision model returned an invalid subject position.');
      return { time, centerX: Math.round(centerX * 1000) / 1000, confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5 };
    });
    clip.reframePoints = points;
    res.json({ ok: true, points });
  } catch (error) {
    res.status(502).json({ error: String(error && error.message || 'AI Reframe could not analyze these frames.').slice(0, 300) });
  }
});

app.get('/api/worker/clips/:id/captions', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const transcript = clip && clip.transcriptionId ? transcriptionJobs.get(clip.transcriptionId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !transcript || transcript.status !== 'completed' || transcript.sourceId !== clip.sourceId) {
    return res.status(404).json({ error: 'A completed matching transcript is required to render captions.' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.type('text/plain; charset=utf-8').send(buildAssCaptions(transcript.words, {
    clipStart: clip.start,
    clipEnd: clip.end,
    style: clip.captionStyle
  }));
});



app.get('/api/worker/clips/:id/voiceover-source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const asset = clip && clip.voiceoverAssetId ? voiceoverAssets.get(clip.voiceoverAssetId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !asset || !asset.filePath || !fs.existsSync(asset.filePath)) {
    return res.status(404).json({ error: 'The selected voiceover WAV is no longer available.' });
  }
  sendInlineMedia(res, asset.filePath);
});

app.get('/api/worker/clips/:id/broll-source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const source = clip && clip.brollSourceId ? jobs.get(clip.brollSourceId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
    return res.status(404).json({ error: 'The B-roll video for this render is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.get('/api/worker/clips/:id/source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const source = clip && jobs.get(clip.sourceId);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this clip render is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/clips/:id/progress', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  const progress = Number(req.body.progress);
  if (Number.isFinite(progress)) clip.progress = Math.min(99, Math.max(clip.progress || 0, progress));
  clip.message = String(req.body.message || 'Rendering on the Windows host').slice(0, 180);
  clip.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/clips/:id/fail', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  clip.status = 'failed';
  clip.error = String(req.body.error || 'The Windows host could not render this clip.').slice(0, 360);
  clip.message = clip.error;
  clip.finishedAt = Date.now();
  clip.leaseAt = Date.now();
  res.json({ ok: true });
});

app.put('/api/worker/clips/:id/file', windowsWorkerApi, async (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  const expectedBytes = Number(req.get('Content-Length'));
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 12 || expectedBytes > MAX_BYTES) {
    return res.status(413).json({ error: 'The rendered clip must be between 12 bytes and 1 GB.' });
  }
  const target = path.join(clip.dir, 'rendered.mp4');
  const temporary = target + '.' + crypto.randomUUID() + '.part';
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > MAX_BYTES || received > expectedBytes) return callback(new Error('The rendered clip exceeded its declared size or the 1 GB limit.'));
      callback(null, chunk);
    }
  });
  try {
    await pipeline(req, limiter, fs.createWriteStream(temporary, { flags: 'wx' }));
    const stat = await fsp.stat(temporary);
    if (!stat.isFile() || stat.size !== expectedBytes || stat.size < 12) throw new Error('The rendered clip size did not match its Content-Length.');
    if (!await hasSupportedVideoSignature(temporary, 'mp4')) throw new Error('The Windows host returned a file that is not a valid MP4 container.');
    await probeUploadedVideo(temporary);
    await fsp.rename(temporary, target);
    clip.filePath = target;
    clip.filename = clip.filename || ('ViceClips-' + clip.id + '.mp4');
    clip.progress = 100;
    clip.status = 'completed';
    clip.message = 'Your clip is ready';
    clip.finishedAt = Date.now();
    clip.leaseAt = Date.now();
    res.json({ ok: true, filename: clip.filename, bytes: stat.size });
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    res.status(400).json({ error: error.message || 'The rendered clip upload failed.' });
  }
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
    uploadSessions.set(id, {id,dir,temporary,filename,extension,signature:type.signature,expectedBytes,receivedBytes:0,createdAt:Date.now(),uploading:false,workspaceId:req.workspaceId || 'legacy-shared'});
    res.status(201).json({id,chunkBytes:UPLOAD_CHUNK_BYTES,maxBytes:MAX_BYTES});
  } catch (error) { apiError(res,error,400); }
});
app.put('/api/imports/:id/chunk', privateApi, async (req, res) => {
  const session = getWorkspaceRecord(req, uploadSessions, req.params.id);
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
      id:session.id, dir:session.dir, url:'Uploaded from this device', engine:'upload', sourceKind:'upload', workspaceId:session.workspaceId || 'legacy-shared',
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
      id, dir, url:'Uploaded from this device', engine:'upload', sourceKind:'upload', workspaceId:req.workspaceId || 'legacy-shared',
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
    const job = {id,dir,url,mode:audioOnly?'audio':'video',audioOnly,quality,format,audioQuality,options,engine,status:'queued',progress:0,title:'Preparing source',message:engine === 'windows' ? 'Waiting for Windows helper' : 'Waiting in queue',createdAt:Date.now(),workspaceId:req.workspaceId || 'legacy-shared'};
    jobs.set(id,job);
    if (engine === 'server') { queue.push(id); runNext(); }
    res.status(202).json({id,status:job.status});
  } catch(e) { apiError(res,e,400); }
});
app.get('/api/status/:id',privateApi,(req,res) => {
  const j = getWorkspaceRecord(req, jobs, req.params.id);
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
app.post('/api/highlights', privateApi, async (req, res) => {
  try {
    if (req.body.rightsConfirmed !== true) throw new Error('Confirm that you own this source or have permission to analyze and edit it.');
    const sourceId = String(req.body.sourceId || '');
    const source = getWorkspaceRecord(req, jobs, sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const clipCount = Number(req.body.clipCount || 5);
    const clipSeconds = Number(req.body.clipSeconds || 30);
    if (!Number.isInteger(clipCount) || clipCount < 1 || clipCount > 10) throw new Error('Choose between 1 and 10 suggested clips.');
    if (!Number.isFinite(clipSeconds) || clipSeconds < 10 || clipSeconds > 90) throw new Error('Choose a clip length between 10 and 90 seconds.');
    const id = crypto.randomUUID();
    const task = {
      id, sourceId, clipCount, clipSeconds, workspaceId:req.workspaceId || 'legacy-shared',
      status: 'queued', progress: 0, message: onlineWindowsWorkers().length
        ? 'Waiting for the Windows host'
        : 'Waiting for the Windows host to reconnect',
      createdAt: Date.now()
    };
    highlightJobs.set(id, task);
    res.status(202).json({ id, status: task.status, message: task.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/highlights/:id', privateApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Highlight scan not found or expired.' });
  res.json({
    id: task.id, sourceId: task.sourceId, status: task.status,
    progress: task.progress || 0, message: task.message || '',
    error: task.error || null, duration: task.duration || null,
    sceneCount: task.sceneCount || 0, suggestions: task.suggestions || []
  });
});



function groqApiKey() {
  return String(process.env.VICECLIPS_GROQ_API_KEY || process.env.GROQ_API_KEY || '').trim();
}

async function runAiHighlightAnalysis(task) {
  const apiKey = groqApiKey();
  if (!apiKey) {
    task.status = 'failed';
    task.error = 'AI features are not configured yet. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.';
    task.finishedAt = Date.now();
    return;
  }
  try {
    task.progress = 10;
    task.message = 'Preparing timestamped transcript for AI review';
    const segments = buildTimedTranscript(task.transcription.words, 14);
    const transcript = segments.map(item =>
      '[' + item.start.toFixed(1) + '-' + item.end.toFixed(1) + '] ' + item.text
    ).join('\n');
    const prompt = {
      content_type: task.contentType,
      instructions: task.instructions || 'Find the most compelling moments for short-form social video.',
      video_duration_seconds: task.transcription.duration,
      requested_clip_count: task.clipCount,
      preferred_clip_seconds: task.clipSeconds,
      transcript
    };
    task.progress = 25;
    task.message = 'AI is evaluating hooks, context, reactions and payoffs';
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.2,
        max_completion_tokens: 3500,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are ViceClips, an expert short-form video editor. Analyze only the supplied timestamped transcript. Pick moments with a clear hook, interesting idea, humor, surprise, emotion, useful insight, strong reaction, setup and payoff. Preserve enough context; do not invent events or timestamps. Return JSON only with a suggestions array. Each item must contain start_seconds, end_seconds, score (0-100), title, reason and category. Use timestamps that cover the exact evidence in the transcript. Each clip must be 10 to 90 seconds and must fit inside the source duration. Prefer distinct non-overlapping moments.'
          },
          { role: 'user', content: JSON.stringify(prompt) }
        ]
      }),
      signal: AbortSignal.timeout(120000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The AI provider returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'The AI highlight model request failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let parsed;
    try { parsed = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('The AI highlight model did not return valid JSON.'); }
    task.suggestions = validateAiSuggestions(parsed, task.transcription.duration, task.clipCount, task.clipSeconds);
    task.progress = 100;
    task.status = 'completed';
    task.message = task.suggestions.length
      ? 'AI found ' + task.suggestions.length + ' moments. Review each one before exporting.'
      : 'The transcript was analyzed, but no suitable moments were returned. Try different instructions.';
    task.finishedAt = Date.now();
  } catch (error) {
    task.status = 'failed';
    task.error = String(error && error.message || 'AI highlight analysis failed.').slice(0, 360);
    task.message = task.error;
    task.finishedAt = Date.now();
  }
}

app.get('/api/ai/status', privateApi, (_req, res) => {
  res.json({ groqConfigured: !!groqApiKey(), transcription: !!groqApiKey(), semanticHighlights: !!groqApiKey() });
});

app.post('/api/transcriptions', privateApi, async (req, res) => {
  try {
    if (req.body.rightsConfirmed !== true) throw new Error('Confirm that you have the rights to transcribe and edit this video.');
    if (!groqApiKey()) return res.status(503).json({ error: 'AI speech is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
    const sourceId = String(req.body.sourceId || '');
    const source = jobs.get(sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const language = String(req.body.language || '').trim().toLowerCase();
    if (language && !/^[a-z]{2,3}$/.test(language)) throw new Error('Choose a valid language code.');
    const existing = [...transcriptionJobs.values()].find(item =>
      item.sourceId === sourceId && workspaceMatches(req, item) && ['queued', 'processing', 'completed'].includes(item.status) && Date.now() - item.createdAt < TTL_MS
    );
    if (existing && existing.status !== 'failed') {
      return res.status(200).json({ id: existing.id, status: existing.status, reused: true });
    }
    const id = crypto.randomUUID();
    const task = {
      id, sourceId, language, workspaceId:req.workspaceId || 'legacy-shared', status: 'queued', progress: 0, message: 'Waiting for your Windows host',
      words: [], transcriptText: '', duration: 0, chunkCount: 0, nextChunkIndex: 0,
      createdAt: Date.now()
    };
    transcriptionJobs.set(id, task);
    res.status(202).json({ id, status: task.status, message: task.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/transcriptions/:id', privateApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Transcription not found or expired.' });
  res.json({
    id: task.id, sourceId: task.sourceId, status: task.status,
    progress: task.progress || 0, message: task.message || '', error: task.error || null,
    duration: task.duration || 0, transcriptText: task.transcriptText || '',
    words: task.words || [], chunkCount: task.chunkCount || 0
  });
});

app.post('/api/ai-highlights', privateApi, async (req, res) => {
  try {
    if (!groqApiKey()) return res.status(503).json({ error: 'AI highlights are not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
    const transcriptionId = String(req.body.transcriptionId || '');
    const transcription = getWorkspaceRecord(req, transcriptionJobs, transcriptionId);
    if (!transcription || transcription.status !== 'completed' || !transcription.words.length) {
      throw new Error('Generate a transcript for this video before asking AI to find highlights.');
    }
    const clipCount = Number(req.body.clipCount || 5);
    const clipSeconds = Number(req.body.clipSeconds || 30);
    if (!Number.isInteger(clipCount) || clipCount < 1 || clipCount > 10) throw new Error('Choose between 1 and 10 highlights.');
    if (!Number.isFinite(clipSeconds) || clipSeconds < 10 || clipSeconds > 90) throw new Error('Choose a clip length between 10 and 90 seconds.');
    const contentType = String(req.body.contentType || 'general').slice(0, 32);
    const instructions = String(req.body.instructions || '').trim().slice(0, 500);
    const id = crypto.randomUUID();
    const task = {
      id, transcriptionId, transcription, clipCount, clipSeconds, contentType, instructions, workspaceId:req.workspaceId || 'legacy-shared',
      status: 'processing', progress: 0, message: 'Starting AI analysis', suggestions: [], createdAt: Date.now()
    };
    aiHighlightJobs.set(id, task);
    res.status(202).json({ id, status: task.status });
    setImmediate(() => runAiHighlightAnalysis(task));
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/ai-highlights/:id', privateApi, (req, res) => {
  const task = getWorkspaceRecord(req, aiHighlightJobs, req.params.id);
  if (!task) return res.status(404).json({ error: 'AI highlight analysis not found or expired.' });
  res.json({
    id: task.id, transcriptionId: task.transcriptionId, status: task.status,
    progress: task.progress || 0, message: task.message || '', error: task.error || null,
    suggestions: task.suggestions || []
  });
});



app.post('/api/social/copy', privateApi, async (req, res) => {
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'AI social copy is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
  try {
    const moment = String(req.body.moment || '').trim().slice(0, 800);
    if (!moment) throw new Error('Describe the clip or moment first.');
    const platform = String(req.body.platform || 'TikTok');
    const allowedPlatforms = ['TikTok','YouTube Shorts','Instagram Reels','Facebook Reels','LinkedIn','X'];
    if (!allowedPlatforms.includes(platform)) throw new Error('Choose a supported social platform.');
    const contentType = String(req.body.contentType || 'general').slice(0, 32);
    const sourceTitle = String(req.body.sourceTitle || '').slice(0, 100);
    const tone = String(req.body.tone || 'engaging, natural and not clickbait').slice(0, 120);
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.55,
        max_completion_tokens: 1800,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are a professional social video producer. Write accurate, platform-native social copy based only on the user-provided moment. Never invent events, statistics, quotes or claims. Make the hook specific, avoid generic clickbait, and respect platform tone. Return JSON only with: title (one short title), caption (platform-ready caption/description), hashtags (array of 3-8 relevant tags, without duplicate tags), hooks (array of 5 distinct short opening hooks).'
          },
          {
            role: 'user',
            content: JSON.stringify({ platform, contentType, sourceTitle, moment, tone })
          }
        ]
      }),
      signal: AbortSignal.timeout(90000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The social copy model returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'AI social copy failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let generated;
    try { generated = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('AI social copy did not return valid JSON.'); }
    const hashtags = Array.isArray(generated && generated.hashtags)
      ? generated.hashtags.map(tag => String(tag).replace(/^#+/,'').replace(/[^A-Za-z0-9_]/g,'')).filter(Boolean).slice(0,8)
      : [];
    const hooks = Array.isArray(generated && generated.hooks)
      ? generated.hooks.map(hook => String(hook).trim().slice(0,180)).filter(Boolean).slice(0,5)
      : [];
    const title = String(generated && generated.title || '').trim().slice(0,140);
    const caption = String(generated && generated.caption || '').trim().slice(0,1800);
    if (!title || !caption) throw new Error('The AI social copy response was missing a title or caption.');
    res.json({ title, caption, hashtags: hashtags.map(tag => '#' + tag), hooks, platform });
  } catch (error) {
    apiError(res, error, 400);
  }
});

function splitSpeechText(value, limit = 180) {
  const words = String(value || '').trim().split(/\s+/).filter(Boolean);
  const chunks = [];
  let current = '';
  for (const word of words) {
    if (word.length > limit) throw new Error('A word in the voiceover text is too long to synthesize.');
    const candidate = current ? current + ' ' + word : word;
    if (candidate.length > limit && current) {
      chunks.push(current);
      current = word;
    } else current = candidate;
  }
  if (current) chunks.push(current);
  return chunks;
}

app.post('/api/voiceovers', privateApi, async (req, res) => {
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'Voiceover AI is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
  try {
    const originalText = String(req.body.text || '').trim().slice(0, 800);
    if (!originalText) throw new Error('Enter narration text first.');
    const language = String(req.body.language || 'en').toLowerCase();
    if (!['en', 'ar'].includes(language)) throw new Error('Choose English or Arabic (Saudi) voice output.');
    const englishVoices = ['autumn','diana','hannah','austin','daniel','troy'];
    const arabicVoices = ['abdullah','fahad','sultan','lulwa','noura','aisha'];
    const allowedVoices = language === 'ar' ? arabicVoices : englishVoices;
    const voice = String(req.body.voice || (language === 'ar' ? 'noura' : 'hannah')).toLowerCase();
    if (!allowedVoices.includes(voice)) throw new Error('Choose a voice supported for the selected language.');
    let outputText = originalText;
    const shouldTranslate = req.body.translate === true;
    if (shouldTranslate) {
      const translateResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/gpt-oss-20b',
          temperature: 0.1,
          max_completion_tokens: 1200,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'Translate the supplied narration faithfully into ' + (language === 'ar' ? 'Saudi Arabic' : 'natural English') + '. Preserve names, numbers, tone and meaning. Return JSON only as {"translated_text":"..."}.' },
            { role: 'user', content: originalText }
          ]
        }),
        signal: AbortSignal.timeout(90000)
      });
      const raw = await translateResponse.text();
      let data;
      try { data = JSON.parse(raw); } catch { throw new Error('The translation service returned an invalid response.'); }
      if (!translateResponse.ok) {
        const message = data && data.error && data.error.message;
        throw new Error(message || 'The translation request failed (' + translateResponse.status + ').');
      }
      const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      let translated;
      try { translated = typeof answer === 'string' ? JSON.parse(answer) : answer; }
      catch { throw new Error('The translation model did not return valid JSON.'); }
      outputText = String(translated && translated.translated_text || '').trim().slice(0, 1200);
      if (!outputText) throw new Error('The translation model returned empty text.');
    }
    const chunks = splitSpeechText(outputText, 180);
    if (chunks.length > 5) throw new Error('Voiceover text is too long. Use 800 characters or fewer.');
    const model = language === 'ar' ? 'canopylabs/orpheus-arabic-saudi' : 'canopylabs/orpheus-v1-english';
    const audioChunks = [];
    for (let index = 0; index < chunks.length; index++) {
      const speechResponse = await fetch('https://api.groq.com/openai/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: chunks[index], voice, response_format: 'wav' }),
        signal: AbortSignal.timeout(90000)
      });
      if (!speechResponse.ok) {
        const message = await speechResponse.text();
        throw new Error('Voice generation failed for segment ' + (index + 1) + ': ' + message.slice(0, 220));
      }
      const audio = Buffer.from(await speechResponse.arrayBuffer());
      if (audio.length < 100 || audio.length > 12 * 1024 * 1024) throw new Error('The generated voice segment had an invalid size.');
      audioChunks.push({ index, text: chunks[index], audioBase64: audio.toString('base64') });
    }
    res.json({ originalText, outputText, language, voice, model, format: 'wav', chunks: audioChunks });
  } catch (error) {
    apiError(res, error, 400);
  }
});


app.post('/api/voiceover-assets', privateApi, async (req, res) => {
  const expectedBytes = Number(req.get('Content-Length'));
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 128 || expectedBytes > 15 * 1024 * 1024) {
    return res.status(413).json({ error: 'A voiceover WAV file must be between 128 bytes and 15 MB.' });
  }
  const contentType = String(req.get('Content-Type') || '').toLowerCase().split(';')[0].trim();
  if (!['audio/wav','audio/x-wav','application/octet-stream'].includes(contentType)) {
    return res.status(415).json({ error: 'Upload a WAV voiceover file.' });
  }
  const id = crypto.randomUUID();
  const dir = path.join(ROOT, 'voiceover-' + id);
  const target = path.join(dir, 'voiceover.wav');
  await fsp.mkdir(dir, { recursive: true });
  let received = 0;
  const chunks = [];
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > expectedBytes || received > 15 * 1024 * 1024) return callback(new Error('Voiceover upload exceeded its size limit.'));
      chunks.push(chunk);
      callback();
    }
  });
  try {
    await pipeline(req, limiter);
    if (received !== expectedBytes) throw new Error('Voiceover upload size did not match Content-Length.');
    const buffer = Buffer.concat(chunks);
    if (buffer.toString('ascii',0,4) !== 'RIFF' || buffer.toString('ascii',8,12) !== 'WAVE') {
      throw new Error('The uploaded file is not a valid WAV audio file.');
    }
    await fsp.writeFile(target, buffer, { flag: 'wx' });
    const displayName = cleanUploadFilename(req.get('X-ViceClips-Filename') || 'voiceover.wav');
    const asset = { id, dir, filePath: target, filename: displayName, bytes: received, createdAt: Date.now(), workspaceId:req.workspaceId || 'legacy-shared' };
    voiceoverAssets.set(id, asset);
    res.status(201).json({ id, filename: displayName, bytes: received, expiresInSeconds: Math.floor(TTL_MS / 1000) });
  } catch (error) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    apiError(res, error, 400);
  }
});

app.post('/api/clip', privateApi, async (req, res) => {
  try {
    const sourceId = String(req.body.sourceId || '');
    const source = jobs.get(sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const start = Number(req.body.start);
    const end = Number(req.body.end);
    const duration = end - start;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || duration < 1 || duration > 180) {
      throw new Error('Choose a clip between 1 and 180 seconds with a valid start and end.');
    }
    const aspectRatio = String(req.body.aspectRatio || '9:16');
    if (!['9:16', '1:1', '16:9'].includes(aspectRatio)) throw new Error('Choose 9:16, 1:1 or 16:9 output.');
    const layout = String(req.body.layout || 'fill');
    if (!['fill', 'fit'].includes(layout)) throw new Error('Choose a supported framing layout.');
    const overlayText = String(req.body.overlayText || '').trim().slice(0, 100);
    const overlayColor = String(req.body.overlayColor || '#ffffff');
    if (!/^#[0-9a-f]{6}$/i.test(overlayColor)) throw new Error('Choose a valid overlay colour.');
    const audioEnhance = req.body.audioEnhance === true;
    const focalX = Number(req.body.focalX === undefined ? 50 : req.body.focalX);
    if (!Number.isFinite(focalX) || focalX < 0 || focalX > 100) throw new Error('Focus position must be between 0 and 100.');
    const smartReframe = req.body.smartReframe === true;
    if (smartReframe && !groqApiKey()) throw new Error('AI Reframe needs VICECLIPS_GROQ_API_KEY configured by the owner.');
    const brollSourceId = String(req.body.brollSourceId || '');
    let brollSourceStart = 0;
    let brollAt = 0;
    let brollDuration = 0;
    if (brollSourceId) {
      const brollSource = getWorkspaceRecord(req, jobs, brollSourceId);
      if (!brollSource || brollSource.status !== 'completed' || !brollSource.filePath || brollSource.audioOnly) {
        throw new Error('Choose a completed video source for B-roll.');
      }
      if (brollSourceId === sourceId) throw new Error('Choose a different video for B-roll.');
      brollSourceStart = Number(req.body.brollSourceStart || 0);
      brollAt = Number(req.body.brollAt || 0);
      brollDuration = Number(req.body.brollDuration || 6);
      if (!Number.isFinite(brollSourceStart) || brollSourceStart < 0) throw new Error('B-roll source start must be 0 seconds or greater.');
      if (!Number.isFinite(brollAt) || brollAt < 0 || brollAt >= duration) throw new Error('B-roll must start inside the clip.');
      if (!Number.isFinite(brollDuration) || brollDuration < 1 || brollDuration > 30 || brollAt + brollDuration > duration) {
        throw new Error('B-roll must last 1 to 30 seconds and finish before the clip ends.');
      }
    }
    const voiceoverAssetId = String(req.body.voiceoverAssetId || '');
    let voiceoverAt = 0;
    let voiceoverVolume = 1;
    if (voiceoverAssetId) {
      const voiceoverAsset = getWorkspaceRecord(req, voiceoverAssets, voiceoverAssetId);
      if (!voiceoverAsset || !voiceoverAsset.filePath || Date.now() - voiceoverAsset.createdAt > TTL_MS) {
        throw new Error('Choose a recently generated voiceover WAV segment.');
      }
      voiceoverAt = Number(req.body.voiceoverAt || 0);
      voiceoverVolume = Number(req.body.voiceoverVolume === undefined ? 1 : req.body.voiceoverVolume);
      if (!Number.isFinite(voiceoverAt) || voiceoverAt < 0 || voiceoverAt >= duration) throw new Error('Voiceover start must be inside the clip.');
      if (!Number.isFinite(voiceoverVolume) || voiceoverVolume < 0 || voiceoverVolume > 2) throw new Error('Voiceover volume must be between 0 and 2.');
    }
    const transcriptionId = String(req.body.transcriptionId || '');
    const captionStyle = String(req.body.captionStyle || 'karaoke').toLowerCase();
    if (!['karaoke', 'bold', 'clean'].includes(captionStyle)) throw new Error('Choose a supported caption style.');
    if (transcriptionId) {
      const transcript = getWorkspaceRecord(req, transcriptionJobs, transcriptionId);
      if (!transcript || transcript.status !== 'completed' || transcript.sourceId !== sourceId || !transcript.words.length) {
        throw new Error('Choose a completed transcript for this exact source video.');
      }
    }
    const id = crypto.randomUUID();
    const dir = path.join(ROOT, 'clip-' + id);
    await fsp.mkdir(dir, { recursive: true });
    const clip = {
      id, dir, sourceId, start, end, duration, aspectRatio, layout, workspaceId:req.workspaceId || 'legacy-shared',
      overlayText, overlayColor, audioEnhance, focalX, smartReframe, brollSourceId, brollSourceStart, brollAt, brollDuration, voiceoverAssetId, voiceoverAt, voiceoverVolume, transcriptionId, captionStyle,
      status: 'queued', progress: 0,
      message: onlineWindowsWorkers().length
        ? 'Queued for local Windows rendering'
        : 'Waiting for the Windows host to reconnect',
      createdAt: Date.now(),
      filename: 'ViceClips-' + id + '.mp4'
    };
    clips.set(id, clip);
    res.status(202).json({ id, status: clip.status, message: clip.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});
app.get('/api/clip/:id',privateApi,(req,res) => {
  const c = getWorkspaceRecord(req, clips, req.params.id);
  if (!c) return res.status(404).json({error:'Clip job not found or expired.'});
  res.json({id:c.id,status:c.status,progress:c.progress,message:c.message,error:c.error || null,filename:c.filename,aspectRatio:c.aspectRatio || '9:16',captionsEnabled:!!c.transcriptionId});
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
app.locals.voiceoverAssets = voiceoverAssets;
app.locals.highlightJobs = highlightJobs;
app.locals.transcriptionJobs = transcriptionJobs;
app.locals.aiHighlightJobs = aiHighlightJobs;
app.locals.downloadTickets = downloadTickets;
app.locals.windowsWorkers = windowsWorkers;
app.locals.workerPairCodes = workerPairCodes;
app.locals.maxUploadBytes = MAX_BYTES;
app.locals.uploadSessions = uploadSessions;
app.locals.uploadChunkBytes = UPLOAD_CHUNK_BYTES;
module.exports = app;
 + salt + '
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
  const recoverExpired = collection => {
    for (const task of collection.values()) {
      if (task.status !== 'processing' && task.status !== 'downloading') continue;
      if (!task.leaseAt || now - task.leaseAt <= 5 * 60 * 1000) continue;
      const owner = windowsWorkers.get(task.assignedWorkerId);
      if (!owner || now - owner.lastSeen > 5 * 60 * 1000) {
        task.status = 'queued';
        task.assignedWorkerId = null;
        task.leaseAt = null;
        task.message = 'The previous worker disconnected. Waiting for the Windows host.';
      }
    }
  };
  recoverExpired(jobs);
  recoverExpired(highlightJobs);
  recoverExpired(transcriptionJobs);
  recoverExpired(clips);

  const download = [...jobs.values()].find(item =>
    item.engine === 'windows' && item.status === 'queued' &&
    (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (download) {
    download.status = 'downloading';
    download.assignedWorkerId = req.worker.id;
    download.leaseAt = now;
    download.stage = 'Starting on Windows';
    download.message = 'Windows helper accepted the job';
    return res.json({ job: {
      jobType: 'download',
      id: download.id, url: download.url, mode: download.mode, audioOnly: download.audioOnly,
      quality: download.quality, format: download.format, audioQuality: download.audioQuality,
      options: download.options
    } });
  }

  const analysis = [...highlightJobs.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (analysis) {
    analysis.status = 'processing';
    analysis.assignedWorkerId = req.worker.id;
    analysis.leaseAt = now;
    analysis.progress = 5;
    analysis.message = 'Scanning visual scene changes on the Windows host';
    const source = jobs.get(analysis.sourceId);
    return res.json({ job: {
      jobType: 'analysis',
      id: analysis.id,
      sourceId: analysis.sourceId,
      sourceFilename: source?.filename || 'source.mp4'
    } });
  }

  const transcription = [...transcriptionJobs.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (transcription) {
    transcription.status = 'processing';
    transcription.assignedWorkerId = req.worker.id;
    transcription.leaseAt = now;
    transcription.progress = 3;
    transcription.message = 'Preparing audio for timestamped transcription';
    const source = jobs.get(transcription.sourceId);
    return res.json({ job: {
      jobType: 'transcription',
      id: transcription.id,
      sourceId: transcription.sourceId,
      sourceFilename: source?.filename || 'source.mp4'
    } });
  }

  const clip = [...clips.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (clip) {
    clip.status = 'processing';
    clip.assignedWorkerId = req.worker.id;
    clip.leaseAt = now;
    clip.progress = 5;
    clip.message = 'Preparing local clip render';
    const source = jobs.get(clip.sourceId);
    return res.json({ job: {
      jobType: 'clip',
      id: clip.id,
      sourceId: clip.sourceId,
      sourceFilename: source?.filename || 'source.mp4',
      start: clip.start,
      end: clip.end,
      aspectRatio: clip.aspectRatio,
      layout: clip.layout,
      overlayText: clip.overlayText,
      overlayColor: clip.overlayColor,
      audioEnhance: clip.audioEnhance,
      focalX: Number.isFinite(clip.focalX) ? clip.focalX : 50,
      smartReframe: clip.smartReframe === true,
      brollSourceId: clip.brollSourceId || '',
      brollSourceFilename: clip.brollSourceId ? (jobs.get(clip.brollSourceId)?.filename || 'broll.mp4') : '',
      brollSourceStart: Number(clip.brollSourceStart) || 0,
      brollAt: Number(clip.brollAt) || 0,
      brollDuration: Number(clip.brollDuration) || 0,
      voiceoverAssetId: clip.voiceoverAssetId || '',
      voiceoverAt: Number(clip.voiceoverAt) || 0,
      voiceoverVolume: Number.isFinite(clip.voiceoverVolume) ? clip.voiceoverVolume : 1,
      transcriptionId: clip.transcriptionId || '',
      captionStyle: clip.captionStyle || 'karaoke'
    } });
  }

  res.json({ job: null });
});

app.get('/api/worker/highlights/:id/source', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  const source = task && jobs.get(task.sourceId);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this highlight scan is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/highlights/:id/progress', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  const progress = Number(req.body.progress);
  if (Number.isFinite(progress)) task.progress = Math.min(99, Math.max(task.progress || 0, progress));
  task.message = String(req.body.message || 'Scanning visual scene changes').slice(0, 180);
  task.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/highlights/:id/result', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  try {
    const duration = Number(req.body.duration);
    const suggestions = buildSceneSuggestions({
      sceneTimes: req.body.sceneTimes,
      duration,
      clipCount: task.clipCount,
      clipSeconds: task.clipSeconds
    });
    task.duration = duration;
    task.sceneCount = Array.isArray(req.body.sceneTimes) ? req.body.sceneTimes.length : 0;
    task.suggestions = suggestions;
    task.progress = 100;
    task.status = 'completed';
    task.message = suggestions.length
      ? 'Visual activity scan complete. Review the suggested moments.'
      : 'The scan finished, but no strong scene changes were found.';
    task.finishedAt = Date.now();
    task.leaseAt = Date.now();
    res.json({ ok: true, suggestions: suggestions.length });
  } catch (error) {
    res.status(400).json({ error: error.message || 'The scan result was invalid.' });
  }
});

app.post('/api/worker/highlights/:id/fail', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  task.status = 'failed';
  task.error = String(req.body.error || 'The Windows host could not scan this source.').slice(0, 360);
  task.message = task.error;
  task.finishedAt = Date.now();
  task.leaseAt = Date.now();
  res.json({ ok: true });
});


app.get('/api/worker/transcriptions/:id/source', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  const source = task && jobs.get(task.sourceId);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this transcription is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/transcriptions/:id/progress', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  const duration = Number(req.body.duration);
  const chunkCount = Number(req.body.chunkCount);
  if (Number.isFinite(duration) && duration > 0) task.duration = duration;
  if (Number.isInteger(chunkCount) && chunkCount > 0 && chunkCount <= 360) task.chunkCount = chunkCount;
  task.message = String(req.body.message || 'Extracting speech audio').slice(0, 180);
  task.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/transcriptions/:id/chunks', windowsWorkerApi, async (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'VICECLIPS_GROQ_API_KEY is not configured on the hosting service.' });
  const index = Number(req.get('X-ViceClips-Chunk-Index'));
  const offsetSeconds = Number(req.get('X-ViceClips-Chunk-Offset-Seconds'));
  if (!Number.isInteger(index) || index !== task.nextChunkIndex || index < 0 || index >= 360) {
    return res.status(409).json({ error: 'Transcription audio chunks arrived out of order. Retry the transcription.' });
  }
  if (!Number.isFinite(offsetSeconds) || offsetSeconds < 0 || offsetSeconds > 24 * 60 * 60) {
    return res.status(400).json({ error: 'The audio chunk timestamp is invalid.' });
  }
  const maxBytes = 22 * 1024 * 1024;
  const parts = [];
  let received = 0;
  try {
    for await (const part of req) {
      received += part.length;
      if (received > maxBytes) throw new Error('An audio chunk exceeded 22 MB. Retry with shorter audio chunks.');
      parts.push(part);
    }
    if (received < 128) throw new Error('The audio chunk is empty or invalid.');
    const form = new FormData();
    form.append('file', new Blob([Buffer.concat(parts)], { type: 'audio/flac' }), 'viceclips-audio-' + index + '.flac');
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'word');
    form.append('timestamp_granularities[]', 'segment');
    form.append('temperature', '0');
    if (task.language) form.append('language', task.language);
    const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey },
      body: form,
      signal: AbortSignal.timeout(180000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The speech service returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'Speech transcription failed (' + response.status + ').');
    }
    const normalized = normalizeTranscriptWords(data, offsetSeconds);
    if (!normalized.length && String(data.text || '').trim()) {
      throw new Error('The speech service returned text without word timestamps. Please retry the transcription.');
    }
    task.words.push(...normalized);
    if (String(data.text || '').trim()) task.transcriptText += (task.transcriptText ? ' ' : '') + String(data.text).trim();
    task.nextChunkIndex += 1;
    task.progress = task.chunkCount
      ? Math.min(92, 8 + Math.round(task.nextChunkIndex / task.chunkCount * 82))
      : Math.min(92, task.progress + 8);
    task.message = 'Transcribed audio chunk ' + task.nextChunkIndex + (task.chunkCount ? ' of ' + task.chunkCount : '');
    task.leaseAt = Date.now();
    res.json({ ok: true, chunkIndex: index, words: normalized.length, progress: task.progress });
  } catch (error) {
    task.status = 'failed';
    task.error = String(error && error.message || 'The speech chunk could not be transcribed.').slice(0, 360);
    task.message = task.error;
    task.finishedAt = Date.now();
    res.status(400).json({ error: task.error });
  }
});

app.post('/api/worker/transcriptions/:id/complete', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  if (!task.words.length) {
    task.status = 'failed';
    task.error = 'No speech words were detected in this source.';
    task.message = task.error;
    task.finishedAt = Date.now();
    return res.status(422).json({ error: task.error });
  }
  task.words.sort((a, b) => a.start - b.start);
  task.status = 'completed';
  task.progress = 100;
  task.message = 'Transcript and word timestamps are ready.';
  task.finishedAt = Date.now();
  task.leaseAt = Date.now();
  res.json({ ok: true, words: task.words.length });
});

app.post('/api/worker/transcriptions/:id/fail', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  task.status = 'failed';
  task.error = String(req.body.error || 'The Windows host could not transcribe this source.').slice(0, 360);
  task.message = task.error;
  task.finishedAt = Date.now();
  res.json({ ok: true });
});


app.post('/api/worker/clips/:id/reframe', windowsWorkerApi, async (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id || clip.smartReframe !== true) {
    return res.status(404).json({ error: 'AI Reframe is not enabled for this assigned clip.' });
  }
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'VICECLIPS_GROQ_API_KEY is not configured on the hosting service.' });
  const frames = Array.isArray(req.body.frames) ? req.body.frames : [];
  if (frames.length < 2 || frames.length > 3) return res.status(400).json({ error: 'AI Reframe requires two or three sampled frames.' });
  try {
    const imageParts = [];
    const sampleTimes = [];
    for (let index = 0; index < frames.length; index++) {
      const frame = frames[index];
      const time = Number(frame.time);
      const encoded = String(frame.imageBase64 || '');
      if (!Number.isFinite(time) || time < 0 || time > clip.duration || encoded.length > 750000) {
        throw new Error('A sampled frame has invalid timing or size.');
      }
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length < 100 || bytes.length > 550000 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
        throw new Error('A sampled frame is not a valid JPEG image.');
      }
      sampleTimes.push(time);
      imageParts.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + bytes.toString('base64') } });
    }
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen/qwen3.8-27b',
        temperature: 0.1,
        max_completion_tokens: 700,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are a video reframing assistant. Inspect the supplied video frames in chronological order. Identify the main visible person or the central gameplay/action subject that should stay inside a vertical crop. For each image return its index and center_x as a number from 0 to 1 representing the horizontal center of the subject in the full frame. Prefer the main active subject over decorative UI, subtitles or background. If no clear person exists, choose the visual action center. Never invent an off-screen subject. Return JSON only: {"frames":[{"index":0,"center_x":0.5,"confidence":0.8}]}'
          },
          { role: 'user', content: [{ type: 'text', text: 'These are three chronological samples from a ' + clip.duration.toFixed(1) + ' second clip. Keep the same main subject or gameplay action centered through the clip. Return one horizontal center for each supplied frame in the same order.' }].concat(imageParts) }
        ]
      }),
      signal: AbortSignal.timeout(90000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The vision service returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'The vision model request failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let parsed;
    try { parsed = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('The vision model did not return valid framing data.'); }
    const returned = Array.isArray(parsed && parsed.frames) ? parsed.frames : [];
    const points = sampleTimes.map((time, index) => {
      const result = returned.find(item => Number(item.index) === index) || returned[index] || {};
      const centerX = Number(result.center_x);
      const confidence = Number(result.confidence);
      if (!Number.isFinite(centerX) || centerX < 0 || centerX > 1) throw new Error('The vision model returned an invalid subject position.');
      return { time, centerX: Math.round(centerX * 1000) / 1000, confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5 };
    });
    clip.reframePoints = points;
    res.json({ ok: true, points });
  } catch (error) {
    res.status(502).json({ error: String(error && error.message || 'AI Reframe could not analyze these frames.').slice(0, 300) });
  }
});

app.get('/api/worker/clips/:id/captions', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const transcript = clip && clip.transcriptionId ? transcriptionJobs.get(clip.transcriptionId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !transcript || transcript.status !== 'completed' || transcript.sourceId !== clip.sourceId) {
    return res.status(404).json({ error: 'A completed matching transcript is required to render captions.' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.type('text/plain; charset=utf-8').send(buildAssCaptions(transcript.words, {
    clipStart: clip.start,
    clipEnd: clip.end,
    style: clip.captionStyle
  }));
});



app.get('/api/worker/clips/:id/voiceover-source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const asset = clip && clip.voiceoverAssetId ? voiceoverAssets.get(clip.voiceoverAssetId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !asset || !asset.filePath || !fs.existsSync(asset.filePath)) {
    return res.status(404).json({ error: 'The selected voiceover WAV is no longer available.' });
  }
  sendInlineMedia(res, asset.filePath);
});

app.get('/api/worker/clips/:id/broll-source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const source = clip && clip.brollSourceId ? jobs.get(clip.brollSourceId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
    return res.status(404).json({ error: 'The B-roll video for this render is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.get('/api/worker/clips/:id/source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const source = clip && jobs.get(clip.sourceId);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this clip render is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/clips/:id/progress', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  const progress = Number(req.body.progress);
  if (Number.isFinite(progress)) clip.progress = Math.min(99, Math.max(clip.progress || 0, progress));
  clip.message = String(req.body.message || 'Rendering on the Windows host').slice(0, 180);
  clip.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/clips/:id/fail', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  clip.status = 'failed';
  clip.error = String(req.body.error || 'The Windows host could not render this clip.').slice(0, 360);
  clip.message = clip.error;
  clip.finishedAt = Date.now();
  clip.leaseAt = Date.now();
  res.json({ ok: true });
});

app.put('/api/worker/clips/:id/file', windowsWorkerApi, async (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  const expectedBytes = Number(req.get('Content-Length'));
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 12 || expectedBytes > MAX_BYTES) {
    return res.status(413).json({ error: 'The rendered clip must be between 12 bytes and 1 GB.' });
  }
  const target = path.join(clip.dir, 'rendered.mp4');
  const temporary = target + '.' + crypto.randomUUID() + '.part';
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > MAX_BYTES || received > expectedBytes) return callback(new Error('The rendered clip exceeded its declared size or the 1 GB limit.'));
      callback(null, chunk);
    }
  });
  try {
    await pipeline(req, limiter, fs.createWriteStream(temporary, { flags: 'wx' }));
    const stat = await fsp.stat(temporary);
    if (!stat.isFile() || stat.size !== expectedBytes || stat.size < 12) throw new Error('The rendered clip size did not match its Content-Length.');
    if (!await hasSupportedVideoSignature(temporary, 'mp4')) throw new Error('The Windows host returned a file that is not a valid MP4 container.');
    await probeUploadedVideo(temporary);
    await fsp.rename(temporary, target);
    clip.filePath = target;
    clip.filename = clip.filename || ('ViceClips-' + clip.id + '.mp4');
    clip.progress = 100;
    clip.status = 'completed';
    clip.message = 'Your clip is ready';
    clip.finishedAt = Date.now();
    clip.leaseAt = Date.now();
    res.json({ ok: true, filename: clip.filename, bytes: stat.size });
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    res.status(400).json({ error: error.message || 'The rendered clip upload failed.' });
  }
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
      id, dir, url:'Uploaded from this device', engine:'upload', sourceKind:'upload', workspaceId:req.workspaceId || 'legacy-shared',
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
app.post('/api/highlights', privateApi, async (req, res) => {
  try {
    if (req.body.rightsConfirmed !== true) throw new Error('Confirm that you own this source or have permission to analyze and edit it.');
    const sourceId = String(req.body.sourceId || '');
    const source = jobs.get(sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const clipCount = Number(req.body.clipCount || 5);
    const clipSeconds = Number(req.body.clipSeconds || 30);
    if (!Number.isInteger(clipCount) || clipCount < 1 || clipCount > 10) throw new Error('Choose between 1 and 10 suggested clips.');
    if (!Number.isFinite(clipSeconds) || clipSeconds < 10 || clipSeconds > 90) throw new Error('Choose a clip length between 10 and 90 seconds.');
    const id = crypto.randomUUID();
    const task = {
      id, sourceId, clipCount, clipSeconds,
      status: 'queued', progress: 0, message: onlineWindowsWorkers().length
        ? 'Waiting for the Windows host'
        : 'Waiting for the Windows host to reconnect',
      createdAt: Date.now()
    };
    highlightJobs.set(id, task);
    res.status(202).json({ id, status: task.status, message: task.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/highlights/:id', privateApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Highlight scan not found or expired.' });
  res.json({
    id: task.id, sourceId: task.sourceId, status: task.status,
    progress: task.progress || 0, message: task.message || '',
    error: task.error || null, duration: task.duration || null,
    sceneCount: task.sceneCount || 0, suggestions: task.suggestions || []
  });
});



function groqApiKey() {
  return String(process.env.VICECLIPS_GROQ_API_KEY || process.env.GROQ_API_KEY || '').trim();
}

async function runAiHighlightAnalysis(task) {
  const apiKey = groqApiKey();
  if (!apiKey) {
    task.status = 'failed';
    task.error = 'AI features are not configured yet. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.';
    task.finishedAt = Date.now();
    return;
  }
  try {
    task.progress = 10;
    task.message = 'Preparing timestamped transcript for AI review';
    const segments = buildTimedTranscript(task.transcription.words, 14);
    const transcript = segments.map(item =>
      '[' + item.start.toFixed(1) + '-' + item.end.toFixed(1) + '] ' + item.text
    ).join('\n');
    const prompt = {
      content_type: task.contentType,
      instructions: task.instructions || 'Find the most compelling moments for short-form social video.',
      video_duration_seconds: task.transcription.duration,
      requested_clip_count: task.clipCount,
      preferred_clip_seconds: task.clipSeconds,
      transcript
    };
    task.progress = 25;
    task.message = 'AI is evaluating hooks, context, reactions and payoffs';
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.2,
        max_completion_tokens: 3500,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are ViceClips, an expert short-form video editor. Analyze only the supplied timestamped transcript. Pick moments with a clear hook, interesting idea, humor, surprise, emotion, useful insight, strong reaction, setup and payoff. Preserve enough context; do not invent events or timestamps. Return JSON only with a suggestions array. Each item must contain start_seconds, end_seconds, score (0-100), title, reason and category. Use timestamps that cover the exact evidence in the transcript. Each clip must be 10 to 90 seconds and must fit inside the source duration. Prefer distinct non-overlapping moments.'
          },
          { role: 'user', content: JSON.stringify(prompt) }
        ]
      }),
      signal: AbortSignal.timeout(120000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The AI provider returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'The AI highlight model request failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let parsed;
    try { parsed = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('The AI highlight model did not return valid JSON.'); }
    task.suggestions = validateAiSuggestions(parsed, task.transcription.duration, task.clipCount, task.clipSeconds);
    task.progress = 100;
    task.status = 'completed';
    task.message = task.suggestions.length
      ? 'AI found ' + task.suggestions.length + ' moments. Review each one before exporting.'
      : 'The transcript was analyzed, but no suitable moments were returned. Try different instructions.';
    task.finishedAt = Date.now();
  } catch (error) {
    task.status = 'failed';
    task.error = String(error && error.message || 'AI highlight analysis failed.').slice(0, 360);
    task.message = task.error;
    task.finishedAt = Date.now();
  }
}

app.get('/api/ai/status', privateApi, (_req, res) => {
  res.json({ groqConfigured: !!groqApiKey(), transcription: !!groqApiKey(), semanticHighlights: !!groqApiKey() });
});

app.post('/api/transcriptions', privateApi, async (req, res) => {
  try {
    if (req.body.rightsConfirmed !== true) throw new Error('Confirm that you have the rights to transcribe and edit this video.');
    if (!groqApiKey()) return res.status(503).json({ error: 'AI speech is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
    const sourceId = String(req.body.sourceId || '');
    const source = jobs.get(sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const language = String(req.body.language || '').trim().toLowerCase();
    if (language && !/^[a-z]{2,3}$/.test(language)) throw new Error('Choose a valid language code.');
    const existing = [...transcriptionJobs.values()].find(item =>
      item.sourceId === sourceId && ['queued', 'processing', 'completed'].includes(item.status) && Date.now() - item.createdAt < TTL_MS
    );
    if (existing && existing.status !== 'failed') {
      return res.status(200).json({ id: existing.id, status: existing.status, reused: true });
    }
    const id = crypto.randomUUID();
    const task = {
      id, sourceId, language, status: 'queued', progress: 0, message: 'Waiting for your Windows host',
      words: [], transcriptText: '', duration: 0, chunkCount: 0, nextChunkIndex: 0,
      createdAt: Date.now()
    };
    transcriptionJobs.set(id, task);
    res.status(202).json({ id, status: task.status, message: task.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/transcriptions/:id', privateApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Transcription not found or expired.' });
  res.json({
    id: task.id, sourceId: task.sourceId, status: task.status,
    progress: task.progress || 0, message: task.message || '', error: task.error || null,
    duration: task.duration || 0, transcriptText: task.transcriptText || '',
    words: task.words || [], chunkCount: task.chunkCount || 0
  });
});

app.post('/api/ai-highlights', privateApi, async (req, res) => {
  try {
    if (!groqApiKey()) return res.status(503).json({ error: 'AI highlights are not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
    const transcriptionId = String(req.body.transcriptionId || '');
    const transcription = transcriptionJobs.get(transcriptionId);
    if (!transcription || transcription.status !== 'completed' || !transcription.words.length) {
      throw new Error('Generate a transcript for this video before asking AI to find highlights.');
    }
    const clipCount = Number(req.body.clipCount || 5);
    const clipSeconds = Number(req.body.clipSeconds || 30);
    if (!Number.isInteger(clipCount) || clipCount < 1 || clipCount > 10) throw new Error('Choose between 1 and 10 highlights.');
    if (!Number.isFinite(clipSeconds) || clipSeconds < 10 || clipSeconds > 90) throw new Error('Choose a clip length between 10 and 90 seconds.');
    const contentType = String(req.body.contentType || 'general').slice(0, 32);
    const instructions = String(req.body.instructions || '').trim().slice(0, 500);
    const id = crypto.randomUUID();
    const task = {
      id, transcriptionId, transcription, clipCount, clipSeconds, contentType, instructions,
      status: 'processing', progress: 0, message: 'Starting AI analysis', suggestions: [], createdAt: Date.now()
    };
    aiHighlightJobs.set(id, task);
    res.status(202).json({ id, status: task.status });
    setImmediate(() => runAiHighlightAnalysis(task));
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/ai-highlights/:id', privateApi, (req, res) => {
  const task = aiHighlightJobs.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'AI highlight analysis not found or expired.' });
  res.json({
    id: task.id, transcriptionId: task.transcriptionId, status: task.status,
    progress: task.progress || 0, message: task.message || '', error: task.error || null,
    suggestions: task.suggestions || []
  });
});



app.post('/api/social/copy', privateApi, async (req, res) => {
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'AI social copy is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
  try {
    const moment = String(req.body.moment || '').trim().slice(0, 800);
    if (!moment) throw new Error('Describe the clip or moment first.');
    const platform = String(req.body.platform || 'TikTok');
    const allowedPlatforms = ['TikTok','YouTube Shorts','Instagram Reels','Facebook Reels','LinkedIn','X'];
    if (!allowedPlatforms.includes(platform)) throw new Error('Choose a supported social platform.');
    const contentType = String(req.body.contentType || 'general').slice(0, 32);
    const sourceTitle = String(req.body.sourceTitle || '').slice(0, 100);
    const tone = String(req.body.tone || 'engaging, natural and not clickbait').slice(0, 120);
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.55,
        max_completion_tokens: 1800,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are a professional social video producer. Write accurate, platform-native social copy based only on the user-provided moment. Never invent events, statistics, quotes or claims. Make the hook specific, avoid generic clickbait, and respect platform tone. Return JSON only with: title (one short title), caption (platform-ready caption/description), hashtags (array of 3-8 relevant tags, without duplicate tags), hooks (array of 5 distinct short opening hooks).'
          },
          {
            role: 'user',
            content: JSON.stringify({ platform, contentType, sourceTitle, moment, tone })
          }
        ]
      }),
      signal: AbortSignal.timeout(90000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The social copy model returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'AI social copy failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let generated;
    try { generated = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('AI social copy did not return valid JSON.'); }
    const hashtags = Array.isArray(generated && generated.hashtags)
      ? generated.hashtags.map(tag => String(tag).replace(/^#+/,'').replace(/[^A-Za-z0-9_]/g,'')).filter(Boolean).slice(0,8)
      : [];
    const hooks = Array.isArray(generated && generated.hooks)
      ? generated.hooks.map(hook => String(hook).trim().slice(0,180)).filter(Boolean).slice(0,5)
      : [];
    const title = String(generated && generated.title || '').trim().slice(0,140);
    const caption = String(generated && generated.caption || '').trim().slice(0,1800);
    if (!title || !caption) throw new Error('The AI social copy response was missing a title or caption.');
    res.json({ title, caption, hashtags: hashtags.map(tag => '#' + tag), hooks, platform });
  } catch (error) {
    apiError(res, error, 400);
  }
});

function splitSpeechText(value, limit = 180) {
  const words = String(value || '').trim().split(/\s+/).filter(Boolean);
  const chunks = [];
  let current = '';
  for (const word of words) {
    if (word.length > limit) throw new Error('A word in the voiceover text is too long to synthesize.');
    const candidate = current ? current + ' ' + word : word;
    if (candidate.length > limit && current) {
      chunks.push(current);
      current = word;
    } else current = candidate;
  }
  if (current) chunks.push(current);
  return chunks;
}

app.post('/api/voiceovers', privateApi, async (req, res) => {
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'Voiceover AI is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
  try {
    const originalText = String(req.body.text || '').trim().slice(0, 800);
    if (!originalText) throw new Error('Enter narration text first.');
    const language = String(req.body.language || 'en').toLowerCase();
    if (!['en', 'ar'].includes(language)) throw new Error('Choose English or Arabic (Saudi) voice output.');
    const englishVoices = ['autumn','diana','hannah','austin','daniel','troy'];
    const arabicVoices = ['abdullah','fahad','sultan','lulwa','noura','aisha'];
    const allowedVoices = language === 'ar' ? arabicVoices : englishVoices;
    const voice = String(req.body.voice || (language === 'ar' ? 'noura' : 'hannah')).toLowerCase();
    if (!allowedVoices.includes(voice)) throw new Error('Choose a voice supported for the selected language.');
    let outputText = originalText;
    const shouldTranslate = req.body.translate === true;
    if (shouldTranslate) {
      const translateResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/gpt-oss-20b',
          temperature: 0.1,
          max_completion_tokens: 1200,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'Translate the supplied narration faithfully into ' + (language === 'ar' ? 'Saudi Arabic' : 'natural English') + '. Preserve names, numbers, tone and meaning. Return JSON only as {"translated_text":"..."}.' },
            { role: 'user', content: originalText }
          ]
        }),
        signal: AbortSignal.timeout(90000)
      });
      const raw = await translateResponse.text();
      let data;
      try { data = JSON.parse(raw); } catch { throw new Error('The translation service returned an invalid response.'); }
      if (!translateResponse.ok) {
        const message = data && data.error && data.error.message;
        throw new Error(message || 'The translation request failed (' + translateResponse.status + ').');
      }
      const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      let translated;
      try { translated = typeof answer === 'string' ? JSON.parse(answer) : answer; }
      catch { throw new Error('The translation model did not return valid JSON.'); }
      outputText = String(translated && translated.translated_text || '').trim().slice(0, 1200);
      if (!outputText) throw new Error('The translation model returned empty text.');
    }
    const chunks = splitSpeechText(outputText, 180);
    if (chunks.length > 5) throw new Error('Voiceover text is too long. Use 800 characters or fewer.');
    const model = language === 'ar' ? 'canopylabs/orpheus-arabic-saudi' : 'canopylabs/orpheus-v1-english';
    const audioChunks = [];
    for (let index = 0; index < chunks.length; index++) {
      const speechResponse = await fetch('https://api.groq.com/openai/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: chunks[index], voice, response_format: 'wav' }),
        signal: AbortSignal.timeout(90000)
      });
      if (!speechResponse.ok) {
        const message = await speechResponse.text();
        throw new Error('Voice generation failed for segment ' + (index + 1) + ': ' + message.slice(0, 220));
      }
      const audio = Buffer.from(await speechResponse.arrayBuffer());
      if (audio.length < 100 || audio.length > 12 * 1024 * 1024) throw new Error('The generated voice segment had an invalid size.');
      audioChunks.push({ index, text: chunks[index], audioBase64: audio.toString('base64') });
    }
    res.json({ originalText, outputText, language, voice, model, format: 'wav', chunks: audioChunks });
  } catch (error) {
    apiError(res, error, 400);
  }
});


app.post('/api/voiceover-assets', privateApi, async (req, res) => {
  const expectedBytes = Number(req.get('Content-Length'));
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 128 || expectedBytes > 15 * 1024 * 1024) {
    return res.status(413).json({ error: 'A voiceover WAV file must be between 128 bytes and 15 MB.' });
  }
  const contentType = String(req.get('Content-Type') || '').toLowerCase().split(';')[0].trim();
  if (!['audio/wav','audio/x-wav','application/octet-stream'].includes(contentType)) {
    return res.status(415).json({ error: 'Upload a WAV voiceover file.' });
  }
  const id = crypto.randomUUID();
  const dir = path.join(ROOT, 'voiceover-' + id);
  const target = path.join(dir, 'voiceover.wav');
  await fsp.mkdir(dir, { recursive: true });
  let received = 0;
  const chunks = [];
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > expectedBytes || received > 15 * 1024 * 1024) return callback(new Error('Voiceover upload exceeded its size limit.'));
      chunks.push(chunk);
      callback();
    }
  });
  try {
    await pipeline(req, limiter);
    if (received !== expectedBytes) throw new Error('Voiceover upload size did not match Content-Length.');
    const buffer = Buffer.concat(chunks);
    if (buffer.toString('ascii',0,4) !== 'RIFF' || buffer.toString('ascii',8,12) !== 'WAVE') {
      throw new Error('The uploaded file is not a valid WAV audio file.');
    }
    await fsp.writeFile(target, buffer, { flag: 'wx' });
    const displayName = cleanUploadFilename(req.get('X-ViceClips-Filename') || 'voiceover.wav');
    const asset = { id, dir, filePath: target, filename: displayName, bytes: received, createdAt: Date.now() };
    voiceoverAssets.set(id, asset);
    res.status(201).json({ id, filename: displayName, bytes: received, expiresInSeconds: Math.floor(TTL_MS / 1000) });
  } catch (error) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    apiError(res, error, 400);
  }
});

app.post('/api/clip', privateApi, async (req, res) => {
  try {
    const sourceId = String(req.body.sourceId || '');
    const source = jobs.get(sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const start = Number(req.body.start);
    const end = Number(req.body.end);
    const duration = end - start;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || duration < 1 || duration > 180) {
      throw new Error('Choose a clip between 1 and 180 seconds with a valid start and end.');
    }
    const aspectRatio = String(req.body.aspectRatio || '9:16');
    if (!['9:16', '1:1', '16:9'].includes(aspectRatio)) throw new Error('Choose 9:16, 1:1 or 16:9 output.');
    const layout = String(req.body.layout || 'fill');
    if (!['fill', 'fit'].includes(layout)) throw new Error('Choose a supported framing layout.');
    const overlayText = String(req.body.overlayText || '').trim().slice(0, 100);
    const overlayColor = String(req.body.overlayColor || '#ffffff');
    if (!/^#[0-9a-f]{6}$/i.test(overlayColor)) throw new Error('Choose a valid overlay colour.');
    const audioEnhance = req.body.audioEnhance === true;
    const focalX = Number(req.body.focalX === undefined ? 50 : req.body.focalX);
    if (!Number.isFinite(focalX) || focalX < 0 || focalX > 100) throw new Error('Focus position must be between 0 and 100.');
    const smartReframe = req.body.smartReframe === true;
    if (smartReframe && !groqApiKey()) throw new Error('AI Reframe needs VICECLIPS_GROQ_API_KEY configured by the owner.');
    const brollSourceId = String(req.body.brollSourceId || '');
    let brollSourceStart = 0;
    let brollAt = 0;
    let brollDuration = 0;
    if (brollSourceId) {
      const brollSource = jobs.get(brollSourceId);
      if (!brollSource || brollSource.status !== 'completed' || !brollSource.filePath || brollSource.audioOnly) {
        throw new Error('Choose a completed video source for B-roll.');
      }
      if (brollSourceId === sourceId) throw new Error('Choose a different video for B-roll.');
      brollSourceStart = Number(req.body.brollSourceStart || 0);
      brollAt = Number(req.body.brollAt || 0);
      brollDuration = Number(req.body.brollDuration || 6);
      if (!Number.isFinite(brollSourceStart) || brollSourceStart < 0) throw new Error('B-roll source start must be 0 seconds or greater.');
      if (!Number.isFinite(brollAt) || brollAt < 0 || brollAt >= duration) throw new Error('B-roll must start inside the clip.');
      if (!Number.isFinite(brollDuration) || brollDuration < 1 || brollDuration > 30 || brollAt + brollDuration > duration) {
        throw new Error('B-roll must last 1 to 30 seconds and finish before the clip ends.');
      }
    }
    const voiceoverAssetId = String(req.body.voiceoverAssetId || '');
    let voiceoverAt = 0;
    let voiceoverVolume = 1;
    if (voiceoverAssetId) {
      const voiceoverAsset = voiceoverAssets.get(voiceoverAssetId);
      if (!voiceoverAsset || !voiceoverAsset.filePath || Date.now() - voiceoverAsset.createdAt > TTL_MS) {
        throw new Error('Choose a recently generated voiceover WAV segment.');
      }
      voiceoverAt = Number(req.body.voiceoverAt || 0);
      voiceoverVolume = Number(req.body.voiceoverVolume === undefined ? 1 : req.body.voiceoverVolume);
      if (!Number.isFinite(voiceoverAt) || voiceoverAt < 0 || voiceoverAt >= duration) throw new Error('Voiceover start must be inside the clip.');
      if (!Number.isFinite(voiceoverVolume) || voiceoverVolume < 0 || voiceoverVolume > 2) throw new Error('Voiceover volume must be between 0 and 2.');
    }
    const transcriptionId = String(req.body.transcriptionId || '');
    const captionStyle = String(req.body.captionStyle || 'karaoke').toLowerCase();
    if (!['karaoke', 'bold', 'clean'].includes(captionStyle)) throw new Error('Choose a supported caption style.');
    if (transcriptionId) {
      const transcript = transcriptionJobs.get(transcriptionId);
      if (!transcript || transcript.status !== 'completed' || transcript.sourceId !== sourceId || !transcript.words.length) {
        throw new Error('Choose a completed transcript for this exact source video.');
      }
    }
    const id = crypto.randomUUID();
    const dir = path.join(ROOT, 'clip-' + id);
    await fsp.mkdir(dir, { recursive: true });
    const clip = {
      id, dir, sourceId, start, end, duration, aspectRatio, layout,
      overlayText, overlayColor, audioEnhance, focalX, smartReframe, brollSourceId, brollSourceStart, brollAt, brollDuration, voiceoverAssetId, voiceoverAt, voiceoverVolume, transcriptionId, captionStyle,
      status: 'queued', progress: 0,
      message: onlineWindowsWorkers().length
        ? 'Queued for local Windows rendering'
        : 'Waiting for the Windows host to reconnect',
      createdAt: Date.now(),
      filename: 'ViceClips-' + id + '.mp4'
    };
    clips.set(id, clip);
    res.status(202).json({ id, status: clip.status, message: clip.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});
app.get('/api/clip/:id',privateApi,(req,res) => {
  const c = clips.get(req.params.id);
  if (!c) return res.status(404).json({error:'Clip job not found or expired.'});
  res.json({id:c.id,status:c.status,progress:c.progress,message:c.message,error:c.error || null,filename:c.filename,aspectRatio:c.aspectRatio || '9:16',captionsEnabled:!!c.transcriptionId});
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
app.locals.voiceoverAssets = voiceoverAssets;
app.locals.highlightJobs = highlightJobs;
app.locals.transcriptionJobs = transcriptionJobs;
app.locals.aiHighlightJobs = aiHighlightJobs;
app.locals.downloadTickets = downloadTickets;
app.locals.windowsWorkers = windowsWorkers;
app.locals.workerPairCodes = workerPairCodes;
app.locals.maxUploadBytes = MAX_BYTES;
app.locals.uploadSessions = uploadSessions;
app.locals.uploadChunkBytes = UPLOAD_CHUNK_BYTES;
module.exports = app;
 + Buffer.from(derived).toString('hex');
}

async function verifyPassword(password, encoded) {
  const parts = String(encoded || '').split('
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
  const recoverExpired = collection => {
    for (const task of collection.values()) {
      if (task.status !== 'processing' && task.status !== 'downloading') continue;
      if (!task.leaseAt || now - task.leaseAt <= 5 * 60 * 1000) continue;
      const owner = windowsWorkers.get(task.assignedWorkerId);
      if (!owner || now - owner.lastSeen > 5 * 60 * 1000) {
        task.status = 'queued';
        task.assignedWorkerId = null;
        task.leaseAt = null;
        task.message = 'The previous worker disconnected. Waiting for the Windows host.';
      }
    }
  };
  recoverExpired(jobs);
  recoverExpired(highlightJobs);
  recoverExpired(transcriptionJobs);
  recoverExpired(clips);

  const download = [...jobs.values()].find(item =>
    item.engine === 'windows' && item.status === 'queued' &&
    (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (download) {
    download.status = 'downloading';
    download.assignedWorkerId = req.worker.id;
    download.leaseAt = now;
    download.stage = 'Starting on Windows';
    download.message = 'Windows helper accepted the job';
    return res.json({ job: {
      jobType: 'download',
      id: download.id, url: download.url, mode: download.mode, audioOnly: download.audioOnly,
      quality: download.quality, format: download.format, audioQuality: download.audioQuality,
      options: download.options
    } });
  }

  const analysis = [...highlightJobs.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (analysis) {
    analysis.status = 'processing';
    analysis.assignedWorkerId = req.worker.id;
    analysis.leaseAt = now;
    analysis.progress = 5;
    analysis.message = 'Scanning visual scene changes on the Windows host';
    const source = jobs.get(analysis.sourceId);
    return res.json({ job: {
      jobType: 'analysis',
      id: analysis.id,
      sourceId: analysis.sourceId,
      sourceFilename: source?.filename || 'source.mp4'
    } });
  }

  const transcription = [...transcriptionJobs.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (transcription) {
    transcription.status = 'processing';
    transcription.assignedWorkerId = req.worker.id;
    transcription.leaseAt = now;
    transcription.progress = 3;
    transcription.message = 'Preparing audio for timestamped transcription';
    const source = jobs.get(transcription.sourceId);
    return res.json({ job: {
      jobType: 'transcription',
      id: transcription.id,
      sourceId: transcription.sourceId,
      sourceFilename: source?.filename || 'source.mp4'
    } });
  }

  const clip = [...clips.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (clip) {
    clip.status = 'processing';
    clip.assignedWorkerId = req.worker.id;
    clip.leaseAt = now;
    clip.progress = 5;
    clip.message = 'Preparing local clip render';
    const source = jobs.get(clip.sourceId);
    return res.json({ job: {
      jobType: 'clip',
      id: clip.id,
      sourceId: clip.sourceId,
      sourceFilename: source?.filename || 'source.mp4',
      start: clip.start,
      end: clip.end,
      aspectRatio: clip.aspectRatio,
      layout: clip.layout,
      overlayText: clip.overlayText,
      overlayColor: clip.overlayColor,
      audioEnhance: clip.audioEnhance,
      focalX: Number.isFinite(clip.focalX) ? clip.focalX : 50,
      smartReframe: clip.smartReframe === true,
      brollSourceId: clip.brollSourceId || '',
      brollSourceFilename: clip.brollSourceId ? (jobs.get(clip.brollSourceId)?.filename || 'broll.mp4') : '',
      brollSourceStart: Number(clip.brollSourceStart) || 0,
      brollAt: Number(clip.brollAt) || 0,
      brollDuration: Number(clip.brollDuration) || 0,
      voiceoverAssetId: clip.voiceoverAssetId || '',
      voiceoverAt: Number(clip.voiceoverAt) || 0,
      voiceoverVolume: Number.isFinite(clip.voiceoverVolume) ? clip.voiceoverVolume : 1,
      transcriptionId: clip.transcriptionId || '',
      captionStyle: clip.captionStyle || 'karaoke'
    } });
  }

  res.json({ job: null });
});

app.get('/api/worker/highlights/:id/source', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  const source = task && jobs.get(task.sourceId);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this highlight scan is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/highlights/:id/progress', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  const progress = Number(req.body.progress);
  if (Number.isFinite(progress)) task.progress = Math.min(99, Math.max(task.progress || 0, progress));
  task.message = String(req.body.message || 'Scanning visual scene changes').slice(0, 180);
  task.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/highlights/:id/result', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  try {
    const duration = Number(req.body.duration);
    const suggestions = buildSceneSuggestions({
      sceneTimes: req.body.sceneTimes,
      duration,
      clipCount: task.clipCount,
      clipSeconds: task.clipSeconds
    });
    task.duration = duration;
    task.sceneCount = Array.isArray(req.body.sceneTimes) ? req.body.sceneTimes.length : 0;
    task.suggestions = suggestions;
    task.progress = 100;
    task.status = 'completed';
    task.message = suggestions.length
      ? 'Visual activity scan complete. Review the suggested moments.'
      : 'The scan finished, but no strong scene changes were found.';
    task.finishedAt = Date.now();
    task.leaseAt = Date.now();
    res.json({ ok: true, suggestions: suggestions.length });
  } catch (error) {
    res.status(400).json({ error: error.message || 'The scan result was invalid.' });
  }
});

app.post('/api/worker/highlights/:id/fail', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  task.status = 'failed';
  task.error = String(req.body.error || 'The Windows host could not scan this source.').slice(0, 360);
  task.message = task.error;
  task.finishedAt = Date.now();
  task.leaseAt = Date.now();
  res.json({ ok: true });
});


app.get('/api/worker/transcriptions/:id/source', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  const source = task && jobs.get(task.sourceId);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this transcription is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/transcriptions/:id/progress', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  const duration = Number(req.body.duration);
  const chunkCount = Number(req.body.chunkCount);
  if (Number.isFinite(duration) && duration > 0) task.duration = duration;
  if (Number.isInteger(chunkCount) && chunkCount > 0 && chunkCount <= 360) task.chunkCount = chunkCount;
  task.message = String(req.body.message || 'Extracting speech audio').slice(0, 180);
  task.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/transcriptions/:id/chunks', windowsWorkerApi, async (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'VICECLIPS_GROQ_API_KEY is not configured on the hosting service.' });
  const index = Number(req.get('X-ViceClips-Chunk-Index'));
  const offsetSeconds = Number(req.get('X-ViceClips-Chunk-Offset-Seconds'));
  if (!Number.isInteger(index) || index !== task.nextChunkIndex || index < 0 || index >= 360) {
    return res.status(409).json({ error: 'Transcription audio chunks arrived out of order. Retry the transcription.' });
  }
  if (!Number.isFinite(offsetSeconds) || offsetSeconds < 0 || offsetSeconds > 24 * 60 * 60) {
    return res.status(400).json({ error: 'The audio chunk timestamp is invalid.' });
  }
  const maxBytes = 22 * 1024 * 1024;
  const parts = [];
  let received = 0;
  try {
    for await (const part of req) {
      received += part.length;
      if (received > maxBytes) throw new Error('An audio chunk exceeded 22 MB. Retry with shorter audio chunks.');
      parts.push(part);
    }
    if (received < 128) throw new Error('The audio chunk is empty or invalid.');
    const form = new FormData();
    form.append('file', new Blob([Buffer.concat(parts)], { type: 'audio/flac' }), 'viceclips-audio-' + index + '.flac');
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'word');
    form.append('timestamp_granularities[]', 'segment');
    form.append('temperature', '0');
    if (task.language) form.append('language', task.language);
    const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey },
      body: form,
      signal: AbortSignal.timeout(180000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The speech service returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'Speech transcription failed (' + response.status + ').');
    }
    const normalized = normalizeTranscriptWords(data, offsetSeconds);
    if (!normalized.length && String(data.text || '').trim()) {
      throw new Error('The speech service returned text without word timestamps. Please retry the transcription.');
    }
    task.words.push(...normalized);
    if (String(data.text || '').trim()) task.transcriptText += (task.transcriptText ? ' ' : '') + String(data.text).trim();
    task.nextChunkIndex += 1;
    task.progress = task.chunkCount
      ? Math.min(92, 8 + Math.round(task.nextChunkIndex / task.chunkCount * 82))
      : Math.min(92, task.progress + 8);
    task.message = 'Transcribed audio chunk ' + task.nextChunkIndex + (task.chunkCount ? ' of ' + task.chunkCount : '');
    task.leaseAt = Date.now();
    res.json({ ok: true, chunkIndex: index, words: normalized.length, progress: task.progress });
  } catch (error) {
    task.status = 'failed';
    task.error = String(error && error.message || 'The speech chunk could not be transcribed.').slice(0, 360);
    task.message = task.error;
    task.finishedAt = Date.now();
    res.status(400).json({ error: task.error });
  }
});

app.post('/api/worker/transcriptions/:id/complete', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  if (!task.words.length) {
    task.status = 'failed';
    task.error = 'No speech words were detected in this source.';
    task.message = task.error;
    task.finishedAt = Date.now();
    return res.status(422).json({ error: task.error });
  }
  task.words.sort((a, b) => a.start - b.start);
  task.status = 'completed';
  task.progress = 100;
  task.message = 'Transcript and word timestamps are ready.';
  task.finishedAt = Date.now();
  task.leaseAt = Date.now();
  res.json({ ok: true, words: task.words.length });
});

app.post('/api/worker/transcriptions/:id/fail', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  task.status = 'failed';
  task.error = String(req.body.error || 'The Windows host could not transcribe this source.').slice(0, 360);
  task.message = task.error;
  task.finishedAt = Date.now();
  res.json({ ok: true });
});


app.post('/api/worker/clips/:id/reframe', windowsWorkerApi, async (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id || clip.smartReframe !== true) {
    return res.status(404).json({ error: 'AI Reframe is not enabled for this assigned clip.' });
  }
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'VICECLIPS_GROQ_API_KEY is not configured on the hosting service.' });
  const frames = Array.isArray(req.body.frames) ? req.body.frames : [];
  if (frames.length < 2 || frames.length > 3) return res.status(400).json({ error: 'AI Reframe requires two or three sampled frames.' });
  try {
    const imageParts = [];
    const sampleTimes = [];
    for (let index = 0; index < frames.length; index++) {
      const frame = frames[index];
      const time = Number(frame.time);
      const encoded = String(frame.imageBase64 || '');
      if (!Number.isFinite(time) || time < 0 || time > clip.duration || encoded.length > 750000) {
        throw new Error('A sampled frame has invalid timing or size.');
      }
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length < 100 || bytes.length > 550000 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
        throw new Error('A sampled frame is not a valid JPEG image.');
      }
      sampleTimes.push(time);
      imageParts.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + bytes.toString('base64') } });
    }
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen/qwen3.8-27b',
        temperature: 0.1,
        max_completion_tokens: 700,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are a video reframing assistant. Inspect the supplied video frames in chronological order. Identify the main visible person or the central gameplay/action subject that should stay inside a vertical crop. For each image return its index and center_x as a number from 0 to 1 representing the horizontal center of the subject in the full frame. Prefer the main active subject over decorative UI, subtitles or background. If no clear person exists, choose the visual action center. Never invent an off-screen subject. Return JSON only: {"frames":[{"index":0,"center_x":0.5,"confidence":0.8}]}'
          },
          { role: 'user', content: [{ type: 'text', text: 'These are three chronological samples from a ' + clip.duration.toFixed(1) + ' second clip. Keep the same main subject or gameplay action centered through the clip. Return one horizontal center for each supplied frame in the same order.' }].concat(imageParts) }
        ]
      }),
      signal: AbortSignal.timeout(90000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The vision service returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'The vision model request failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let parsed;
    try { parsed = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('The vision model did not return valid framing data.'); }
    const returned = Array.isArray(parsed && parsed.frames) ? parsed.frames : [];
    const points = sampleTimes.map((time, index) => {
      const result = returned.find(item => Number(item.index) === index) || returned[index] || {};
      const centerX = Number(result.center_x);
      const confidence = Number(result.confidence);
      if (!Number.isFinite(centerX) || centerX < 0 || centerX > 1) throw new Error('The vision model returned an invalid subject position.');
      return { time, centerX: Math.round(centerX * 1000) / 1000, confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5 };
    });
    clip.reframePoints = points;
    res.json({ ok: true, points });
  } catch (error) {
    res.status(502).json({ error: String(error && error.message || 'AI Reframe could not analyze these frames.').slice(0, 300) });
  }
});

app.get('/api/worker/clips/:id/captions', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const transcript = clip && clip.transcriptionId ? transcriptionJobs.get(clip.transcriptionId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !transcript || transcript.status !== 'completed' || transcript.sourceId !== clip.sourceId) {
    return res.status(404).json({ error: 'A completed matching transcript is required to render captions.' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.type('text/plain; charset=utf-8').send(buildAssCaptions(transcript.words, {
    clipStart: clip.start,
    clipEnd: clip.end,
    style: clip.captionStyle
  }));
});



app.get('/api/worker/clips/:id/voiceover-source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const asset = clip && clip.voiceoverAssetId ? voiceoverAssets.get(clip.voiceoverAssetId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !asset || !asset.filePath || !fs.existsSync(asset.filePath)) {
    return res.status(404).json({ error: 'The selected voiceover WAV is no longer available.' });
  }
  sendInlineMedia(res, asset.filePath);
});

app.get('/api/worker/clips/:id/broll-source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const source = clip && clip.brollSourceId ? jobs.get(clip.brollSourceId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
    return res.status(404).json({ error: 'The B-roll video for this render is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.get('/api/worker/clips/:id/source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const source = clip && jobs.get(clip.sourceId);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this clip render is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/clips/:id/progress', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  const progress = Number(req.body.progress);
  if (Number.isFinite(progress)) clip.progress = Math.min(99, Math.max(clip.progress || 0, progress));
  clip.message = String(req.body.message || 'Rendering on the Windows host').slice(0, 180);
  clip.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/clips/:id/fail', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  clip.status = 'failed';
  clip.error = String(req.body.error || 'The Windows host could not render this clip.').slice(0, 360);
  clip.message = clip.error;
  clip.finishedAt = Date.now();
  clip.leaseAt = Date.now();
  res.json({ ok: true });
});

app.put('/api/worker/clips/:id/file', windowsWorkerApi, async (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  const expectedBytes = Number(req.get('Content-Length'));
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 12 || expectedBytes > MAX_BYTES) {
    return res.status(413).json({ error: 'The rendered clip must be between 12 bytes and 1 GB.' });
  }
  const target = path.join(clip.dir, 'rendered.mp4');
  const temporary = target + '.' + crypto.randomUUID() + '.part';
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > MAX_BYTES || received > expectedBytes) return callback(new Error('The rendered clip exceeded its declared size or the 1 GB limit.'));
      callback(null, chunk);
    }
  });
  try {
    await pipeline(req, limiter, fs.createWriteStream(temporary, { flags: 'wx' }));
    const stat = await fsp.stat(temporary);
    if (!stat.isFile() || stat.size !== expectedBytes || stat.size < 12) throw new Error('The rendered clip size did not match its Content-Length.');
    if (!await hasSupportedVideoSignature(temporary, 'mp4')) throw new Error('The Windows host returned a file that is not a valid MP4 container.');
    await probeUploadedVideo(temporary);
    await fsp.rename(temporary, target);
    clip.filePath = target;
    clip.filename = clip.filename || ('ViceClips-' + clip.id + '.mp4');
    clip.progress = 100;
    clip.status = 'completed';
    clip.message = 'Your clip is ready';
    clip.finishedAt = Date.now();
    clip.leaseAt = Date.now();
    res.json({ ok: true, filename: clip.filename, bytes: stat.size });
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    res.status(400).json({ error: error.message || 'The rendered clip upload failed.' });
  }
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
app.post('/api/highlights', privateApi, async (req, res) => {
  try {
    if (req.body.rightsConfirmed !== true) throw new Error('Confirm that you own this source or have permission to analyze and edit it.');
    const sourceId = String(req.body.sourceId || '');
    const source = jobs.get(sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const clipCount = Number(req.body.clipCount || 5);
    const clipSeconds = Number(req.body.clipSeconds || 30);
    if (!Number.isInteger(clipCount) || clipCount < 1 || clipCount > 10) throw new Error('Choose between 1 and 10 suggested clips.');
    if (!Number.isFinite(clipSeconds) || clipSeconds < 10 || clipSeconds > 90) throw new Error('Choose a clip length between 10 and 90 seconds.');
    const id = crypto.randomUUID();
    const task = {
      id, sourceId, clipCount, clipSeconds,
      status: 'queued', progress: 0, message: onlineWindowsWorkers().length
        ? 'Waiting for the Windows host'
        : 'Waiting for the Windows host to reconnect',
      createdAt: Date.now()
    };
    highlightJobs.set(id, task);
    res.status(202).json({ id, status: task.status, message: task.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/highlights/:id', privateApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Highlight scan not found or expired.' });
  res.json({
    id: task.id, sourceId: task.sourceId, status: task.status,
    progress: task.progress || 0, message: task.message || '',
    error: task.error || null, duration: task.duration || null,
    sceneCount: task.sceneCount || 0, suggestions: task.suggestions || []
  });
});



function groqApiKey() {
  return String(process.env.VICECLIPS_GROQ_API_KEY || process.env.GROQ_API_KEY || '').trim();
}

async function runAiHighlightAnalysis(task) {
  const apiKey = groqApiKey();
  if (!apiKey) {
    task.status = 'failed';
    task.error = 'AI features are not configured yet. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.';
    task.finishedAt = Date.now();
    return;
  }
  try {
    task.progress = 10;
    task.message = 'Preparing timestamped transcript for AI review';
    const segments = buildTimedTranscript(task.transcription.words, 14);
    const transcript = segments.map(item =>
      '[' + item.start.toFixed(1) + '-' + item.end.toFixed(1) + '] ' + item.text
    ).join('\n');
    const prompt = {
      content_type: task.contentType,
      instructions: task.instructions || 'Find the most compelling moments for short-form social video.',
      video_duration_seconds: task.transcription.duration,
      requested_clip_count: task.clipCount,
      preferred_clip_seconds: task.clipSeconds,
      transcript
    };
    task.progress = 25;
    task.message = 'AI is evaluating hooks, context, reactions and payoffs';
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.2,
        max_completion_tokens: 3500,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are ViceClips, an expert short-form video editor. Analyze only the supplied timestamped transcript. Pick moments with a clear hook, interesting idea, humor, surprise, emotion, useful insight, strong reaction, setup and payoff. Preserve enough context; do not invent events or timestamps. Return JSON only with a suggestions array. Each item must contain start_seconds, end_seconds, score (0-100), title, reason and category. Use timestamps that cover the exact evidence in the transcript. Each clip must be 10 to 90 seconds and must fit inside the source duration. Prefer distinct non-overlapping moments.'
          },
          { role: 'user', content: JSON.stringify(prompt) }
        ]
      }),
      signal: AbortSignal.timeout(120000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The AI provider returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'The AI highlight model request failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let parsed;
    try { parsed = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('The AI highlight model did not return valid JSON.'); }
    task.suggestions = validateAiSuggestions(parsed, task.transcription.duration, task.clipCount, task.clipSeconds);
    task.progress = 100;
    task.status = 'completed';
    task.message = task.suggestions.length
      ? 'AI found ' + task.suggestions.length + ' moments. Review each one before exporting.'
      : 'The transcript was analyzed, but no suitable moments were returned. Try different instructions.';
    task.finishedAt = Date.now();
  } catch (error) {
    task.status = 'failed';
    task.error = String(error && error.message || 'AI highlight analysis failed.').slice(0, 360);
    task.message = task.error;
    task.finishedAt = Date.now();
  }
}

app.get('/api/ai/status', privateApi, (_req, res) => {
  res.json({ groqConfigured: !!groqApiKey(), transcription: !!groqApiKey(), semanticHighlights: !!groqApiKey() });
});

app.post('/api/transcriptions', privateApi, async (req, res) => {
  try {
    if (req.body.rightsConfirmed !== true) throw new Error('Confirm that you have the rights to transcribe and edit this video.');
    if (!groqApiKey()) return res.status(503).json({ error: 'AI speech is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
    const sourceId = String(req.body.sourceId || '');
    const source = jobs.get(sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const language = String(req.body.language || '').trim().toLowerCase();
    if (language && !/^[a-z]{2,3}$/.test(language)) throw new Error('Choose a valid language code.');
    const existing = [...transcriptionJobs.values()].find(item =>
      item.sourceId === sourceId && ['queued', 'processing', 'completed'].includes(item.status) && Date.now() - item.createdAt < TTL_MS
    );
    if (existing && existing.status !== 'failed') {
      return res.status(200).json({ id: existing.id, status: existing.status, reused: true });
    }
    const id = crypto.randomUUID();
    const task = {
      id, sourceId, language, status: 'queued', progress: 0, message: 'Waiting for your Windows host',
      words: [], transcriptText: '', duration: 0, chunkCount: 0, nextChunkIndex: 0,
      createdAt: Date.now()
    };
    transcriptionJobs.set(id, task);
    res.status(202).json({ id, status: task.status, message: task.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/transcriptions/:id', privateApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Transcription not found or expired.' });
  res.json({
    id: task.id, sourceId: task.sourceId, status: task.status,
    progress: task.progress || 0, message: task.message || '', error: task.error || null,
    duration: task.duration || 0, transcriptText: task.transcriptText || '',
    words: task.words || [], chunkCount: task.chunkCount || 0
  });
});

app.post('/api/ai-highlights', privateApi, async (req, res) => {
  try {
    if (!groqApiKey()) return res.status(503).json({ error: 'AI highlights are not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
    const transcriptionId = String(req.body.transcriptionId || '');
    const transcription = transcriptionJobs.get(transcriptionId);
    if (!transcription || transcription.status !== 'completed' || !transcription.words.length) {
      throw new Error('Generate a transcript for this video before asking AI to find highlights.');
    }
    const clipCount = Number(req.body.clipCount || 5);
    const clipSeconds = Number(req.body.clipSeconds || 30);
    if (!Number.isInteger(clipCount) || clipCount < 1 || clipCount > 10) throw new Error('Choose between 1 and 10 highlights.');
    if (!Number.isFinite(clipSeconds) || clipSeconds < 10 || clipSeconds > 90) throw new Error('Choose a clip length between 10 and 90 seconds.');
    const contentType = String(req.body.contentType || 'general').slice(0, 32);
    const instructions = String(req.body.instructions || '').trim().slice(0, 500);
    const id = crypto.randomUUID();
    const task = {
      id, transcriptionId, transcription, clipCount, clipSeconds, contentType, instructions,
      status: 'processing', progress: 0, message: 'Starting AI analysis', suggestions: [], createdAt: Date.now()
    };
    aiHighlightJobs.set(id, task);
    res.status(202).json({ id, status: task.status });
    setImmediate(() => runAiHighlightAnalysis(task));
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/ai-highlights/:id', privateApi, (req, res) => {
  const task = aiHighlightJobs.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'AI highlight analysis not found or expired.' });
  res.json({
    id: task.id, transcriptionId: task.transcriptionId, status: task.status,
    progress: task.progress || 0, message: task.message || '', error: task.error || null,
    suggestions: task.suggestions || []
  });
});



app.post('/api/social/copy', privateApi, async (req, res) => {
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'AI social copy is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
  try {
    const moment = String(req.body.moment || '').trim().slice(0, 800);
    if (!moment) throw new Error('Describe the clip or moment first.');
    const platform = String(req.body.platform || 'TikTok');
    const allowedPlatforms = ['TikTok','YouTube Shorts','Instagram Reels','Facebook Reels','LinkedIn','X'];
    if (!allowedPlatforms.includes(platform)) throw new Error('Choose a supported social platform.');
    const contentType = String(req.body.contentType || 'general').slice(0, 32);
    const sourceTitle = String(req.body.sourceTitle || '').slice(0, 100);
    const tone = String(req.body.tone || 'engaging, natural and not clickbait').slice(0, 120);
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.55,
        max_completion_tokens: 1800,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are a professional social video producer. Write accurate, platform-native social copy based only on the user-provided moment. Never invent events, statistics, quotes or claims. Make the hook specific, avoid generic clickbait, and respect platform tone. Return JSON only with: title (one short title), caption (platform-ready caption/description), hashtags (array of 3-8 relevant tags, without duplicate tags), hooks (array of 5 distinct short opening hooks).'
          },
          {
            role: 'user',
            content: JSON.stringify({ platform, contentType, sourceTitle, moment, tone })
          }
        ]
      }),
      signal: AbortSignal.timeout(90000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The social copy model returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'AI social copy failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let generated;
    try { generated = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('AI social copy did not return valid JSON.'); }
    const hashtags = Array.isArray(generated && generated.hashtags)
      ? generated.hashtags.map(tag => String(tag).replace(/^#+/,'').replace(/[^A-Za-z0-9_]/g,'')).filter(Boolean).slice(0,8)
      : [];
    const hooks = Array.isArray(generated && generated.hooks)
      ? generated.hooks.map(hook => String(hook).trim().slice(0,180)).filter(Boolean).slice(0,5)
      : [];
    const title = String(generated && generated.title || '').trim().slice(0,140);
    const caption = String(generated && generated.caption || '').trim().slice(0,1800);
    if (!title || !caption) throw new Error('The AI social copy response was missing a title or caption.');
    res.json({ title, caption, hashtags: hashtags.map(tag => '#' + tag), hooks, platform });
  } catch (error) {
    apiError(res, error, 400);
  }
});

function splitSpeechText(value, limit = 180) {
  const words = String(value || '').trim().split(/\s+/).filter(Boolean);
  const chunks = [];
  let current = '';
  for (const word of words) {
    if (word.length > limit) throw new Error('A word in the voiceover text is too long to synthesize.');
    const candidate = current ? current + ' ' + word : word;
    if (candidate.length > limit && current) {
      chunks.push(current);
      current = word;
    } else current = candidate;
  }
  if (current) chunks.push(current);
  return chunks;
}

app.post('/api/voiceovers', privateApi, async (req, res) => {
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'Voiceover AI is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
  try {
    const originalText = String(req.body.text || '').trim().slice(0, 800);
    if (!originalText) throw new Error('Enter narration text first.');
    const language = String(req.body.language || 'en').toLowerCase();
    if (!['en', 'ar'].includes(language)) throw new Error('Choose English or Arabic (Saudi) voice output.');
    const englishVoices = ['autumn','diana','hannah','austin','daniel','troy'];
    const arabicVoices = ['abdullah','fahad','sultan','lulwa','noura','aisha'];
    const allowedVoices = language === 'ar' ? arabicVoices : englishVoices;
    const voice = String(req.body.voice || (language === 'ar' ? 'noura' : 'hannah')).toLowerCase();
    if (!allowedVoices.includes(voice)) throw new Error('Choose a voice supported for the selected language.');
    let outputText = originalText;
    const shouldTranslate = req.body.translate === true;
    if (shouldTranslate) {
      const translateResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/gpt-oss-20b',
          temperature: 0.1,
          max_completion_tokens: 1200,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'Translate the supplied narration faithfully into ' + (language === 'ar' ? 'Saudi Arabic' : 'natural English') + '. Preserve names, numbers, tone and meaning. Return JSON only as {"translated_text":"..."}.' },
            { role: 'user', content: originalText }
          ]
        }),
        signal: AbortSignal.timeout(90000)
      });
      const raw = await translateResponse.text();
      let data;
      try { data = JSON.parse(raw); } catch { throw new Error('The translation service returned an invalid response.'); }
      if (!translateResponse.ok) {
        const message = data && data.error && data.error.message;
        throw new Error(message || 'The translation request failed (' + translateResponse.status + ').');
      }
      const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      let translated;
      try { translated = typeof answer === 'string' ? JSON.parse(answer) : answer; }
      catch { throw new Error('The translation model did not return valid JSON.'); }
      outputText = String(translated && translated.translated_text || '').trim().slice(0, 1200);
      if (!outputText) throw new Error('The translation model returned empty text.');
    }
    const chunks = splitSpeechText(outputText, 180);
    if (chunks.length > 5) throw new Error('Voiceover text is too long. Use 800 characters or fewer.');
    const model = language === 'ar' ? 'canopylabs/orpheus-arabic-saudi' : 'canopylabs/orpheus-v1-english';
    const audioChunks = [];
    for (let index = 0; index < chunks.length; index++) {
      const speechResponse = await fetch('https://api.groq.com/openai/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: chunks[index], voice, response_format: 'wav' }),
        signal: AbortSignal.timeout(90000)
      });
      if (!speechResponse.ok) {
        const message = await speechResponse.text();
        throw new Error('Voice generation failed for segment ' + (index + 1) + ': ' + message.slice(0, 220));
      }
      const audio = Buffer.from(await speechResponse.arrayBuffer());
      if (audio.length < 100 || audio.length > 12 * 1024 * 1024) throw new Error('The generated voice segment had an invalid size.');
      audioChunks.push({ index, text: chunks[index], audioBase64: audio.toString('base64') });
    }
    res.json({ originalText, outputText, language, voice, model, format: 'wav', chunks: audioChunks });
  } catch (error) {
    apiError(res, error, 400);
  }
});


app.post('/api/voiceover-assets', privateApi, async (req, res) => {
  const expectedBytes = Number(req.get('Content-Length'));
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 128 || expectedBytes > 15 * 1024 * 1024) {
    return res.status(413).json({ error: 'A voiceover WAV file must be between 128 bytes and 15 MB.' });
  }
  const contentType = String(req.get('Content-Type') || '').toLowerCase().split(';')[0].trim();
  if (!['audio/wav','audio/x-wav','application/octet-stream'].includes(contentType)) {
    return res.status(415).json({ error: 'Upload a WAV voiceover file.' });
  }
  const id = crypto.randomUUID();
  const dir = path.join(ROOT, 'voiceover-' + id);
  const target = path.join(dir, 'voiceover.wav');
  await fsp.mkdir(dir, { recursive: true });
  let received = 0;
  const chunks = [];
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > expectedBytes || received > 15 * 1024 * 1024) return callback(new Error('Voiceover upload exceeded its size limit.'));
      chunks.push(chunk);
      callback();
    }
  });
  try {
    await pipeline(req, limiter);
    if (received !== expectedBytes) throw new Error('Voiceover upload size did not match Content-Length.');
    const buffer = Buffer.concat(chunks);
    if (buffer.toString('ascii',0,4) !== 'RIFF' || buffer.toString('ascii',8,12) !== 'WAVE') {
      throw new Error('The uploaded file is not a valid WAV audio file.');
    }
    await fsp.writeFile(target, buffer, { flag: 'wx' });
    const displayName = cleanUploadFilename(req.get('X-ViceClips-Filename') || 'voiceover.wav');
    const asset = { id, dir, filePath: target, filename: displayName, bytes: received, createdAt: Date.now() };
    voiceoverAssets.set(id, asset);
    res.status(201).json({ id, filename: displayName, bytes: received, expiresInSeconds: Math.floor(TTL_MS / 1000) });
  } catch (error) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    apiError(res, error, 400);
  }
});

app.post('/api/clip', privateApi, async (req, res) => {
  try {
    const sourceId = String(req.body.sourceId || '');
    const source = jobs.get(sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const start = Number(req.body.start);
    const end = Number(req.body.end);
    const duration = end - start;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || duration < 1 || duration > 180) {
      throw new Error('Choose a clip between 1 and 180 seconds with a valid start and end.');
    }
    const aspectRatio = String(req.body.aspectRatio || '9:16');
    if (!['9:16', '1:1', '16:9'].includes(aspectRatio)) throw new Error('Choose 9:16, 1:1 or 16:9 output.');
    const layout = String(req.body.layout || 'fill');
    if (!['fill', 'fit'].includes(layout)) throw new Error('Choose a supported framing layout.');
    const overlayText = String(req.body.overlayText || '').trim().slice(0, 100);
    const overlayColor = String(req.body.overlayColor || '#ffffff');
    if (!/^#[0-9a-f]{6}$/i.test(overlayColor)) throw new Error('Choose a valid overlay colour.');
    const audioEnhance = req.body.audioEnhance === true;
    const focalX = Number(req.body.focalX === undefined ? 50 : req.body.focalX);
    if (!Number.isFinite(focalX) || focalX < 0 || focalX > 100) throw new Error('Focus position must be between 0 and 100.');
    const smartReframe = req.body.smartReframe === true;
    if (smartReframe && !groqApiKey()) throw new Error('AI Reframe needs VICECLIPS_GROQ_API_KEY configured by the owner.');
    const brollSourceId = String(req.body.brollSourceId || '');
    let brollSourceStart = 0;
    let brollAt = 0;
    let brollDuration = 0;
    if (brollSourceId) {
      const brollSource = jobs.get(brollSourceId);
      if (!brollSource || brollSource.status !== 'completed' || !brollSource.filePath || brollSource.audioOnly) {
        throw new Error('Choose a completed video source for B-roll.');
      }
      if (brollSourceId === sourceId) throw new Error('Choose a different video for B-roll.');
      brollSourceStart = Number(req.body.brollSourceStart || 0);
      brollAt = Number(req.body.brollAt || 0);
      brollDuration = Number(req.body.brollDuration || 6);
      if (!Number.isFinite(brollSourceStart) || brollSourceStart < 0) throw new Error('B-roll source start must be 0 seconds or greater.');
      if (!Number.isFinite(brollAt) || brollAt < 0 || brollAt >= duration) throw new Error('B-roll must start inside the clip.');
      if (!Number.isFinite(brollDuration) || brollDuration < 1 || brollDuration > 30 || brollAt + brollDuration > duration) {
        throw new Error('B-roll must last 1 to 30 seconds and finish before the clip ends.');
      }
    }
    const voiceoverAssetId = String(req.body.voiceoverAssetId || '');
    let voiceoverAt = 0;
    let voiceoverVolume = 1;
    if (voiceoverAssetId) {
      const voiceoverAsset = voiceoverAssets.get(voiceoverAssetId);
      if (!voiceoverAsset || !voiceoverAsset.filePath || Date.now() - voiceoverAsset.createdAt > TTL_MS) {
        throw new Error('Choose a recently generated voiceover WAV segment.');
      }
      voiceoverAt = Number(req.body.voiceoverAt || 0);
      voiceoverVolume = Number(req.body.voiceoverVolume === undefined ? 1 : req.body.voiceoverVolume);
      if (!Number.isFinite(voiceoverAt) || voiceoverAt < 0 || voiceoverAt >= duration) throw new Error('Voiceover start must be inside the clip.');
      if (!Number.isFinite(voiceoverVolume) || voiceoverVolume < 0 || voiceoverVolume > 2) throw new Error('Voiceover volume must be between 0 and 2.');
    }
    const transcriptionId = String(req.body.transcriptionId || '');
    const captionStyle = String(req.body.captionStyle || 'karaoke').toLowerCase();
    if (!['karaoke', 'bold', 'clean'].includes(captionStyle)) throw new Error('Choose a supported caption style.');
    if (transcriptionId) {
      const transcript = transcriptionJobs.get(transcriptionId);
      if (!transcript || transcript.status !== 'completed' || transcript.sourceId !== sourceId || !transcript.words.length) {
        throw new Error('Choose a completed transcript for this exact source video.');
      }
    }
    const id = crypto.randomUUID();
    const dir = path.join(ROOT, 'clip-' + id);
    await fsp.mkdir(dir, { recursive: true });
    const clip = {
      id, dir, sourceId, start, end, duration, aspectRatio, layout,
      overlayText, overlayColor, audioEnhance, focalX, smartReframe, brollSourceId, brollSourceStart, brollAt, brollDuration, voiceoverAssetId, voiceoverAt, voiceoverVolume, transcriptionId, captionStyle,
      status: 'queued', progress: 0,
      message: onlineWindowsWorkers().length
        ? 'Queued for local Windows rendering'
        : 'Waiting for the Windows host to reconnect',
      createdAt: Date.now(),
      filename: 'ViceClips-' + id + '.mp4'
    };
    clips.set(id, clip);
    res.status(202).json({ id, status: clip.status, message: clip.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});
app.get('/api/clip/:id',privateApi,(req,res) => {
  const c = clips.get(req.params.id);
  if (!c) return res.status(404).json({error:'Clip job not found or expired.'});
  res.json({id:c.id,status:c.status,progress:c.progress,message:c.message,error:c.error || null,filename:c.filename,aspectRatio:c.aspectRatio || '9:16',captionsEnabled:!!c.transcriptionId});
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
app.locals.voiceoverAssets = voiceoverAssets;
app.locals.highlightJobs = highlightJobs;
app.locals.transcriptionJobs = transcriptionJobs;
app.locals.aiHighlightJobs = aiHighlightJobs;
app.locals.downloadTickets = downloadTickets;
app.locals.windowsWorkers = windowsWorkers;
app.locals.workerPairCodes = workerPairCodes;
app.locals.maxUploadBytes = MAX_BYTES;
app.locals.uploadSessions = uploadSessions;
app.locals.uploadChunkBytes = UPLOAD_CHUNK_BYTES;
module.exports = app;
);
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !/^[a-f0-9]{32}$/i.test(parts[1]) || !/^[a-f0-9]{128}$/i.test(parts[2])) return false;
  const expected = Buffer.from(parts[2], 'hex');
  const actual = Buffer.from(await scryptAsync(password, parts[1], 64));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

app.get('/api/accounts/status', (_req, res) => {
  res.json({ enabled: !!getPool(), databaseConfigured: !!String(process.env.DATABASE_URL || '').trim() });
});

app.post('/api/accounts/register', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Customer accounts need PostgreSQL. Add DATABASE_URL to the hosting environment and redeploy.' });
  try {
    await ensureSchema();
    const email = String(req.body.email || '').trim().toLowerCase();
    const displayName = String(req.body.displayName || '').trim().slice(0, 60);
    const password = String(req.body.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) throw new Error('Enter a valid email address.');
    if (displayName.length < 2) throw new Error('Enter a name with at least two characters.');
    if (password.length < 12 || password.length > 128) throw new Error('Use a password between 12 and 128 characters.');
    const expected = process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '';
    if (expected.length < 32) throw new Error('The account signing key is not configured on the server.');
    const passwordHash = await makePasswordHash(password);
    const client = await pool.connect();
    let user, workspace;
    try {
      await client.query('BEGIN');
      const userResult = await client.query(
        'INSERT INTO vc_users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id, email, display_name',
        [email, passwordHash, displayName]
      );
      user = userResult.rows[0];
      const workspaceResult = await client.query(
        'INSERT INTO vc_workspaces (name, slug, owner_user_id) VALUES ($1, $2, $3) RETURNING id, name, slug',
        [displayName + \"'s Workspace\", accountSlug(displayName), user.id]
      );
      workspace = workspaceResult.rows[0];
      await client.query(
        'INSERT INTO vc_workspace_members (workspace_id, user_id, role, joined_at) VALUES ($1, $2, $3, now())',
        [workspace.id, user.id, 'owner']
      );
      await client.query('INSERT INTO vc_credit_accounts (workspace_id, balance) VALUES ($1, 0)', [workspace.id]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (error.code === '23505') return res.status(409).json({ error: 'An account with that email already exists. Sign in instead.' });
      throw error;
    } finally {
      client.release();
    }
    const remember = req.body.remember !== false;
    const session = await createDatabaseSession(res, remember, 'customer', { userId: user.id, workspaceId: workspace.id });
    res.status(201).json({
      authenticated: true,
      account: { id: user.id, email: user.email, displayName: user.display_name },
      workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
      remembered: remember,
      expiresAt: session.expiresAt,
      emailVerificationRequired: false
    });
  } catch (error) {
    console.error('[accounts] registration failed:', error.message);
    apiError(res, error, 400);
  }
});

app.post('/api/accounts/login', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Customer accounts need PostgreSQL. Add DATABASE_URL to the hosting environment and redeploy.' });
  try {
    await ensureSchema();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!email || !password) throw new Error('Enter your email and password.');
    const userResult = await pool.query(
      'SELECT id, email, display_name, password_hash FROM vc_users WHERE lower(email) = $1 LIMIT 1',
      [email]
    );
    const user = userResult.rows[0];
    if (!user || !user.password_hash || !(await verifyPassword(password, user.password_hash))) {
      return res.status(401).json({ error: 'Email or password is incorrect.' });
    }
    const workspaceResult = await pool.query(
      'SELECT w.id, w.name, w.slug, m.role FROM vc_workspaces w JOIN vc_workspace_members m ON m.workspace_id = w.id WHERE m.user_id = $1 ORDER BY CASE WHEN m.role = \\'owner\\' THEN 0 ELSE 1 END, w.created_at ASC LIMIT 1',
      [user.id]
    );
    const workspace = workspaceResult.rows[0];
    if (!workspace) return res.status(403).json({ error: 'This account is not a member of a ViceClips workspace.' });
    const remember = req.body.remember !== false;
    const session = await createDatabaseSession(res, remember, 'customer', { userId: user.id, workspaceId: workspace.id });
    res.setHeader('Cache-Control','no-store');
    res.json({
      authenticated: true,
      account: { id: user.id, email: user.email, displayName: user.display_name },
      workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug, role: workspace.role },
      remembered: remember,
      expiresAt: session.expiresAt
    });
  } catch (error) {
    console.error('[accounts] sign-in failed:', error.message);
    apiError(res, error, 400);
  }
});

app.get('/api/accounts/me', privateApi, async (req, res) => {
  if (!req.userId || !req.workspaceId || req.workspaceId === 'legacy-shared') {
    return res.status(404).json({ error: 'This session uses invite-code access rather than a personal account.' });
  }
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'The account database is unavailable.' });
  try {
    const result = await pool.query(
      'SELECT u.id, u.email, u.display_name, w.id AS workspace_id, w.name AS workspace_name, m.role FROM vc_users u JOIN vc_workspace_members m ON m.user_id = u.id JOIN vc_workspaces w ON w.id = m.workspace_id WHERE u.id = $1 AND w.id = $2 LIMIT 1',
      [req.userId, req.workspaceId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Account workspace not found.' });
    const row = result.rows[0];
    res.json({ account: { id: row.id, email: row.email, displayName: row.display_name }, workspace: { id: row.workspace_id, name: row.workspace_name, role: row.role } });
  } catch (error) { apiError(res,error,503); }
});

app.delete('/api/accounts/session', privateApi, async (req, res) => {
  const pool = getPool();
  if (pool && req.userId) {
    const cookieValue = getCookie(req, SESSION_COOKIE);
    const tokenHash = crypto.createHash('sha256').update(cookieValue).digest();
    await pool.query('DELETE FROM vc_sessions WHERE user_id = $1 AND token_hash = $2', [req.userId, tokenHash]).catch(() => {});
  }
  clearSessionCookie(res);
  res.status(204).end();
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
  const recoverExpired = collection => {
    for (const task of collection.values()) {
      if (task.status !== 'processing' && task.status !== 'downloading') continue;
      if (!task.leaseAt || now - task.leaseAt <= 5 * 60 * 1000) continue;
      const owner = windowsWorkers.get(task.assignedWorkerId);
      if (!owner || now - owner.lastSeen > 5 * 60 * 1000) {
        task.status = 'queued';
        task.assignedWorkerId = null;
        task.leaseAt = null;
        task.message = 'The previous worker disconnected. Waiting for the Windows host.';
      }
    }
  };
  recoverExpired(jobs);
  recoverExpired(highlightJobs);
  recoverExpired(transcriptionJobs);
  recoverExpired(clips);

  const download = [...jobs.values()].find(item =>
    item.engine === 'windows' && item.status === 'queued' &&
    (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (download) {
    download.status = 'downloading';
    download.assignedWorkerId = req.worker.id;
    download.leaseAt = now;
    download.stage = 'Starting on Windows';
    download.message = 'Windows helper accepted the job';
    return res.json({ job: {
      jobType: 'download',
      id: download.id, url: download.url, mode: download.mode, audioOnly: download.audioOnly,
      quality: download.quality, format: download.format, audioQuality: download.audioQuality,
      options: download.options
    } });
  }

  const analysis = [...highlightJobs.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (analysis) {
    analysis.status = 'processing';
    analysis.assignedWorkerId = req.worker.id;
    analysis.leaseAt = now;
    analysis.progress = 5;
    analysis.message = 'Scanning visual scene changes on the Windows host';
    const source = jobs.get(analysis.sourceId);
    return res.json({ job: {
      jobType: 'analysis',
      id: analysis.id,
      sourceId: analysis.sourceId,
      sourceFilename: source?.filename || 'source.mp4'
    } });
  }

  const transcription = [...transcriptionJobs.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (transcription) {
    transcription.status = 'processing';
    transcription.assignedWorkerId = req.worker.id;
    transcription.leaseAt = now;
    transcription.progress = 3;
    transcription.message = 'Preparing audio for timestamped transcription';
    const source = jobs.get(transcription.sourceId);
    return res.json({ job: {
      jobType: 'transcription',
      id: transcription.id,
      sourceId: transcription.sourceId,
      sourceFilename: source?.filename || 'source.mp4'
    } });
  }

  const clip = [...clips.values()].find(item =>
    item.status === 'queued' && (!item.assignedWorkerId || item.assignedWorkerId === req.worker.id)
  );
  if (clip) {
    clip.status = 'processing';
    clip.assignedWorkerId = req.worker.id;
    clip.leaseAt = now;
    clip.progress = 5;
    clip.message = 'Preparing local clip render';
    const source = jobs.get(clip.sourceId);
    return res.json({ job: {
      jobType: 'clip',
      id: clip.id,
      sourceId: clip.sourceId,
      sourceFilename: source?.filename || 'source.mp4',
      start: clip.start,
      end: clip.end,
      aspectRatio: clip.aspectRatio,
      layout: clip.layout,
      overlayText: clip.overlayText,
      overlayColor: clip.overlayColor,
      audioEnhance: clip.audioEnhance,
      focalX: Number.isFinite(clip.focalX) ? clip.focalX : 50,
      smartReframe: clip.smartReframe === true,
      brollSourceId: clip.brollSourceId || '',
      brollSourceFilename: clip.brollSourceId ? (jobs.get(clip.brollSourceId)?.filename || 'broll.mp4') : '',
      brollSourceStart: Number(clip.brollSourceStart) || 0,
      brollAt: Number(clip.brollAt) || 0,
      brollDuration: Number(clip.brollDuration) || 0,
      voiceoverAssetId: clip.voiceoverAssetId || '',
      voiceoverAt: Number(clip.voiceoverAt) || 0,
      voiceoverVolume: Number.isFinite(clip.voiceoverVolume) ? clip.voiceoverVolume : 1,
      transcriptionId: clip.transcriptionId || '',
      captionStyle: clip.captionStyle || 'karaoke'
    } });
  }

  res.json({ job: null });
});

app.get('/api/worker/highlights/:id/source', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  const source = task && jobs.get(task.sourceId);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this highlight scan is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/highlights/:id/progress', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  const progress = Number(req.body.progress);
  if (Number.isFinite(progress)) task.progress = Math.min(99, Math.max(task.progress || 0, progress));
  task.message = String(req.body.message || 'Scanning visual scene changes').slice(0, 180);
  task.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/highlights/:id/result', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  try {
    const duration = Number(req.body.duration);
    const suggestions = buildSceneSuggestions({
      sceneTimes: req.body.sceneTimes,
      duration,
      clipCount: task.clipCount,
      clipSeconds: task.clipSeconds
    });
    task.duration = duration;
    task.sceneCount = Array.isArray(req.body.sceneTimes) ? req.body.sceneTimes.length : 0;
    task.suggestions = suggestions;
    task.progress = 100;
    task.status = 'completed';
    task.message = suggestions.length
      ? 'Visual activity scan complete. Review the suggested moments.'
      : 'The scan finished, but no strong scene changes were found.';
    task.finishedAt = Date.now();
    task.leaseAt = Date.now();
    res.json({ ok: true, suggestions: suggestions.length });
  } catch (error) {
    res.status(400).json({ error: error.message || 'The scan result was invalid.' });
  }
});

app.post('/api/worker/highlights/:id/fail', windowsWorkerApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That highlight scan is no longer assigned to this Windows host.' });
  }
  task.status = 'failed';
  task.error = String(req.body.error || 'The Windows host could not scan this source.').slice(0, 360);
  task.message = task.error;
  task.finishedAt = Date.now();
  task.leaseAt = Date.now();
  res.json({ ok: true });
});


app.get('/api/worker/transcriptions/:id/source', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  const source = task && jobs.get(task.sourceId);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this transcription is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/transcriptions/:id/progress', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  const duration = Number(req.body.duration);
  const chunkCount = Number(req.body.chunkCount);
  if (Number.isFinite(duration) && duration > 0) task.duration = duration;
  if (Number.isInteger(chunkCount) && chunkCount > 0 && chunkCount <= 360) task.chunkCount = chunkCount;
  task.message = String(req.body.message || 'Extracting speech audio').slice(0, 180);
  task.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/transcriptions/:id/chunks', windowsWorkerApi, async (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'VICECLIPS_GROQ_API_KEY is not configured on the hosting service.' });
  const index = Number(req.get('X-ViceClips-Chunk-Index'));
  const offsetSeconds = Number(req.get('X-ViceClips-Chunk-Offset-Seconds'));
  if (!Number.isInteger(index) || index !== task.nextChunkIndex || index < 0 || index >= 360) {
    return res.status(409).json({ error: 'Transcription audio chunks arrived out of order. Retry the transcription.' });
  }
  if (!Number.isFinite(offsetSeconds) || offsetSeconds < 0 || offsetSeconds > 24 * 60 * 60) {
    return res.status(400).json({ error: 'The audio chunk timestamp is invalid.' });
  }
  const maxBytes = 22 * 1024 * 1024;
  const parts = [];
  let received = 0;
  try {
    for await (const part of req) {
      received += part.length;
      if (received > maxBytes) throw new Error('An audio chunk exceeded 22 MB. Retry with shorter audio chunks.');
      parts.push(part);
    }
    if (received < 128) throw new Error('The audio chunk is empty or invalid.');
    const form = new FormData();
    form.append('file', new Blob([Buffer.concat(parts)], { type: 'audio/flac' }), 'viceclips-audio-' + index + '.flac');
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'word');
    form.append('timestamp_granularities[]', 'segment');
    form.append('temperature', '0');
    if (task.language) form.append('language', task.language);
    const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey },
      body: form,
      signal: AbortSignal.timeout(180000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The speech service returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'Speech transcription failed (' + response.status + ').');
    }
    const normalized = normalizeTranscriptWords(data, offsetSeconds);
    if (!normalized.length && String(data.text || '').trim()) {
      throw new Error('The speech service returned text without word timestamps. Please retry the transcription.');
    }
    task.words.push(...normalized);
    if (String(data.text || '').trim()) task.transcriptText += (task.transcriptText ? ' ' : '') + String(data.text).trim();
    task.nextChunkIndex += 1;
    task.progress = task.chunkCount
      ? Math.min(92, 8 + Math.round(task.nextChunkIndex / task.chunkCount * 82))
      : Math.min(92, task.progress + 8);
    task.message = 'Transcribed audio chunk ' + task.nextChunkIndex + (task.chunkCount ? ' of ' + task.chunkCount : '');
    task.leaseAt = Date.now();
    res.json({ ok: true, chunkIndex: index, words: normalized.length, progress: task.progress });
  } catch (error) {
    task.status = 'failed';
    task.error = String(error && error.message || 'The speech chunk could not be transcribed.').slice(0, 360);
    task.message = task.error;
    task.finishedAt = Date.now();
    res.status(400).json({ error: task.error });
  }
});

app.post('/api/worker/transcriptions/:id/complete', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  if (!task.words.length) {
    task.status = 'failed';
    task.error = 'No speech words were detected in this source.';
    task.message = task.error;
    task.finishedAt = Date.now();
    return res.status(422).json({ error: task.error });
  }
  task.words.sort((a, b) => a.start - b.start);
  task.status = 'completed';
  task.progress = 100;
  task.message = 'Transcript and word timestamps are ready.';
  task.finishedAt = Date.now();
  task.leaseAt = Date.now();
  res.json({ ok: true, words: task.words.length });
});

app.post('/api/worker/transcriptions/:id/fail', windowsWorkerApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task || task.status !== 'processing' || task.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That transcription is no longer assigned to this Windows host.' });
  }
  task.status = 'failed';
  task.error = String(req.body.error || 'The Windows host could not transcribe this source.').slice(0, 360);
  task.message = task.error;
  task.finishedAt = Date.now();
  res.json({ ok: true });
});


app.post('/api/worker/clips/:id/reframe', windowsWorkerApi, async (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id || clip.smartReframe !== true) {
    return res.status(404).json({ error: 'AI Reframe is not enabled for this assigned clip.' });
  }
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'VICECLIPS_GROQ_API_KEY is not configured on the hosting service.' });
  const frames = Array.isArray(req.body.frames) ? req.body.frames : [];
  if (frames.length < 2 || frames.length > 3) return res.status(400).json({ error: 'AI Reframe requires two or three sampled frames.' });
  try {
    const imageParts = [];
    const sampleTimes = [];
    for (let index = 0; index < frames.length; index++) {
      const frame = frames[index];
      const time = Number(frame.time);
      const encoded = String(frame.imageBase64 || '');
      if (!Number.isFinite(time) || time < 0 || time > clip.duration || encoded.length > 750000) {
        throw new Error('A sampled frame has invalid timing or size.');
      }
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length < 100 || bytes.length > 550000 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
        throw new Error('A sampled frame is not a valid JPEG image.');
      }
      sampleTimes.push(time);
      imageParts.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + bytes.toString('base64') } });
    }
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen/qwen3.8-27b',
        temperature: 0.1,
        max_completion_tokens: 700,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are a video reframing assistant. Inspect the supplied video frames in chronological order. Identify the main visible person or the central gameplay/action subject that should stay inside a vertical crop. For each image return its index and center_x as a number from 0 to 1 representing the horizontal center of the subject in the full frame. Prefer the main active subject over decorative UI, subtitles or background. If no clear person exists, choose the visual action center. Never invent an off-screen subject. Return JSON only: {"frames":[{"index":0,"center_x":0.5,"confidence":0.8}]}'
          },
          { role: 'user', content: [{ type: 'text', text: 'These are three chronological samples from a ' + clip.duration.toFixed(1) + ' second clip. Keep the same main subject or gameplay action centered through the clip. Return one horizontal center for each supplied frame in the same order.' }].concat(imageParts) }
        ]
      }),
      signal: AbortSignal.timeout(90000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The vision service returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'The vision model request failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let parsed;
    try { parsed = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('The vision model did not return valid framing data.'); }
    const returned = Array.isArray(parsed && parsed.frames) ? parsed.frames : [];
    const points = sampleTimes.map((time, index) => {
      const result = returned.find(item => Number(item.index) === index) || returned[index] || {};
      const centerX = Number(result.center_x);
      const confidence = Number(result.confidence);
      if (!Number.isFinite(centerX) || centerX < 0 || centerX > 1) throw new Error('The vision model returned an invalid subject position.');
      return { time, centerX: Math.round(centerX * 1000) / 1000, confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5 };
    });
    clip.reframePoints = points;
    res.json({ ok: true, points });
  } catch (error) {
    res.status(502).json({ error: String(error && error.message || 'AI Reframe could not analyze these frames.').slice(0, 300) });
  }
});

app.get('/api/worker/clips/:id/captions', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const transcript = clip && clip.transcriptionId ? transcriptionJobs.get(clip.transcriptionId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !transcript || transcript.status !== 'completed' || transcript.sourceId !== clip.sourceId) {
    return res.status(404).json({ error: 'A completed matching transcript is required to render captions.' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.type('text/plain; charset=utf-8').send(buildAssCaptions(transcript.words, {
    clipStart: clip.start,
    clipEnd: clip.end,
    style: clip.captionStyle
  }));
});



app.get('/api/worker/clips/:id/voiceover-source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const asset = clip && clip.voiceoverAssetId ? voiceoverAssets.get(clip.voiceoverAssetId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !asset || !asset.filePath || !fs.existsSync(asset.filePath)) {
    return res.status(404).json({ error: 'The selected voiceover WAV is no longer available.' });
  }
  sendInlineMedia(res, asset.filePath);
});

app.get('/api/worker/clips/:id/broll-source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const source = clip && clip.brollSourceId ? jobs.get(clip.brollSourceId) : null;
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
    return res.status(404).json({ error: 'The B-roll video for this render is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.get('/api/worker/clips/:id/source', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  const source = clip && jobs.get(clip.sourceId);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id ||
      !source || source.status !== 'completed' || !source.filePath) {
    return res.status(404).json({ error: 'The source for this clip render is no longer available.' });
  }
  sendInlineMedia(res, source.filePath);
});

app.post('/api/worker/clips/:id/progress', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  const progress = Number(req.body.progress);
  if (Number.isFinite(progress)) clip.progress = Math.min(99, Math.max(clip.progress || 0, progress));
  clip.message = String(req.body.message || 'Rendering on the Windows host').slice(0, 180);
  clip.leaseAt = Date.now();
  res.json({ ok: true });
});

app.post('/api/worker/clips/:id/fail', windowsWorkerApi, (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  clip.status = 'failed';
  clip.error = String(req.body.error || 'The Windows host could not render this clip.').slice(0, 360);
  clip.message = clip.error;
  clip.finishedAt = Date.now();
  clip.leaseAt = Date.now();
  res.json({ ok: true });
});

app.put('/api/worker/clips/:id/file', windowsWorkerApi, async (req, res) => {
  const clip = clips.get(req.params.id);
  if (!clip || clip.status !== 'processing' || clip.assignedWorkerId !== req.worker.id) {
    return res.status(404).json({ error: 'That clip render is no longer assigned to this Windows host.' });
  }
  const expectedBytes = Number(req.get('Content-Length'));
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 12 || expectedBytes > MAX_BYTES) {
    return res.status(413).json({ error: 'The rendered clip must be between 12 bytes and 1 GB.' });
  }
  const target = path.join(clip.dir, 'rendered.mp4');
  const temporary = target + '.' + crypto.randomUUID() + '.part';
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > MAX_BYTES || received > expectedBytes) return callback(new Error('The rendered clip exceeded its declared size or the 1 GB limit.'));
      callback(null, chunk);
    }
  });
  try {
    await pipeline(req, limiter, fs.createWriteStream(temporary, { flags: 'wx' }));
    const stat = await fsp.stat(temporary);
    if (!stat.isFile() || stat.size !== expectedBytes || stat.size < 12) throw new Error('The rendered clip size did not match its Content-Length.');
    if (!await hasSupportedVideoSignature(temporary, 'mp4')) throw new Error('The Windows host returned a file that is not a valid MP4 container.');
    await probeUploadedVideo(temporary);
    await fsp.rename(temporary, target);
    clip.filePath = target;
    clip.filename = clip.filename || ('ViceClips-' + clip.id + '.mp4');
    clip.progress = 100;
    clip.status = 'completed';
    clip.message = 'Your clip is ready';
    clip.finishedAt = Date.now();
    clip.leaseAt = Date.now();
    res.json({ ok: true, filename: clip.filename, bytes: stat.size });
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    res.status(400).json({ error: error.message || 'The rendered clip upload failed.' });
  }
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
app.post('/api/highlights', privateApi, async (req, res) => {
  try {
    if (req.body.rightsConfirmed !== true) throw new Error('Confirm that you own this source or have permission to analyze and edit it.');
    const sourceId = String(req.body.sourceId || '');
    const source = jobs.get(sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const clipCount = Number(req.body.clipCount || 5);
    const clipSeconds = Number(req.body.clipSeconds || 30);
    if (!Number.isInteger(clipCount) || clipCount < 1 || clipCount > 10) throw new Error('Choose between 1 and 10 suggested clips.');
    if (!Number.isFinite(clipSeconds) || clipSeconds < 10 || clipSeconds > 90) throw new Error('Choose a clip length between 10 and 90 seconds.');
    const id = crypto.randomUUID();
    const task = {
      id, sourceId, clipCount, clipSeconds,
      status: 'queued', progress: 0, message: onlineWindowsWorkers().length
        ? 'Waiting for the Windows host'
        : 'Waiting for the Windows host to reconnect',
      createdAt: Date.now()
    };
    highlightJobs.set(id, task);
    res.status(202).json({ id, status: task.status, message: task.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/highlights/:id', privateApi, (req, res) => {
  const task = highlightJobs.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Highlight scan not found or expired.' });
  res.json({
    id: task.id, sourceId: task.sourceId, status: task.status,
    progress: task.progress || 0, message: task.message || '',
    error: task.error || null, duration: task.duration || null,
    sceneCount: task.sceneCount || 0, suggestions: task.suggestions || []
  });
});



function groqApiKey() {
  return String(process.env.VICECLIPS_GROQ_API_KEY || process.env.GROQ_API_KEY || '').trim();
}

async function runAiHighlightAnalysis(task) {
  const apiKey = groqApiKey();
  if (!apiKey) {
    task.status = 'failed';
    task.error = 'AI features are not configured yet. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.';
    task.finishedAt = Date.now();
    return;
  }
  try {
    task.progress = 10;
    task.message = 'Preparing timestamped transcript for AI review';
    const segments = buildTimedTranscript(task.transcription.words, 14);
    const transcript = segments.map(item =>
      '[' + item.start.toFixed(1) + '-' + item.end.toFixed(1) + '] ' + item.text
    ).join('\n');
    const prompt = {
      content_type: task.contentType,
      instructions: task.instructions || 'Find the most compelling moments for short-form social video.',
      video_duration_seconds: task.transcription.duration,
      requested_clip_count: task.clipCount,
      preferred_clip_seconds: task.clipSeconds,
      transcript
    };
    task.progress = 25;
    task.message = 'AI is evaluating hooks, context, reactions and payoffs';
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.2,
        max_completion_tokens: 3500,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are ViceClips, an expert short-form video editor. Analyze only the supplied timestamped transcript. Pick moments with a clear hook, interesting idea, humor, surprise, emotion, useful insight, strong reaction, setup and payoff. Preserve enough context; do not invent events or timestamps. Return JSON only with a suggestions array. Each item must contain start_seconds, end_seconds, score (0-100), title, reason and category. Use timestamps that cover the exact evidence in the transcript. Each clip must be 10 to 90 seconds and must fit inside the source duration. Prefer distinct non-overlapping moments.'
          },
          { role: 'user', content: JSON.stringify(prompt) }
        ]
      }),
      signal: AbortSignal.timeout(120000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The AI provider returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'The AI highlight model request failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let parsed;
    try { parsed = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('The AI highlight model did not return valid JSON.'); }
    task.suggestions = validateAiSuggestions(parsed, task.transcription.duration, task.clipCount, task.clipSeconds);
    task.progress = 100;
    task.status = 'completed';
    task.message = task.suggestions.length
      ? 'AI found ' + task.suggestions.length + ' moments. Review each one before exporting.'
      : 'The transcript was analyzed, but no suitable moments were returned. Try different instructions.';
    task.finishedAt = Date.now();
  } catch (error) {
    task.status = 'failed';
    task.error = String(error && error.message || 'AI highlight analysis failed.').slice(0, 360);
    task.message = task.error;
    task.finishedAt = Date.now();
  }
}

app.get('/api/ai/status', privateApi, (_req, res) => {
  res.json({ groqConfigured: !!groqApiKey(), transcription: !!groqApiKey(), semanticHighlights: !!groqApiKey() });
});

app.post('/api/transcriptions', privateApi, async (req, res) => {
  try {
    if (req.body.rightsConfirmed !== true) throw new Error('Confirm that you have the rights to transcribe and edit this video.');
    if (!groqApiKey()) return res.status(503).json({ error: 'AI speech is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
    const sourceId = String(req.body.sourceId || '');
    const source = jobs.get(sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const language = String(req.body.language || '').trim().toLowerCase();
    if (language && !/^[a-z]{2,3}$/.test(language)) throw new Error('Choose a valid language code.');
    const existing = [...transcriptionJobs.values()].find(item =>
      item.sourceId === sourceId && ['queued', 'processing', 'completed'].includes(item.status) && Date.now() - item.createdAt < TTL_MS
    );
    if (existing && existing.status !== 'failed') {
      return res.status(200).json({ id: existing.id, status: existing.status, reused: true });
    }
    const id = crypto.randomUUID();
    const task = {
      id, sourceId, language, status: 'queued', progress: 0, message: 'Waiting for your Windows host',
      words: [], transcriptText: '', duration: 0, chunkCount: 0, nextChunkIndex: 0,
      createdAt: Date.now()
    };
    transcriptionJobs.set(id, task);
    res.status(202).json({ id, status: task.status, message: task.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/transcriptions/:id', privateApi, (req, res) => {
  const task = transcriptionJobs.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Transcription not found or expired.' });
  res.json({
    id: task.id, sourceId: task.sourceId, status: task.status,
    progress: task.progress || 0, message: task.message || '', error: task.error || null,
    duration: task.duration || 0, transcriptText: task.transcriptText || '',
    words: task.words || [], chunkCount: task.chunkCount || 0
  });
});

app.post('/api/ai-highlights', privateApi, async (req, res) => {
  try {
    if (!groqApiKey()) return res.status(503).json({ error: 'AI highlights are not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
    const transcriptionId = String(req.body.transcriptionId || '');
    const transcription = transcriptionJobs.get(transcriptionId);
    if (!transcription || transcription.status !== 'completed' || !transcription.words.length) {
      throw new Error('Generate a transcript for this video before asking AI to find highlights.');
    }
    const clipCount = Number(req.body.clipCount || 5);
    const clipSeconds = Number(req.body.clipSeconds || 30);
    if (!Number.isInteger(clipCount) || clipCount < 1 || clipCount > 10) throw new Error('Choose between 1 and 10 highlights.');
    if (!Number.isFinite(clipSeconds) || clipSeconds < 10 || clipSeconds > 90) throw new Error('Choose a clip length between 10 and 90 seconds.');
    const contentType = String(req.body.contentType || 'general').slice(0, 32);
    const instructions = String(req.body.instructions || '').trim().slice(0, 500);
    const id = crypto.randomUUID();
    const task = {
      id, transcriptionId, transcription, clipCount, clipSeconds, contentType, instructions,
      status: 'processing', progress: 0, message: 'Starting AI analysis', suggestions: [], createdAt: Date.now()
    };
    aiHighlightJobs.set(id, task);
    res.status(202).json({ id, status: task.status });
    setImmediate(() => runAiHighlightAnalysis(task));
  } catch (error) {
    apiError(res, error, 400);
  }
});

app.get('/api/ai-highlights/:id', privateApi, (req, res) => {
  const task = aiHighlightJobs.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'AI highlight analysis not found or expired.' });
  res.json({
    id: task.id, transcriptionId: task.transcriptionId, status: task.status,
    progress: task.progress || 0, message: task.message || '', error: task.error || null,
    suggestions: task.suggestions || []
  });
});



app.post('/api/social/copy', privateApi, async (req, res) => {
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'AI social copy is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
  try {
    const moment = String(req.body.moment || '').trim().slice(0, 800);
    if (!moment) throw new Error('Describe the clip or moment first.');
    const platform = String(req.body.platform || 'TikTok');
    const allowedPlatforms = ['TikTok','YouTube Shorts','Instagram Reels','Facebook Reels','LinkedIn','X'];
    if (!allowedPlatforms.includes(platform)) throw new Error('Choose a supported social platform.');
    const contentType = String(req.body.contentType || 'general').slice(0, 32);
    const sourceTitle = String(req.body.sourceTitle || '').slice(0, 100);
    const tone = String(req.body.tone || 'engaging, natural and not clickbait').slice(0, 120);
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.55,
        max_completion_tokens: 1800,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are a professional social video producer. Write accurate, platform-native social copy based only on the user-provided moment. Never invent events, statistics, quotes or claims. Make the hook specific, avoid generic clickbait, and respect platform tone. Return JSON only with: title (one short title), caption (platform-ready caption/description), hashtags (array of 3-8 relevant tags, without duplicate tags), hooks (array of 5 distinct short opening hooks).'
          },
          {
            role: 'user',
            content: JSON.stringify({ platform, contentType, sourceTitle, moment, tone })
          }
        ]
      }),
      signal: AbortSignal.timeout(90000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The social copy model returned an invalid response.'); }
    if (!response.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || 'AI social copy failed (' + response.status + ').');
    }
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    let generated;
    try { generated = typeof answer === 'string' ? JSON.parse(answer) : answer; }
    catch { throw new Error('AI social copy did not return valid JSON.'); }
    const hashtags = Array.isArray(generated && generated.hashtags)
      ? generated.hashtags.map(tag => String(tag).replace(/^#+/,'').replace(/[^A-Za-z0-9_]/g,'')).filter(Boolean).slice(0,8)
      : [];
    const hooks = Array.isArray(generated && generated.hooks)
      ? generated.hooks.map(hook => String(hook).trim().slice(0,180)).filter(Boolean).slice(0,5)
      : [];
    const title = String(generated && generated.title || '').trim().slice(0,140);
    const caption = String(generated && generated.caption || '').trim().slice(0,1800);
    if (!title || !caption) throw new Error('The AI social copy response was missing a title or caption.');
    res.json({ title, caption, hashtags: hashtags.map(tag => '#' + tag), hooks, platform });
  } catch (error) {
    apiError(res, error, 400);
  }
});

function splitSpeechText(value, limit = 180) {
  const words = String(value || '').trim().split(/\s+/).filter(Boolean);
  const chunks = [];
  let current = '';
  for (const word of words) {
    if (word.length > limit) throw new Error('A word in the voiceover text is too long to synthesize.');
    const candidate = current ? current + ' ' + word : word;
    if (candidate.length > limit && current) {
      chunks.push(current);
      current = word;
    } else current = candidate;
  }
  if (current) chunks.push(current);
  return chunks;
}

app.post('/api/voiceovers', privateApi, async (req, res) => {
  const apiKey = groqApiKey();
  if (!apiKey) return res.status(503).json({ error: 'Voiceover AI is not configured. The owner must add VICECLIPS_GROQ_API_KEY to the hosting environment.' });
  try {
    const originalText = String(req.body.text || '').trim().slice(0, 800);
    if (!originalText) throw new Error('Enter narration text first.');
    const language = String(req.body.language || 'en').toLowerCase();
    if (!['en', 'ar'].includes(language)) throw new Error('Choose English or Arabic (Saudi) voice output.');
    const englishVoices = ['autumn','diana','hannah','austin','daniel','troy'];
    const arabicVoices = ['abdullah','fahad','sultan','lulwa','noura','aisha'];
    const allowedVoices = language === 'ar' ? arabicVoices : englishVoices;
    const voice = String(req.body.voice || (language === 'ar' ? 'noura' : 'hannah')).toLowerCase();
    if (!allowedVoices.includes(voice)) throw new Error('Choose a voice supported for the selected language.');
    let outputText = originalText;
    const shouldTranslate = req.body.translate === true;
    if (shouldTranslate) {
      const translateResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/gpt-oss-20b',
          temperature: 0.1,
          max_completion_tokens: 1200,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'Translate the supplied narration faithfully into ' + (language === 'ar' ? 'Saudi Arabic' : 'natural English') + '. Preserve names, numbers, tone and meaning. Return JSON only as {"translated_text":"..."}.' },
            { role: 'user', content: originalText }
          ]
        }),
        signal: AbortSignal.timeout(90000)
      });
      const raw = await translateResponse.text();
      let data;
      try { data = JSON.parse(raw); } catch { throw new Error('The translation service returned an invalid response.'); }
      if (!translateResponse.ok) {
        const message = data && data.error && data.error.message;
        throw new Error(message || 'The translation request failed (' + translateResponse.status + ').');
      }
      const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      let translated;
      try { translated = typeof answer === 'string' ? JSON.parse(answer) : answer; }
      catch { throw new Error('The translation model did not return valid JSON.'); }
      outputText = String(translated && translated.translated_text || '').trim().slice(0, 1200);
      if (!outputText) throw new Error('The translation model returned empty text.');
    }
    const chunks = splitSpeechText(outputText, 180);
    if (chunks.length > 5) throw new Error('Voiceover text is too long. Use 800 characters or fewer.');
    const model = language === 'ar' ? 'canopylabs/orpheus-arabic-saudi' : 'canopylabs/orpheus-v1-english';
    const audioChunks = [];
    for (let index = 0; index < chunks.length; index++) {
      const speechResponse = await fetch('https://api.groq.com/openai/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: chunks[index], voice, response_format: 'wav' }),
        signal: AbortSignal.timeout(90000)
      });
      if (!speechResponse.ok) {
        const message = await speechResponse.text();
        throw new Error('Voice generation failed for segment ' + (index + 1) + ': ' + message.slice(0, 220));
      }
      const audio = Buffer.from(await speechResponse.arrayBuffer());
      if (audio.length < 100 || audio.length > 12 * 1024 * 1024) throw new Error('The generated voice segment had an invalid size.');
      audioChunks.push({ index, text: chunks[index], audioBase64: audio.toString('base64') });
    }
    res.json({ originalText, outputText, language, voice, model, format: 'wav', chunks: audioChunks });
  } catch (error) {
    apiError(res, error, 400);
  }
});


app.post('/api/voiceover-assets', privateApi, async (req, res) => {
  const expectedBytes = Number(req.get('Content-Length'));
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 128 || expectedBytes > 15 * 1024 * 1024) {
    return res.status(413).json({ error: 'A voiceover WAV file must be between 128 bytes and 15 MB.' });
  }
  const contentType = String(req.get('Content-Type') || '').toLowerCase().split(';')[0].trim();
  if (!['audio/wav','audio/x-wav','application/octet-stream'].includes(contentType)) {
    return res.status(415).json({ error: 'Upload a WAV voiceover file.' });
  }
  const id = crypto.randomUUID();
  const dir = path.join(ROOT, 'voiceover-' + id);
  const target = path.join(dir, 'voiceover.wav');
  await fsp.mkdir(dir, { recursive: true });
  let received = 0;
  const chunks = [];
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > expectedBytes || received > 15 * 1024 * 1024) return callback(new Error('Voiceover upload exceeded its size limit.'));
      chunks.push(chunk);
      callback();
    }
  });
  try {
    await pipeline(req, limiter);
    if (received !== expectedBytes) throw new Error('Voiceover upload size did not match Content-Length.');
    const buffer = Buffer.concat(chunks);
    if (buffer.toString('ascii',0,4) !== 'RIFF' || buffer.toString('ascii',8,12) !== 'WAVE') {
      throw new Error('The uploaded file is not a valid WAV audio file.');
    }
    await fsp.writeFile(target, buffer, { flag: 'wx' });
    const displayName = cleanUploadFilename(req.get('X-ViceClips-Filename') || 'voiceover.wav');
    const asset = { id, dir, filePath: target, filename: displayName, bytes: received, createdAt: Date.now() };
    voiceoverAssets.set(id, asset);
    res.status(201).json({ id, filename: displayName, bytes: received, expiresInSeconds: Math.floor(TTL_MS / 1000) });
  } catch (error) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    apiError(res, error, 400);
  }
});

app.post('/api/clip', privateApi, async (req, res) => {
  try {
    const sourceId = String(req.body.sourceId || '');
    const source = jobs.get(sourceId);
    if (!source || source.status !== 'completed' || !source.filePath || source.audioOnly) {
      throw new Error('Choose a completed video source first.');
    }
    const start = Number(req.body.start);
    const end = Number(req.body.end);
    const duration = end - start;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || duration < 1 || duration > 180) {
      throw new Error('Choose a clip between 1 and 180 seconds with a valid start and end.');
    }
    const aspectRatio = String(req.body.aspectRatio || '9:16');
    if (!['9:16', '1:1', '16:9'].includes(aspectRatio)) throw new Error('Choose 9:16, 1:1 or 16:9 output.');
    const layout = String(req.body.layout || 'fill');
    if (!['fill', 'fit'].includes(layout)) throw new Error('Choose a supported framing layout.');
    const overlayText = String(req.body.overlayText || '').trim().slice(0, 100);
    const overlayColor = String(req.body.overlayColor || '#ffffff');
    if (!/^#[0-9a-f]{6}$/i.test(overlayColor)) throw new Error('Choose a valid overlay colour.');
    const audioEnhance = req.body.audioEnhance === true;
    const focalX = Number(req.body.focalX === undefined ? 50 : req.body.focalX);
    if (!Number.isFinite(focalX) || focalX < 0 || focalX > 100) throw new Error('Focus position must be between 0 and 100.');
    const smartReframe = req.body.smartReframe === true;
    if (smartReframe && !groqApiKey()) throw new Error('AI Reframe needs VICECLIPS_GROQ_API_KEY configured by the owner.');
    const brollSourceId = String(req.body.brollSourceId || '');
    let brollSourceStart = 0;
    let brollAt = 0;
    let brollDuration = 0;
    if (brollSourceId) {
      const brollSource = jobs.get(brollSourceId);
      if (!brollSource || brollSource.status !== 'completed' || !brollSource.filePath || brollSource.audioOnly) {
        throw new Error('Choose a completed video source for B-roll.');
      }
      if (brollSourceId === sourceId) throw new Error('Choose a different video for B-roll.');
      brollSourceStart = Number(req.body.brollSourceStart || 0);
      brollAt = Number(req.body.brollAt || 0);
      brollDuration = Number(req.body.brollDuration || 6);
      if (!Number.isFinite(brollSourceStart) || brollSourceStart < 0) throw new Error('B-roll source start must be 0 seconds or greater.');
      if (!Number.isFinite(brollAt) || brollAt < 0 || brollAt >= duration) throw new Error('B-roll must start inside the clip.');
      if (!Number.isFinite(brollDuration) || brollDuration < 1 || brollDuration > 30 || brollAt + brollDuration > duration) {
        throw new Error('B-roll must last 1 to 30 seconds and finish before the clip ends.');
      }
    }
    const voiceoverAssetId = String(req.body.voiceoverAssetId || '');
    let voiceoverAt = 0;
    let voiceoverVolume = 1;
    if (voiceoverAssetId) {
      const voiceoverAsset = voiceoverAssets.get(voiceoverAssetId);
      if (!voiceoverAsset || !voiceoverAsset.filePath || Date.now() - voiceoverAsset.createdAt > TTL_MS) {
        throw new Error('Choose a recently generated voiceover WAV segment.');
      }
      voiceoverAt = Number(req.body.voiceoverAt || 0);
      voiceoverVolume = Number(req.body.voiceoverVolume === undefined ? 1 : req.body.voiceoverVolume);
      if (!Number.isFinite(voiceoverAt) || voiceoverAt < 0 || voiceoverAt >= duration) throw new Error('Voiceover start must be inside the clip.');
      if (!Number.isFinite(voiceoverVolume) || voiceoverVolume < 0 || voiceoverVolume > 2) throw new Error('Voiceover volume must be between 0 and 2.');
    }
    const transcriptionId = String(req.body.transcriptionId || '');
    const captionStyle = String(req.body.captionStyle || 'karaoke').toLowerCase();
    if (!['karaoke', 'bold', 'clean'].includes(captionStyle)) throw new Error('Choose a supported caption style.');
    if (transcriptionId) {
      const transcript = transcriptionJobs.get(transcriptionId);
      if (!transcript || transcript.status !== 'completed' || transcript.sourceId !== sourceId || !transcript.words.length) {
        throw new Error('Choose a completed transcript for this exact source video.');
      }
    }
    const id = crypto.randomUUID();
    const dir = path.join(ROOT, 'clip-' + id);
    await fsp.mkdir(dir, { recursive: true });
    const clip = {
      id, dir, sourceId, start, end, duration, aspectRatio, layout,
      overlayText, overlayColor, audioEnhance, focalX, smartReframe, brollSourceId, brollSourceStart, brollAt, brollDuration, voiceoverAssetId, voiceoverAt, voiceoverVolume, transcriptionId, captionStyle,
      status: 'queued', progress: 0,
      message: onlineWindowsWorkers().length
        ? 'Queued for local Windows rendering'
        : 'Waiting for the Windows host to reconnect',
      createdAt: Date.now(),
      filename: 'ViceClips-' + id + '.mp4'
    };
    clips.set(id, clip);
    res.status(202).json({ id, status: clip.status, message: clip.message });
  } catch (error) {
    apiError(res, error, 400);
  }
});
app.get('/api/clip/:id',privateApi,(req,res) => {
  const c = clips.get(req.params.id);
  if (!c) return res.status(404).json({error:'Clip job not found or expired.'});
  res.json({id:c.id,status:c.status,progress:c.progress,message:c.message,error:c.error || null,filename:c.filename,aspectRatio:c.aspectRatio || '9:16',captionsEnabled:!!c.transcriptionId});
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
app.locals.voiceoverAssets = voiceoverAssets;
app.locals.highlightJobs = highlightJobs;
app.locals.transcriptionJobs = transcriptionJobs;
app.locals.aiHighlightJobs = aiHighlightJobs;
app.locals.downloadTickets = downloadTickets;
app.locals.windowsWorkers = windowsWorkers;
app.locals.workerPairCodes = workerPairCodes;
app.locals.maxUploadBytes = MAX_BYTES;
app.locals.uploadSessions = uploadSessions;
app.locals.uploadChunkBytes = UPLOAD_CHUNK_BYTES;
module.exports = app;
