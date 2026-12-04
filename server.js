'use strict';

const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs');
const fsp = require('fs/promises');
const { spawn } = require('child_process');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const dns = require('dns').promises;
const net = require('net');
const crypto = require('crypto');
const { QUALITY, buildYtDlpArgs, cleanError, createProgressParser, readFinalPath } = require('./grab-downloader');
const { PIPED_INSTANCE_LIST_URL, PIPED_FALLBACK_BASES, parsePipedInstances, choosePipedMuxedStream, choosePipedSplitStreams, streamExtension, safeVideoFilename } = require('./piped-downloader');
const { INVIDIOUS_INSTANCE_LIST_URL, INVIDIOUS_FALLBACK_BASES, parseInvidiousInstances, chooseInvidiousMuxedStream, chooseInvidiousSplitStreams } = require('./invidious-downloader');

const app = express();
const PORT = Number(process.env.PORT) || 10000;
const ROOT = path.join(os.tmpdir(), 'viceclips-jobs');
const jobs = new Map();
const clips = new Map();
const downloadTickets = new Map();
const queue = [];
const MAX_ACTIVE = 1;
const MAX_BYTES = 1024 * 1024 * 1024;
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

function makeSessionValue(secret, remember) {
  const expiresAt = Date.now() + (remember ? SESSION_REMEMBER_MS : SESSION_TEMP_MS);
  const payload = Buffer.from(JSON.stringify({ exp: expiresAt, remembered: !!remember })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return { value: payload + '.' + signature, expiresAt };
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
    return { expiresAt: payload.exp, remembered: payload.remembered === true };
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
  if (!tokenEqual(expected, supplied) && !session) return res.status(401).json({ error: 'Enter the ViceClips workspace invite code to continue.' });
  next();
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
function publicJob(j) {
  return { id: j.id, status: j.status, progress: j.progress || 0, title: j.title || '',
    message: j.message || '', stage: j.stage || null, speedBytesPerSecond: j.speedBytesPerSecond ?? null,
    etaSeconds: j.etaSeconds ?? null, error: j.error || null, filename: j.filename || null, audioOnly: !!j.audioOnly };
}
function prune() {
  const now = Date.now();
  for (const [ticket, grant] of downloadTickets) if (grant.expiresAt <= now) downloadTickets.delete(ticket);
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
  const active = [...jobs.values()].some(j => j.status === 'downloading');
  if (active || !queue.length) return;
  const j = jobs.get(queue.shift());
  if (!j) return runNext();
  startJob(j);
}

let pipedInstancesCache = { expiresAt: 0, bases: [] };

function isYouTubeUrl(raw) {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
    return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
  } catch {
    return false;
  }
}

function getYouTubeVideoId(raw) {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') return u.pathname.split('/').filter(Boolean)[0] || null;
    if (host !== 'youtube.com' && !host.endsWith('.youtube.com')) return null;
    const queryId = u.searchParams.get('v');
    if (queryId) return queryId;
    const parts = u.pathname.split('/').filter(Boolean);
    if (['embed', 'shorts', 'live', 'v'].includes(parts[0]) && parts[1]) return parts[1];
    return null;
  } catch {
    return null;
  }
}

async function getPipedInstances() {
  if (pipedInstancesCache.expiresAt > Date.now() && pipedInstancesCache.bases.length) {
    return pipedInstancesCache.bases.slice();
  }
  let dynamic = [];
  try {
    const response = await fetch(PIPED_INSTANCE_LIST_URL, {
      headers: { 'User-Agent': 'ViceClips/1.2 (+Piped public-instance directory)' },
      signal: AbortSignal.timeout(7000),
      redirect: 'follow'
    });
    if (response.ok) dynamic = parsePipedInstances(await response.text());
  } catch (error) {
    console.warn('[piped-fallback] official instance-list refresh failed: ' + String(error.message || error).slice(0, 180));
  }
  const bases = [...new Set([...dynamic, ...PIPED_FALLBACK_BASES])].slice(0, 8);
  pipedInstancesCache = { expiresAt: Date.now() + 60 * 60 * 1000, bases };
  return bases;
}

