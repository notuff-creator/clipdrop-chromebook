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
function startYtDlpJob(job) {
  job.status = 'downloading';
  job.message = 'Starting yt-dlp';
  const out = path.join(job.dir, '%(title).120B [%(id)s].%(ext)s');
  const args = [
    '--no-playlist','--newline','--progress','--restrict-filenames','--max-filesize','1G',
    '--socket-timeout','20','--extractor-retries','3','--fragment-retries','5','--retries','5','--js-runtimes','deno:' + (process.env.DENO_PATH || '/opt/viceclips-tools/deno'),
    '--output',out
  ];
  if (job.audioOnly) {
    args.push('-x','--audio-format',job.format,'--audio-quality','0');
  } else {
    args.push('-f',QUALITY[job.quality] || QUALITY.best,'--merge-output-format',job.format);
  }
  args.push(job.url);
  const exe = process.env.YTDLP_PATH || '/opt/viceclips-venv/bin/yt-dlp';
  let stderr = '';
  let stdoutBuffer = '';
  let stderrBuffer = '';
  const child = spawn(exe,args,{cwd:job.dir,shell:false,env:{...process.env}});
  job.child = child;
  const parse = line => {
    const p = line.match(/(\d+(?:\.\d+)?)%/);
    if (p) job.progress = Math.min(99,Math.max(job.progress,Number(p[1])));
    const dest = line.match(/Destination:\s*(.+)$/);
    if (dest) job.title = path.basename(dest[1]).slice(0,180);
    if (/^\[download\]/.test(line)) job.message = line.replace(/^\[download\]\s*/,'').slice(0,180);
  };
  const consumeProgress = (bufferName, chunk) => {
    let buffer = bufferName === 'stdout' ? stdoutBuffer : stderrBuffer;
    buffer += chunk.toString();
    const lines = buffer.split(/[\r\n]+/);
    buffer = lines.pop() || '';
    lines.forEach(parse);
    if (bufferName === 'stdout') stdoutBuffer = buffer;
    else stderrBuffer = buffer;
  };
  child.stdout.on('data',chunk => consumeProgress('stdout', chunk));
  child.stderr.on('data',chunk => {
    stderr = (stderr + chunk.toString()).slice(-6000);
    consumeProgress('stderr', chunk);
  });
  child.on('error',err => {
    job.status = 'failed';
    job.error = 'Could not start the media downloader: ' + err.message;
    job.finishedAt = Date.now();
    job.child = null;
    runNext();
  });
  child.on('close',async code => {
    job.child = null;
    if (job.status === 'failed') return;
    if (code !== 0) {
      job.status = 'failed';
      job.error = (stderr.trim().split('\n').slice(-2).join(' ').slice(0,360)) || ('yt-dlp exited with code ' + code);
      job.finishedAt = Date.now();
      return runNext();
    }
    const entries = await fsp.readdir(job.dir).catch(() => []);
    const allowedExt = new Set(['mp4','webm','mkv','mp3','m4a','opus','flac','wav']);
    const candidates = entries.filter(name => {
      const ext = path.extname(name).slice(1).toLowerCase();
      return allowedExt.has(ext) && !name.endsWith('.part') && !name.endsWith('.ytdl');
    });
    if (!candidates.length) {
      job.status = 'failed'; job.error = 'The download ended but no finished media file was found.'; job.finishedAt = Date.now(); return runNext();
    }
    const selected = candidates.find(name => path.extname(name).slice(1).toLowerCase() === job.format) || candidates[0];
    const full = path.join(job.dir,selected);
    const stat = await fsp.stat(full).catch(() => null);
    if (!stat || !stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES) {
      job.status = 'failed'; job.error = 'The resulting file is empty or exceeds the 1 GB limit.'; job.finishedAt = Date.now(); return runNext();
    }
    job.filePath = full;
    job.filename = path.basename(full);
    job.progress = 100;
    job.status = 'completed';
    job.message = 'Ready to download';
    job.finishedAt = Date.now();
    runNext();
  });
}

function isYouTubeUrl(raw) {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^www\\./, '');
    return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
  } catch {
    return false;
  }
}

