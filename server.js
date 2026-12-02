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
const { Readable, Transform } = require('stream');
const { createClient: createYTSaveClient, selectFormat, jobIdOf, statusOf, downloadUrlOf } = require('./ytsave.cjs');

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
const QUALITY = {
  best: 'bestvideo*+bestaudio/best',
  '1080': 'bestvideo[height<=1080]+bestaudio/best[height<=1080]',
  '720': 'bestvideo[height<=720]+bestaudio/best[height<=720]',
  '480': 'bestvideo[height<=480]+bestaudio/best[height<=480]',
  '360': 'bestvideo[height<=360]+bestaudio/best[height<=360]'
};
const VIDEO_EXT = ['mp4','webm','mkv'];
const AUDIO_EXT = ['mp3','m4a','opus','flac','wav'];
app.use(express.json({ limit: '32kb' }));

function tokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function privateApi(req, res, next) {
  const expected = process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '';
  if (expected.length < 32) return res.status(503).json({ error: 'Private backend is not configured. Set VICECLIPS_PRIVATE_ACCESS_TOKEN in the hosting environment.' });
  const supplied = req.get('X-ViceClips-Private-Token') || '';
  if (!tokenEqual(expected, supplied)) return res.status(401).json({ error: 'Connect your private ViceClips server token in Settings.' });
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
function apiError(res, error, code) {
  res.status(code || 400).json({ error: error && error.message ? error.message : 'The request could not be completed.' });
}
function publicJob(j) {
  return { id: j.id, status: j.status, progress: j.progress || 0, title: j.title || '',
    message: j.message || '', error: j.error || null, filename: j.filename || null, audioOnly: !!j.audioOnly };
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

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function safeFilename(value) {
  const clean = String(value || 'viceclips-download').normalize('NFKC')
    .replace(/[\\/:*?"<>|\\u0000-\\u001f]/g, '_').replace(/\\s+/g, ' ').trim().slice(0, 100);
  return clean || 'viceclips-download';
}
async function validateSignedDownloadUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('YTSave returned an invalid download link.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) throw new Error('YTSave returned a download link that failed security validation.');
  let addresses;
  try { addresses = await dns.lookup(url.hostname, { all: true }); } catch { throw new Error('The YTSave download host could not be resolved.'); }
  if (!addresses.length || addresses.some(item =>
    (net.isIPv4(item.address) && privateIPv4(item.address)) ||
    (net.isIPv6(item.address) && privateIPv6(item.address)))) {
    throw new Error('The YTSave download link resolved to a non-public address and was blocked.');
  }
  return url;
}
async function downloadYTSaveResult(job, rawUrl) {
  let current = await validateSignedDownloadUrl(rawUrl);
  let response;
  for (let redirects = 0; redirects <= 4; redirects++) {
    response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(120000) });
    if (![301,302,303,307,308].includes(response.status)) break;
    const location = response.headers.get('location');
    if (!location || redirects === 4) throw new Error('YTSave returned too many or invalid download redirects.');
    current = await validateSignedDownloadUrl(new URL(location, current).toString());
  }
  if (!response || !response.ok || !response.body) throw new Error('YTSave could not deliver the prepared media (HTTP ' + (response ? response.status : 'network error') + ').');
  const declaredSize = Number(response.headers.get('content-length') || 0);
  if (declaredSize > MAX_BYTES) {
    response.body.cancel().catch(() => {});
    throw new Error('The prepared media exceeds the 1 GB ViceClips file limit.');
  }
  const ext = String(job.outputExt || job.format || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '');
  const allowed = job.audioOnly ? AUDIO_EXT : VIDEO_EXT;
  const safeExt = allowed.includes(ext) ? ext : (job.audioOnly ? 'm4a' : 'mp4');
  const filename = safeFilename(job.title) + '.' + safeExt;
  const output = path.join(job.dir, filename);
  let received = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > MAX_BYTES) return callback(new Error('The prepared media exceeds the 1 GB ViceClips file limit.'));
      if (declaredSize > 0) job.progress = Math.min(98, Math.round(received / declaredSize * 95) + 3);
      callback(null, chunk);
    }
  });
  try {
    await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(output, { flags: 'wx' }));
  } catch (error) {
    await fsp.rm(output, { force: true }).catch(() => {});
    throw error;
  }
  const stat = await fsp.stat(output).catch(() => null);
  if (!stat || !stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES) {
    await fsp.rm(output, { force: true }).catch(() => {});
    throw new Error('YTSave returned an empty or oversized media file.');
  }
  job.filePath = output;
  job.filename = filename;
}
async function startYTSaveJob(job) {
  try {
    const client = createYTSaveClient({ apiKey: process.env.YTSAVE_API_KEY });
    job.status = 'downloading'; job.progress = 2; job.message = 'Resolving source with YTSave';
    const resolvedPayload = await client.resolve(job.url);
    const resolved = resolvedPayload.result && typeof resolvedPayload.result === 'object' ? resolvedPayload.result : resolvedPayload;
    job.title = String(resolved.title || job.title || 'ViceClips download').slice(0, 180);
    const selected = selectFormat(resolved.formats, { audioOnly: job.audioOnly, format: job.format, quality: job.quality });
    if (!selected || selected.id === undefined || selected.id === null) throw new Error('YTSave returned a format without an identifier.');
    job.outputExt = String(selected.container || selected.ext || job.format).toLowerCase();
    job.message = 'Submitting secure download job to YTSave'; job.progress = 5;
    const created = await client.createJob(job.url, selected.id);
    const providerJobId = jobIdOf(created);
    job.provider = 'ytsave'; job.message = 'YTSave accepted the job'; job.progress = 8;
    let delayMs = 1200;
    const deadline = Date.now() + 25 * 60 * 1000;
    while (Date.now() < deadline) {
      await sleep(delayMs);
      let statusPayload;
      try {
        statusPayload = await client.getJob(providerJobId);
      } catch (error) {
        if (error && (error.status === 429 || error.status === 503)) {
          const retry = Math.max(1000, Math.min(30000, (error.retryAfterSeconds || Math.ceil(delayMs / 1000)) * 1000));
          job.message = 'YTSave is busy — retrying status check';
          await sleep(retry);
          continue;
        }
        throw error;
      }
      const state = statusOf(statusPayload);
      const data = statusPayload.job && typeof statusPayload.job === 'object' ? statusPayload.job : statusPayload;
      const reportedProgress = Number(data.progress);
      if (Number.isFinite(reportedProgress)) job.progress = Math.max(job.progress, Math.min(94, reportedProgress));
      if (state === 'failed') {
        const detail = data.error && (data.error.message || data.error.code);
        throw new Error(detail || data.error_message || 'YTSave could not prepare this media.');
      }
      if (state === 'expired') throw new Error('The YTSave preparation expired. Add the link again to create a fresh job.');
      if (state === 'ready') {
        const signedUrl = downloadUrlOf(statusPayload);
        if (!signedUrl) throw new Error('YTSave marked the job ready but did not include a signed download URL.');
        job.message = 'Downloading prepared file from YTSave'; job.progress = Math.max(job.progress, 95);
        await downloadYTSaveResult(job, signedUrl);
        job.progress = 100; job.status = 'completed'; job.message = 'Ready to download'; job.finishedAt = Date.now();
        return;
      }
      if (!['queued','extracting','processing',''].includes(state)) throw new Error('YTSave returned an unsupported job state: ' + state);
      job.message = state ? 'YTSave: ' + state : 'Waiting for YTSave';
      job.progress = Math.max(job.progress, state === 'processing' ? 35 : state === 'extracting' ? 18 : 10);
      delayMs = Math.min(8000, Math.round(delayMs * 1.35));
    }
    throw new Error('YTSave took too long to prepare this download. Please try again later.');
  } catch (error) {
    job.status = 'failed';
    job.error = error && error.message ? error.message : 'YTSave download failed.';
    job.finishedAt = Date.now();
  } finally {
    runNext();
  }
}
function startJob(job) {
  if (!process.env.YTSAVE_API_KEY) {
    job.status = 'failed';
    job.error = 'YTSave is not connected yet. Add YTSAVE_API_KEY in Render → Environment, then redeploy.';
    job.finishedAt = Date.now();
    return runNext();
  }
  startYTSaveJob(job);
}
app.get('/api/health',(_req,res) => res.json({ok:true,service:'ViceClips',version:'1.0.0',ffmpeg:fs.existsSync(process.env.FFMPEG_PATH || '/usr/bin/ffmpeg'),privateApiConfigured:(process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '').length >= 32,ytsaveConfigured:!!process.env.YTSAVE_API_KEY}));
app.get('/api/config',(_req,res) => res.json({service:'ViceClips',version:'1.0.0',privateApiConfigured:(process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '').length >= 32}));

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
    const id = crypto.randomUUID();
    const dir = path.join(ROOT,id);
    await fsp.mkdir(dir,{recursive:true});
    const job = {id,dir,url,mode:audioOnly?'audio':'video',audioOnly,quality,format,status:'queued',progress:0,title:'Preparing source',message:'Waiting in queue',createdAt:Date.now()};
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
module.exports = app;