function pipedAllowedMediaHosts(apiBase, proxyUrl) {
  const apiHost = new URL(apiBase).hostname.toLowerCase();
  const hosts = [apiHost];
  const stripped = apiHost
    .replace(/^pipedapi(?:-[a-z0-9-]+)?\./, '')
    .replace(/^piped-api\./, '')
    .replace(/^api\./, '');
  if (stripped && stripped !== apiHost) hosts.push(stripped);
  if (proxyUrl) {
    try {
      const proxy = new URL(proxyUrl);
      if (proxy.protocol === 'https:' && !proxy.username && !proxy.password && !proxy.port) {
        hosts.push(proxy.hostname.toLowerCase());
      }
    } catch {
      // A malformed proxy hint is ignored; the stream URL still needs a trusted host.
    }
  }
  return [...new Set(hosts)];
}

async function assertPublicPipedMediaUrl(raw, allowedHosts) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('The Piped instance returned an invalid media URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || net.isIP(url.hostname)) {
    throw new Error('The Piped media URL is not a public HTTPS address.');
  }
  const host = url.hostname.toLowerCase();
  const allowed = (allowedHosts || []).some(known => host === known || host.endsWith('.' + known)) ||
    host === 'googlevideo.com' || host.endsWith('.googlevideo.com');
  if (!allowed) throw new Error('The Piped instance returned a media host outside its published proxy/CDN domains.');
  let addresses;
  try { addresses = await dns.lookup(host, { all: true }); } catch { throw new Error('The Piped media host could not be resolved.'); }
  if (!addresses.length || addresses.some(item =>
    (net.isIPv4(item.address) && privateIPv4(item.address)) ||
    (net.isIPv6(item.address) && privateIPv6(item.address))
  )) {
    throw new Error('The Piped media host resolved to a non-public address and was blocked.');
  }
  return url.toString();
}

async function fetchPipedMediaResponse(raw, allowedHosts) {
  let current = raw;
  const signal = AbortSignal.timeout(15 * 60 * 1000);
  for (let redirectCount = 0; redirectCount <= 4; redirectCount++) {
    current = await assertPublicPipedMediaUrl(current, allowedHosts);
    const response = await fetch(current, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; ViceClips/1.2)',
        'Accept': '*/*'
      },
      signal,
      redirect: 'manual'
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error('The Piped media proxy returned an incomplete redirect.');
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) throw new Error('The Piped media proxy returned HTTP ' + response.status + '.');
    if (!response.body) throw new Error('The Piped media proxy returned an empty response.');
    return response;
  }
  throw new Error('The Piped media proxy returned too many redirects.');
}

async function downloadPipedStream(rawUrl, allowedHosts, filePath, job, stage, baseProgress, progressSpan) {
  const response = await fetchPipedMediaResponse(rawUrl, allowedHosts);
  const declaredLength = Number(response.headers.get('content-length')) || 0;
  if (declaredLength > MAX_BYTES) {
    await response.body.cancel().catch(() => {});
    throw new Error('The Piped stream exceeds ViceClips’ 1 GB per-file limit.');
  }
  let received = 0;
  const monitor = new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;
      if (received > MAX_BYTES) return callback(new Error('The Piped stream exceeds ViceClips’ 1 GB per-file limit.'));
      if (declaredLength > 0) {
        job.progress = Math.min(94, Math.round(baseProgress + (received / declaredLength) * progressSpan));
      } else {
        job.progress = Math.min(90, baseProgress + Math.round(received / (1024 * 1024 * 12)));
      }
      job.stage = stage;
      job.message = 'Downloading through Piped media proxy (' + (received / 1048576).toFixed(1) + ' MB)';
      callback(null, chunk);
    }
  });
  const signal = AbortSignal.timeout(15 * 60 * 1000);
  await pipeline(Readable.fromWeb(response.body), monitor, fs.createWriteStream(filePath), { signal });
  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat || !stat.isFile() || stat.size < 1) throw new Error('The Piped media proxy returned an empty file.');
  if (stat.size > MAX_BYTES) throw new Error('The resulting file exceeds ViceClips’ 1 GB per-file limit.');
  return stat;
}

async function muxPipedStreams(videoPath, audioPath, outputPath, format) {
  const args = [
    '-hide_banner', '-y',
    '-i', videoPath,
    '-i', audioPath,
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-c', 'copy'
  ];
  if (format === 'mp4') args.push('-movflags', '+faststart');
  args.push(outputPath);
  await new Promise((resolve, reject) => {
    const child = spawn(process.env.FFMPEG_PATH || '/usr/bin/ffmpeg', args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
    let tail = '';
    child.stderr.on('data', chunk => { tail = (tail + chunk.toString('utf8')).slice(-1800); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error('FFmpeg could not join the Piped video and audio streams: ' + tail.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 260))));
  });
}