function startTyrrrzYoutubeJob(job) {
  job.status = 'downloading';
  job.progress = 1;
  job.message = 'Resolving YouTube video with Tyrrrz Downloader';
  const extension = VIDEO_EXT.includes(job.format) ? job.format : 'mp4';
  const output = path.join(job.dir, 'ViceClips-' + job.id + '.' + extension);
  const executable = process.env.DOTNET_PATH || '/usr/share/dotnet/dotnet';
  const assembly = process.env.YOUTUBE_DOWNLOADER_DLL || '/opt/viceclips-youtube/DownloaderBridge.dll';
  const child = spawn(executable, [assembly, job.url, output, job.quality, extension], {
    cwd: job.dir,
    shell: false,
    env: { ...process.env }
  });
  job.child = child;
  let stderr = '';
  let lineBuffer = '';
  const parseLine = line => {
    if (line.startsWith('TITLE:')) job.title = line.slice(6).trim().slice(0, 180) || job.title;
    if (line.startsWith('MESSAGE:')) job.message = line.slice(8).trim().slice(0, 180);
    if (line.startsWith('PROGRESS:')) {
      const match = line.match(/PROGRESS:\\s*(\\d+(?:\\.\\d+)?)/);
      if (match) job.progress = Math.max(job.progress, Math.min(99, Math.round(Number(match[1]))));
    }
  };
  child.stdout.on('data', chunk => {
    lineBuffer += chunk.toString();
    const lines = lineBuffer.split(/[\\r\\n]+/);
    lineBuffer = lines.pop() || '';
    lines.forEach(parseLine);
  });
  child.stderr.on('data', chunk => {
    stderr = (stderr + chunk.toString()).slice(-6000);
  });
  child.on('error', error => {
    job.status = 'failed';
    job.error = 'Could not start the Tyrrrz YouTube downloader: ' + error.message;
    job.finishedAt = Date.now();
    job.child = null;
    runNext();
  });
  child.on('close', async code => {
    job.child = null;
    if (job.status === 'failed') return;
    if (code !== 0) {
      const failure = (stderr.trim().split('\\n').slice(-3).join(' ').slice(0, 420)) || ('Tyrrrz YouTube downloader exited with code ' + code);
      if (!job.ytDlpFallbackUsed && /RequestLimitExceededException|request rate limit|rate limit|HTTP 429/i.test(stderr)) {
        job.ytDlpFallbackUsed = true;
        job.progress = 0;
        job.message = 'YouTube rate-limited Tyrrrz; retrying with yt-dlp';
        console.warn('[downloader] Tyrrrz hit a YouTube rate limit; falling back to yt-dlp for job ' + job.id);
        await fsp.rm(output, { force: true }).catch(() => {});
        return startYtDlpJob(job);
      }
      job.status = 'failed';
      job.error = failure;
      job.finishedAt = Date.now();
      return runNext();
    }
    const stat = await fsp.stat(output).catch(() => null);
    if (!stat || !stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES) {
      job.status = 'failed';
      job.error = 'The YouTube downloader did not create a valid file within the 1 GB limit.';
      job.finishedAt = Date.now();
      return runNext();
    }
    job.filePath = output;
    job.filename = path.basename(output);
    job.progress = 100;
    job.status = 'completed';
    job.message = 'Ready to download';
    job.finishedAt = Date.now();
    runNext();
  });
}

function startJob(job) {
  if (isYouTubeUrl(job.url) && !job.audioOnly) {
    return startTyrrrzYoutubeJob(job);
  }
  return startYtDlpJob(job);
}
app.get('/api/health',(_req,res) => res.json({ok:true,service:'ViceClips',version:'1.1.0',ffmpeg:fs.existsSync(process.env.FFMPEG_PATH || '/usr/bin/ffmpeg'),ytdlp:fs.existsSync(process.env.YTDLP_PATH || '/opt/viceclips-venv/bin/yt-dlp'),deno:fs.existsSync(process.env.DENO_PATH || '/opt/viceclips-tools/deno'),youtubeDownloader:fs.existsSync(process.env.YOUTUBE_DOWNLOADER_DLL || '/opt/viceclips-youtube/DownloaderBridge.dll'),dotnet:fs.existsSync(process.env.DOTNET_PATH || '/usr/share/dotnet/dotnet'),privateApiConfigured:(process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '').length >= 32}));
app.get('/api/config',(_req,res) => res.json({service:'ViceClips',version:'1.1.0',privateApiConfigured:(process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '').length >= 32,ytdlpConfigured:fs.existsSync(process.env.YTDLP_PATH || '/opt/viceclips-venv/bin/yt-dlp'),youtubeDownloaderConfigured:fs.existsSync(process.env.YOUTUBE_DOWNLOADER_DLL || '/opt/viceclips-youtube/DownloaderBridge.dll')}));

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