let invidiousInstancesCache = { expiresAt: 0, bases: [] };

async function getInvidiousInstances() {
  if (invidiousInstancesCache.expiresAt > Date.now() && invidiousInstancesCache.bases.length) {
    return invidiousInstancesCache.bases.slice();
  }
  let dynamic = [];
  try {
    const response = await fetch(INVIDIOUS_INSTANCE_LIST_URL, {
      headers: { 'User-Agent': 'ViceClips/1.2 (+Invidious public-instance directory)' },
      signal: AbortSignal.timeout(7000),
      redirect: 'follow'
    });
    if (response.ok) dynamic = parseInvidiousInstances(await response.text());
  } catch (error) {
    console.warn('[invidious-fallback] official instance-list refresh failed: ' + String(error.message || error).slice(0, 180));
  }
  const bases = [...new Set([...dynamic, ...INVIDIOUS_FALLBACK_BASES])].slice(0, 6);
  invidiousInstancesCache = { expiresAt: Date.now() + 60 * 60 * 1000, bases };
  return bases;
}

async function validateInvidiousMediaUrl(raw, instanceHost) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('Invidious returned an invalid media URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.hostname.toLowerCase() !== instanceHost.toLowerCase()) {
    throw new Error('Invidious media URL did not use the selected instance proxy host.');
  }
  let addresses;
  try { addresses = await dns.lookup(instanceHost, { all: true }); } catch { throw new Error('The Invidious media host could not be resolved.'); }
  if (!addresses.length || addresses.some(item =>
    (net.isIPv4(item.address) && privateIPv4(item.address)) ||
    (net.isIPv6(item.address) && privateIPv6(item.address))
  )) {
    throw new Error('The Invidious media host resolved to a non-public address and was blocked.');
  }
  return url.toString();
}