/*
 * Optional authenticated end-to-end test.
 * Set VICECLIPS_E2E_TEST_URL to a rights-cleared YouTube URL for one deployment.
 * The test calls the same private API, queue, downloader, file-ticket and streaming
 * routes used by the browser. It logs only the outcome and byte count, never tokens.
 */
async function runStartupE2ETest() {
  const testUrl = String(process.env.VICECLIPS_E2E_TEST_URL || '').trim();
  if (!testUrl) return;
  const accessToken = process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN || '';
  const base = `http://127.0.0.1:${PORT}`;
  const requestHeaders = {
    'Content-Type': 'application/json',
    'X-ViceClips-Private-Token': accessToken
  };
  let jobId = null;
  let ticket = null;
  let jobDir = null;
  let completedJob = null;
  try {
    if (accessToken.length < 32) throw new Error('Private backend token is not configured.');
    const youtubeRoute = isYouTubeUrl(testUrl);\n    console.log('[E2E] Starting authenticated media download test; source=' + new URL(testUrl).hostname + ' route=' + (youtubeRoute ? 'Tyrrrz-with-yt-dlp-fallback' : 'yt-dlp') + '.');
    const startResponse = await fetch(base + '/api/download', {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify({
        url: testUrl,
        mode: 'video',
        quality: '360',
        format: 'mp4',
        rightsConfirmed: true
      })
    });
    const startData = await startResponse.json().catch(() => ({}));
    if (!startResponse.ok || !startData.id) {
      throw new Error('Download request rejected (' + startResponse.status + '): ' + (startData.error || 'No job ID returned.'));
    }
    jobId = startData.id;
    const deadline = Date.now() + 15 * 60 * 1000;
    while (Date.now() < deadline) {
      const statusResponse = await fetch(base + '/api/status/' + encodeURIComponent(jobId), {
        method: 'GET',
        headers: requestHeaders
      });
      const state = await statusResponse.json().catch(() => ({}));
      if (!statusResponse.ok) throw new Error('Status request failed (' + statusResponse.status + ').');
      if (state.status === 'failed') throw new Error('Downloader failed: ' + (state.error || 'Unknown downloader error.'));
      if (state.status === 'completed') {
        completedJob = jobs.get(jobId);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 1800));
    }
    if (!completedJob || completedJob.status !== 'completed') {
      throw new Error('Download did not finish within the 15-minute test window.');
    }
    const ticketResponse = await fetch(base + '/api/file-ticket/' + encodeURIComponent(jobId), {
      method: 'POST',
      headers: requestHeaders
    });
    const ticketData = await ticketResponse.json().catch(() => ({}));
    if (!ticketResponse.ok || !ticketData.url) {
      throw new Error('File ticket request failed (' + ticketResponse.status + ').');
    }
    const ticketUrl = new URL(ticketData.url, base);
    ticket = ticketUrl.searchParams.get('ticket');
    const fileResponse = await fetch(ticketUrl);
    if (!fileResponse.ok || !fileResponse.body) {
      throw new Error('File stream failed (' + fileResponse.status + ').');
    }
    let byteCount = 0;
    for await (const chunk of fileResponse.body) byteCount += chunk.length;
    if (!byteCount) throw new Error('The download endpoint returned an empty file.');
    console.log('[E2E] PASS: authenticated request, queue, Tyrrrz YouTube download, file ticket and file stream. ' +
      'filename=' + completedJob.filename + ' bytes=' + byteCount);
  } catch (error) {
    console.error('[E2E] FAIL: ' + (error && error.message ? error.message : 'Unknown test failure.'));
  } finally {
    if (ticket) downloadTickets.delete(ticket);
    if (jobId) {
      const job = jobs.get(jobId);
      if (job && job.child && job.status === 'downloading') job.child.kill('SIGTERM');
      queue.splice(0, queue.length, ...queue.filter(id => id !== jobId));
      jobDir = job && job.dir;
      jobs.delete(jobId);
    }
    if (jobDir) await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
  }
}

app.use(express.static(path.join(__dirname,'public'),{extensions:['html']}));
app.get('*',(_req,res) => res.sendFile(path.join(__dirname,'public','index.html')));
if (require.main === module) {
  app.listen(PORT,'0.0.0.0',() => { console.log('ViceClips listening on port ' + PORT); if (process.env.VICECLIPS_E2E_TEST_URL) setTimeout(() => runStartupE2ETest().catch(error => console.error('[E2E] FAIL:', error.message)), 2500); });
}
module.exports = app;