async function downloadInvidiousStream(rawUrl, instanceHost, filePath, job, stage, baseProgress, progressSpan) {
  let current = rawUrl;
  let response = null;
  for (let redirectCount = 0; redirectCount <= 3; redirectCount++) {
    current = await validateInvidiousMediaUrl(current, instanceHost);
    response = await fetch(current, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ViceClips/1.2)', 'Accept': '*/*' },
      signal: AbortSignal.timeout(15 * 60 * 1000),
      redirect: 'manual'
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error('Invidious returned an incomplete media redirect.');
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) throw new Error('Invidious media proxy returned HTTP ' + response.status + '.');
    if (!response.body) throw new Error('Invidious media proxy returned an empty response.');
    break;
  }
  if (!response || !response.ok || !response.body) throw new Error('Invidious returned too many media redirects.');
  const declaredLength = Number(response.headers.get('content-length')) || 0;
  if (declaredLength > MAX_BYTES) {
    await response.body.cancel().catch(() => {});
    throw new Error('The Invidious stream exceeds ViceClips’ 1 GB per-file limit.');
  }
  let received = 0;
  const monitor = new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;
      if (received > MAX_BYTES) return callback(new Error('The Invidious stream exceeds ViceClips’ 1 GB per-file limit.'));
      if (declaredLength > 0) {
        job.progress = Math.min(94, Math.round(baseProgress + (received / declaredLength) * progressSpan));
      } else {
        job.progress = Math.min(90, baseProgress + Math.round(received / (1024 * 1024 * 12)));
      }
      job.stage = stage;
      job.message = 'Downloading relayed stream (' + (received / 1048576).toFixed(1) + ' MB)';
      callback(null, chunk);
    }
  });
  await pipeline(Readable.fromWeb(response.body), monitor, fs.createWriteStream(filePath), { signal: AbortSignal.timeout(15 * 60 * 1000) });
  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat || !stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES) {
    throw new Error('Invidious did not produce a valid stream within ViceClips’ 1 GB limit.');
  }
  return stat;
}

async function resolveInvidiousYoutube(job, videoId) {
  const instances = await getInvidiousInstances();
  let lastError = 'No listed Invidious instance returned a usable stream.';
  for (const base of instances) {
    const instanceHost = new URL(base).hostname;
    try {
      const endpoint = base + '/api/v1/videos/' + encodeURIComponent(videoId) + '?local=1&region=CA';
      const response = await fetch(endpoint, {
        headers: { 'User-Agent': 'ViceClips/1.2', 'Accept': 'application/json' },
        signal: AbortSignal.timeout(15000),
        redirect: 'error'
      });
      if (!response.ok) throw new Error('Invidious API returned HTTP ' + response.status + '.');
      const data = await response.json();
      if (!data || data.error || (!Array.isArray(data.formatStreams) && !Array.isArray(data.adaptiveFormats))) {
        throw new Error(String(data && data.error || 'Invidious returned no video formats.'));
      }
      const outputPath = path.join(job.dir, safeVideoFilename(data.title, videoId, job.format));
      const muxed = chooseInvidiousMuxedStream(data, job);
      if (muxed) {
        const ext = String(muxed.container || 'mp4').toLowerCase();
        const inputPath = ext === job.format
          ? outputPath
          : path.join(job.dir, 'invidious-muxed-' + videoId + '.' + ext);
        job.stage = 'Invidious backup';
        job.message = 'Resolved a local-proxy muxed stream from ' + instanceHost;
        await downloadInvidiousStream(muxed.url, instanceHost, inputPath, job, 'Downloading Invidious relay', 8, 84);
        if (inputPath !== outputPath) {
          job.stage = 'Finalizing Invidious backup';
          await new Promise((resolve, reject) => {
            const args = ['-hide_banner', '-y', '-i', inputPath, '-c', 'copy'];
            if (job.format === 'mp4') args.push('-movflags', '+faststart');
            args.push(outputPath);
            const child = spawn(process.env.FFMPEG_PATH || '/usr/bin/ffmpeg', args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
            let tail = '';
            child.stderr.on('data', chunk => { tail = (tail + chunk.toString('utf8')).slice(-1200); });
            child.on('error', reject);
            child.on('close', code => code === 0 ? resolve() : reject(new Error('FFmpeg could not remux the Invidious stream: ' + tail.trim().slice(-220))));
          });
          await fsp.rm(inputPath, { force: true }).catch(() => {});
        }
      } else {
        const split = chooseInvidiousSplitStreams(data, job);
        if (!split) throw new Error('Invidious returned no compatible muxed or adaptive streams for the chosen format.');
        const videoExt = streamExtension({mimeType:split.video.type,format:split.video.container}, job.format);
        const audioExt = streamExtension({mimeType:split.audio.type,format:split.audio.container}, job.format);
        const videoPath = path.join(job.dir, 'invidious-video-' + videoId + '.' + videoExt);
        const audioPath = path.join(job.dir, 'invidious-audio-' + videoId + '.' + audioExt);
        try {
          await downloadInvidiousStream(split.video.url, instanceHost, videoPath, job, 'Downloading Invidious video relay', 5, 48);
          await downloadInvidiousStream(split.audio.url, instanceHost, audioPath, job, 'Downloading Invidious audio relay', 54, 35);
          await muxPipedStreams(videoPath, audioPath, outputPath, job.format);
        } finally {
          await Promise.all([
            fsp.rm(videoPath, {force:true}).catch(()=>{}),
            fsp.rm(audioPath, {force:true}).catch(()=>{})
          ]);
        }
      }
      const stat = await fsp.stat(outputPath).catch(() => null);
      if (!stat || !stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES) {
        throw new Error('Invidious fallback did not produce a valid video within ViceClips’ 1 GB limit.');
      }
      job.filePath = outputPath;
      job.filename = path.basename(outputPath);
      job.progress = 100;
      job.stage = 'Completed';
      job.message = 'Ready to download (Invidious relay)';
      job.speedBytesPerSecond = null;
      job.etaSeconds = null;
      job.status = 'completed';
      job.finishedAt = Date.now();
      console.info('[invidious-fallback] completed via ' + instanceHost + ' (' + Math.round(stat.size / 1048576) + ' MB)');
      return true;
    } catch (error) {
      lastError = String(error && error.message || error).slice(0, 260);
      console.warn('[invidious-fallback] instance ' + instanceHost + ' failed: ' + lastError);
    }
  }
  throw new Error('Invidious public-instance backup also failed: ' + lastError + '. No Google account cookies were used.');
}

async function resolvePipedYoutube(job, directError) {
  if (!job.allowPipedFallback || job.audioOnly || !isYouTubeUrl(job.url)) return false;
  const videoId = getYouTubeVideoId(job.url);
  if (!videoId || !/^[\w-]{11}$/.test(videoId)) throw new Error('YouTube blocked the direct request, and ViceClips could not read a valid public video ID for Piped fallback.');
  job.stage = 'Piped backup';
  job.message = 'YouTube blocked this server. Trying an optional public Piped instance…';
  job.progress = Math.max(job.progress || 0, 1);
  const instances = await getPipedInstances();
  let lastError = 'No public Piped instance returned a usable stream.';
  for (const apiBase of instances) {
    const apiHost = new URL(apiBase).hostname;
    try {
      const apiUrl = apiBase + '/streams/' + encodeURIComponent(videoId);
      const response = await fetch(apiUrl, {
        headers: { 'User-Agent': 'ViceClips/1.2', 'Accept': 'application/json' },
        signal: AbortSignal.timeout(12000),
        redirect: 'error'
      });
      if (!response.ok) throw new Error('Piped API returned HTTP ' + response.status + '.');
      const data = await response.json();
      if (!data || !Array.isArray(data.videoStreams) || !data.videoStreams.length) {
        throw new Error('Piped did not return playable video streams.');
      }
      const allowedHosts = pipedAllowedMediaHosts(apiBase, data.proxyUrl);
      const outputPath = path.join(job.dir, safeVideoFilename(data.title, videoId, job.format));
      const muxed = choosePipedMuxedStream(data, job);
      if (muxed) {
        const sourceExtension = streamExtension(muxed, job.format);
        const directPath = sourceExtension === job.format
          ? outputPath
          : path.join(job.dir, 'piped-source-' + videoId + '.' + sourceExtension);
        job.stage = 'Piped backup';
        job.message = 'Resolved a compatible stream from ' + apiHost;
        await downloadPipedStream(muxed.url, allowedHosts, directPath, job, 'Downloading Piped backup', 8, 84);
        if (directPath !== outputPath) {
          job.stage = 'Finalizing Piped backup';
          job.message = 'Converting stream to ' + job.format.toUpperCase();
          await new Promise((resolve, reject) => {
            const args = ['-hide_banner', '-y', '-i', directPath, '-c', 'copy'];
            if (job.format === 'mp4') args.push('-movflags', '+faststart');
            args.push(outputPath);
            const child = spawn(process.env.FFMPEG_PATH || '/usr/bin/ffmpeg', args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
            let tail = '';
            child.stderr.on('data', chunk => { tail = (tail + chunk.toString('utf8')).slice(-1200); });
            child.on('error', reject);
            child.on('close', code => code === 0 ? resolve() : reject(new Error('FFmpeg could not convert the Piped stream: ' + tail.trim().slice(-220))));
          });
          await fsp.rm(directPath, { force: true }).catch(() => {});
        }
      } else {
        const split = choosePipedSplitStreams(data, job);
        if (!split) throw new Error('Piped returned no compatible combined or separate streams for the chosen format.');
        const videoExt = streamExtension(split.video, job.format);
        const audioExt = streamExtension(split.audio, job.format);
        const videoPath = path.join(job.dir, 'piped-video-' + videoId + '.' + videoExt);
        const audioPath = path.join(job.dir, 'piped-audio-' + videoId + '.' + audioExt);
        try {
          job.stage = 'Downloading Piped video';
          await downloadPipedStream(split.video.url, allowedHosts, videoPath, job, 'Downloading Piped video', 5, 48);
          job.stage = 'Downloading Piped audio';
          await downloadPipedStream(split.audio.url, allowedHosts, audioPath, job, 'Downloading Piped audio', 54, 35);
          job.stage = 'Finalizing Piped backup';
          job.message = 'Joining the Piped video and audio streams';
          await muxPipedStreams(videoPath, audioPath, outputPath, job.format);
        } finally {
          await Promise.all([
            fsp.rm(videoPath, { force: true }).catch(() => {}),
            fsp.rm(audioPath, { force: true }).catch(() => {})
          ]);
        }
      }
      const stat = await fsp.stat(outputPath).catch(() => null);
      if (!stat || !stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES) {
        throw new Error('Piped fallback did not produce a valid file within ViceClips’ 1 GB limit.');
      }
      job.filePath = outputPath;
      job.filename = path.basename(outputPath);
      job.progress = 100;
      job.stage = 'Completed';
      job.message = 'Ready to download (Piped backup)';
      job.speedBytesPerSecond = null;
      job.etaSeconds = null;
      job.status = 'completed';
      job.finishedAt = Date.now();
      console.info('[piped-fallback] completed via ' + apiHost + ' (' + Math.round(stat.size / 1048576) + ' MB)');
      return true;
    } catch (error) {
      lastError = String(error && error.message || error).slice(0, 260);
      console.warn('[piped-fallback] instance ' + apiHost + ' failed: ' + lastError);
      await fsp.rm(path.join(job.dir, safeVideoFilename('piped-video', videoId, job.format)), { force: true }).catch(() => {});
    }
  }
  try {
    job.stage = 'Invidious backup';
    job.message = 'Piped instances were unavailable. Trying an Invidious local-proxy instance…';
    return await resolveInvidiousYoutube(job, videoId);
  } catch (invidiousError) {
    throw new Error('YouTube rejected the direct server request. Piped backup failed: ' + lastError + '. Invidious backup failed: ' + String(invidiousError.message || invidiousError).slice(0, 260) + '. The opt-in backup sends the video ID to public relay operators; no Google account cookies are used.');
  }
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
      const directError = job.error || cleanError(stderrTail) || ('yt-dlp exited with code ' + code);
      if (job.allowPipedFallback && !job.pipedFallbackAttempted && isYouTubeUrl(job.url) &&
          /YouTube rejected requests from this hosting server with its anti-bot sign-in check/i.test(directError)) {
        job.pipedFallbackAttempted = true;
        try {
          await resolvePipedYoutube(job, directError);
          return runNext();
        } catch (fallbackError) {
          job.status = 'failed';
          job.error = fallbackError.message || directError;
          job.finishedAt = Date.now();
          await fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
          return runNext();
        }
      }
      job.status = 'failed';
      job.error = directError;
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
  const session = readSession(req, expected);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    authenticated: !!session,
    remembered: !!(session && session.remembered),
    expiresAt: session ? session.expiresAt : null
  });
});

app.post('/api/session',(req,res) => {
  const expected = process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '';
  const inviteCode = process.env.VICECLIPS_GUEST_ACCESS_CODE || '';
  if (expected.length < 32) return res.status(503).json({ error: 'The private backend is not configured on Render.' });
  if (inviteCode && inviteCode.length < 12) {
    return res.status(503).json({ error: 'Workspace invite access needs a code of at least 12 characters. Ask the owner to update Render Environment.' });
  }

  const suppliedToken = typeof req.body.token === 'string' ? req.body.token.trim() : '';
  const suppliedCode = typeof req.body.accessCode === 'string' ? req.body.accessCode.trim() : '';
  const ownerAuthenticated = tokenEqual(expected, suppliedToken);
  const guestAuthenticated = inviteCode.length >= 12 && tokenEqual(inviteCode, suppliedCode);
  if (!ownerAuthenticated && !guestAuthenticated) {
    if (inviteCode.length < 12) {
      return res.status(503).json({ error: 'Invite access is not configured yet. Ask the owner to add VICECLIPS_GUEST_ACCESS_CODE in Render Environment.' });
    }
    return res.status(401).json({ error: 'That workspace invite code is not correct.' });
  }

  const remember = req.body.remember !== false;
  const session = makeSessionValue(expected, remember);
  res.setHeader('Set-Cookie', sessionCookieHeader(session.value, remember));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ authenticated: true, remembered: remember, expiresAt: session.expiresAt });
});

app.delete('/api/session',(_req,res) => {
  clearSessionCookie(res);
  res.setHeader('Cache-Control', 'no-store');
  res.status(204).end();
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
    if ([...jobs.values()].filter(j => j.status === 'downloading').length + queue.length >= MAX_ACTIVE + 5) return res.status(429).json({error:'The private download queue is full. Wait for a job to finish.'});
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
    const job = {id,dir,url,mode:audioOnly?'audio':'video',audioOnly,quality,format,audioQuality,options,allowPipedFallback:req.body.allowPipedFallback === true,status:'queued',progress:0,title:'Preparing source',message:'Waiting in queue',createdAt:Date.now()};
    jobs.set(id,job); queue.push(id); runNext();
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
module.exports = app;
