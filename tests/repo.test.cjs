const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { once } = require('node:events');

const root = path.join(__dirname, '..');
const TOKEN = 'viceclips-test-token-0123456789abcdef0123456789abcdef';
process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN = TOKEN;
const WINDOWS_WORKER_TOKEN = 'viceclips-central-windows-test-token-0123456789abcdef';
process.env.VICECLIPS_WINDOWS_WORKER_TOKEN = WINDOWS_WORKER_TOKEN;
const WINDOWS_WORKER_SETUP_CODE = 'viceclips-owner-setup-test-code-0123456789abcdef';
process.env.VICECLIPS_WINDOWS_WORKER_SETUP_CODE = WINDOWS_WORKER_SETUP_CODE;
const DEMO_GUEST_CODE = 'test-only-guest-code';
process.env.VICECLIPS_GUEST_ACCESS_CODE = DEMO_GUEST_CODE;
process.env.VICECLIPS_PUBLIC_APP_URL = 'https://viceclips-app-production.up.railway.app';
process.env.NODE_ENV = 'test';
process.env.VICECLIPS_MAX_UPLOAD_BYTES = '1048576';
const app = require('../server');
let server;
let base;

test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

async function call(route, options = {}) {
  return fetch(base + route, options);
}
function auth(extra = {}) {
  return Object.assign({'X-ViceClips-Private-Token': TOKEN}, extra);
}

test('ViceClips web app and PWA shell are served', async () => {
  const response = await call('/');
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /ViceClips — Creator Studio/);
  assert.doesNotMatch(html, /ClipDrop/);
  const script = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(script, 'main application script exists');
  assert.doesNotThrow(() => new vm.Script(script[1]), 'main application script parses');
  const manifest = await call('/manifest.webmanifest');
  assert.equal(manifest.status, 200);
  assert.match(await manifest.text(), /ViceClips/);
});

test('health endpoint confirms yt-dlp is the configured media engine', async () => {
  const response = await call('/api/health');
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.service, 'ViceClips');
  assert.equal(data.downloader, 'yt-dlp');
  assert.equal(Object.hasOwn(data, 'youtubeDownloader'), false);
  assert.equal(Object.hasOwn(data, 'dotnet'), false);
});

test('download endpoints reject requests without the private token', async () => {
  const response = await call('/api/download', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({url:'https://youtube.com/watch?v=abc',rightsConfirmed:true})
  });
  assert.equal(response.status, 401);
});

test('Render key creates a secure remembered device session and can be revoked', async () => {
  const before = await call('/api/session');
  assert.equal(before.status, 200);
  assert.equal((await before.json()).authenticated, false);

  const rejected = await call('/api/session', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({token: 'not-the-render-key', remember: true})
  });
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers.get('set-cookie'), null);

  const login = await call('/api/session', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({token: TOKEN, remember: true})
  });
  assert.equal(login.status, 200);
  const loginData = await login.json();
  assert.equal(loginData.authenticated, true);
  assert.equal(loginData.remembered, true);
  assert.ok(loginData.expiresAt > Date.now());
  const setCookie = login.headers.get('set-cookie') || '';
  assert.match(setCookie, /viceclips_session=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Max-Age=2592000/);
  const cookie = setCookie.split(';')[0];

  const restored = await call('/api/session', {headers: {Cookie: cookie}});
  assert.equal(restored.status, 200);
  const restoredData = await restored.json();
  assert.equal(restoredData.authenticated, true);
  assert.equal(restoredData.remembered, true);

  const protectedRoute = await call('/api/status/no-such-job', {headers: {Cookie: cookie}});
  assert.equal(protectedRoute.status, 404);

  const disconnected = await call('/api/session', {method: 'DELETE', headers: {Cookie: cookie}});
  assert.equal(disconnected.status, 204);
  assert.match(disconnected.headers.get('set-cookie') || '', /Max-Age=0/);

  const deniedAfterLogout = await call('/api/status/no-such-job');
  assert.equal(deniedAfterLogout.status, 401);
});


test('legacy sessions are cleared and must choose an owner or customer code', async () => {
  const payload = Buffer.from(JSON.stringify({exp: Date.now() + 60000, remembered: true})).toString('base64url');
  const signature = crypto.createHmac('sha256', TOKEN).update(payload).digest('base64url');
  const cookie = 'viceclips_session=' + payload + '.' + signature;
  const session = await call('/api/session', {headers: {Cookie: cookie}});
  assert.equal(session.status, 200);
  const data = await session.json();
  assert.equal(data.authenticated, false);
  assert.equal(data.role, null);
  assert.match(session.headers.get('set-cookie') || '', /Max-Age=0/);
  const denied = await call('/api/status/no-such-job', {headers: {Cookie: cookie}});
  assert.equal(denied.status, 401);
});

test('customer code opens public access and can be handed off from the private site', async () => {
  const rejected = await call('/api/session', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({accessCode: 'invalid-demo-code', remember: true})
  });
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers.get('set-cookie'), null);

  const login = await call('/api/session', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({accessCode: DEMO_GUEST_CODE, remember: true})
  });
  assert.equal(login.status, 200);
  const data = await login.json();
  assert.equal(data.authenticated, true);
  assert.equal(data.role, 'customer');
  assert.equal(data.remembered, true);
  assert.equal(data.redirectUrl, 'https://viceclips-app-production.up.railway.app');
  assert.equal(typeof data.redirectTicket, 'string');
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  assert.match(login.headers.get('set-cookie') || '', /HttpOnly/i);
  assert.match(login.headers.get('set-cookie') || '', /Secure/i);
  assert.match(login.headers.get('set-cookie') || '', /SameSite=Strict/i);

  const configuredRedirect = process.env.VICECLIPS_PUBLIC_APP_URL;
  delete process.env.VICECLIPS_PUBLIC_APP_URL;
  try {
    const exchange = await call('/api/session', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({redirectTicket: data.redirectTicket, remember: true})
    });
    assert.equal(exchange.status, 200);
    const exchangeData = await exchange.json();
    assert.equal(exchangeData.role, 'customer');
    assert.equal(Object.hasOwn(exchangeData, 'redirectUrl'), false);
    const customerCookie = (exchange.headers.get('set-cookie') || '').split(';')[0];
    const restored = await call('/api/session', {headers: {Cookie: customerCookie}});
    assert.equal((await restored.json()).role, 'customer');
  } finally {
    process.env.VICECLIPS_PUBLIC_APP_URL = configuredRedirect;
  }

  const protectedRoute = await call('/api/status/no-such-job', {headers: {Cookie: cookie}});
  assert.equal(protectedRoute.status, 404);
});

test('private owner setup code opens owner dashboard access', async () => {
  const login = await call('/api/session', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({accessCode: WINDOWS_WORKER_SETUP_CODE, remember: true})
  });
  assert.equal(login.status, 200);
  const data = await login.json();
  assert.equal(data.authenticated, true);
  assert.equal(data.role, 'owner');
  assert.equal(Object.hasOwn(data, 'redirectUrl'), false);
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const restored = await call('/api/session', {headers: {Cookie: cookie}});
  assert.equal((await restored.json()).role, 'owner');
});test('shared Windows host pairing is restricted by a separate owner setup code', async () => {
  const noCode = await call('/api/worker/pair', {method:'POST', headers:auth()});
  assert.equal(noCode.status, 403);
  const wrongCode = await call('/api/worker/pair', {
    method:'POST',
    headers:auth({'Content-Type':'application/json'}),
    body:JSON.stringify({setupCode:'not-the-owner-code'})
  });
  assert.equal(wrongCode.status, 403);
  assert.match((await wrongCode.json()).error, /only the website owner/i);
});

test('central Windows host can re-register after backend memory is cleared', async () => {
  const codeResponse = await call('/api/worker/pair', {
    method:'POST',
    headers:auth({'Content-Type':'application/json'}),
    body:JSON.stringify({setupCode:WINDOWS_WORKER_SETUP_CODE})
  });
  assert.equal(codeResponse.status, 200);
  const {code} = await codeResponse.json();
  const exchange = await call('/api/worker/pair/exchange', {
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({code,name:'Test host'})
  });
  assert.equal(exchange.status, 200);
  const paired = await exchange.json();
  assert.equal(paired.workerToken, WINDOWS_WORKER_TOKEN);
  assert.equal(paired.name, 'Central Windows Host');

  const heartbeat = () => call('/api/worker/heartbeat', {
    method:'POST',
    headers:{Authorization:'Bearer '+paired.workerToken}
  });
  assert.equal((await heartbeat()).status, 200);
  app.locals.windowsWorkers.clear(); // simulate the in-memory registry being lost on redeploy
  assert.equal((await heartbeat()).status, 200);
  const status = await call('/api/worker/status', {headers:auth()});
  assert.equal(status.status, 200);
  assert.equal((await status.json()).online, true);
});

test('download endpoint requires explicit rights confirmation', async () => {
  const response = await call('/api/download', {
    method: 'POST',
    headers: auth({'Content-Type':'application/json'}),
    body: JSON.stringify({url:'https://youtube.com/watch?v=abc',rightsConfirmed:false})
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /permission/i);
});

test('download endpoint rejects unsupported source domains', async () => {
  const response = await call('/api/download', {
    method: 'POST',
    headers: auth({'Content-Type':'application/json'}),
    body: JSON.stringify({url:'https://example.com/video.mp4',rightsConfirmed:true,quality:'best',mode:'video',format:'mp4'})
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /supported public-source list/i);
});


function mp4HeaderFixture() {
  const buffer = Buffer.alloc(16);
  buffer.writeUInt32BE(16, 0);
  buffer.write('ftyp', 4, 'ascii');
  buffer.write('isom', 8, 'ascii');
  buffer.writeUInt32BE(0, 12);
  return buffer;
}

test('Chromebook import uses ordered resumable chunks and completes as an editable source', async () => {
  const fixture=mp4HeaderFixture();
  const start=await call('/api/imports',{method:'POST',headers:auth({'Content-Type':'application/json'}),body:JSON.stringify({filename:'sample.mp4',mime:'video/mp4',size:fixture.length})});
  assert.equal(start.status,201);
  const session=await start.json();
  assert.equal(session.chunkBytes,4*1024*1024);
  assert.equal(session.maxBytes,1048576);
  const incomplete=await call('/api/imports/'+session.id+'/complete',{method:'POST',headers:auth({'Content-Type':'application/json'})});
  assert.equal(incomplete.status,409);
  const wrongOffset=await call('/api/imports/'+session.id+'/chunk',{method:'PUT',headers:auth({'Content-Type':'application/octet-stream','X-ViceClips-Upload-Offset':'1'}),body:fixture});
  assert.equal(wrongOffset.status,409);
  const chunk=await call('/api/imports/'+session.id+'/chunk',{method:'PUT',headers:auth({'Content-Type':'application/octet-stream','X-ViceClips-Upload-Offset':'0'}),body:fixture});
  assert.equal(chunk.status,200);
  assert.equal((await chunk.json()).receivedBytes,fixture.length);
  const complete=await call('/api/imports/'+session.id+'/complete',{method:'POST',headers:auth({'Content-Type':'application/json'})});
  assert.equal(complete.status,201);
  const result=await complete.json();
  const job=app.locals.jobs.get(result.id);
  assert.equal(job.status,'completed');
  assert.equal(job.sourceKind,'upload');
  assert.deepEqual(fs.readFileSync(job.filePath),fixture);
  assert.equal(app.locals.uploadSessions.has(session.id),false);
  const clipRequest=await call('/api/clip',{method:'POST',headers:auth({'Content-Type':'application/json'}),body:JSON.stringify({sourceId:result.id,start:0,end:10})});
  assert.equal(clipRequest.status,202);
  const clip=await clipRequest.json();
  const clipJob=app.locals.clips.get(clip.id);
  app.locals.jobs.delete(result.id);
  fs.rmSync(job.dir,{recursive:true,force:true});
  if(clipJob&&clipJob.dir)fs.rmSync(clipJob.dir,{recursive:true,force:true});
  app.locals.clips.delete(clip.id);
});
test('chunked video import requires workspace authentication', async () => {
  const response=await call('/api/imports',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({filename:'sample.mp4',mime:'video/mp4',size:16})});
  assert.equal(response.status,401);
});

test('video import requires workspace authentication', async () => {
  const response = await call('/api/import', {method:'PUT',headers:{'Content-Type':'application/octet-stream','X-ViceClips-Filename':'sample.mp4'},body:mp4HeaderFixture()});
  assert.equal(response.status, 401);
});
test('authenticated Chromebook video import creates a completed Clip Studio source', async () => {
  const fixture = mp4HeaderFixture();
  const response = await call('/api/import', {method:'PUT',headers:auth({'Content-Type':'application/octet-stream','X-ViceClips-Filename':encodeURIComponent('../../my clip.mp4'),'X-ViceClips-File-Type':'video/mp4'}),body:fixture});
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.status, 'completed');
  assert.equal(result.filename, 'my clip.mp4');
  assert.equal(result.bytes, fixture.length);
  const job = app.locals.jobs.get(result.id);
  assert.equal(job.sourceKind, 'upload');
  assert.equal(job.status, 'completed');
  assert.equal(job.audioOnly, false);
  assert.equal(path.basename(job.filePath), 'source.mp4');
  assert.ok(job.filePath.startsWith(job.dir + path.sep));
  assert.deepEqual(fs.readFileSync(job.filePath), fixture);
  const clipRequest = await call('/api/clip', {method:'POST',headers:auth({'Content-Type':'application/json'}),body:JSON.stringify({sourceId:result.id,start:0,end:10})});
  assert.equal(clipRequest.status, 202, 'uploaded sources are accepted by the existing clip-render endpoint');
  const clip = await clipRequest.json();
  const clipJob = app.locals.clips.get(clip.id);
  app.locals.jobs.delete(result.id);
  fs.rmSync(job.dir,{recursive:true,force:true});
  if (clipJob && clipJob.dir) fs.rmSync(clipJob.dir,{recursive:true,force:true});
  app.locals.clips.delete(clip.id);
});
test('video import rejects file extension and MIME mismatches', async () => {
  const response = await call('/api/import', {method:'PUT',headers:auth({'Content-Type':'application/octet-stream','X-ViceClips-Filename':'sample.mp4','X-ViceClips-File-Type':'video/webm'}),body:mp4HeaderFixture()});
  assert.equal(response.status, 415);
});
test('video import rejects files with unsupported content signatures', async () => {
  const response = await call('/api/import', {method:'PUT',headers:auth({'Content-Type':'application/octet-stream','X-ViceClips-Filename':'fake.mp4','X-ViceClips-File-Type':'video/mp4'}),body:Buffer.from('this is not a video file')});
  assert.equal(response.status, 400);
  assert.match((await response.json()).error,/contents do not match/i);
});
test('video import enforces its upload size limit before reading the body', async () => {
  assert.equal(app.locals.maxUploadBytes, 1048576);
  const http = require('node:http');
  const response = await new Promise((resolve,reject)=>{
    const request=http.request(new URL('/api/import',base),{method:'PUT',headers:auth({'Content-Type':'application/octet-stream','Content-Length':'1048577','X-ViceClips-Filename':'large.mp4','X-ViceClips-File-Type':'video/mp4'})},res=>{
      let body='';res.setEncoding('utf8');res.on('data',chunk=>body+=chunk);res.on('end',()=>resolve({status:res.statusCode,body}));
    });
    request.on('error',reject);request.end();
  });
  assert.equal(response.status,413);
});

test('clip endpoint requires an existing completed video source', async () => {
  const response = await call('/api/clip', {
    method: 'POST',
    headers: auth({'Content-Type':'application/json'}),
    body: JSON.stringify({sourceId:'missing',start:0,end:10})
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /completed video/i);
});

test('file-ticket endpoint requires authentication', async () => {
  const response = await call('/api/file-ticket/missing', {method:'POST'});
  assert.equal(response.status, 401);
});

test('backend token is never returned from public health data', async () => {
  const data = await (await call('/api/health')).json();
  assert.equal(Object.hasOwn(data,'token'), false);
  assert.equal(Object.hasOwn(data,'accessToken'), false);
});


test('supported source allowlist includes YouTube and TikTok', () => {
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.ok(source.includes("'youtube.com'"));
  assert.ok(source.includes("'tiktok.com'"));
});

test('all supported sources route through yt-dlp with YouTube EJS support', () => {
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.ok(source.includes('function startYtDlpJob(job)'));
  assert.match(source, /function startJob\(job\)\s*\{\s*return startYtDlpJob\(job\);\s*\}/);
  assert.ok(source.includes("'youtube.com'"));
  assert.ok(source.includes("'tiktok.com'"));
  assert.ok(source.includes("'twitch.tv'"));
  assert.ok(source.includes("'kick.com'"));
  const downloader = fs.readFileSync(path.join(root, 'grab-downloader.js'), 'utf8');
  assert.ok(downloader.includes("'--js-runtimes'"));
  assert.ok(source.includes('process.env.DENO_PATH'));
  assert.doesNotMatch(source, /startTyrrrzYoutubeJob|YOUTUBE_DOWNLOADER_DLL|DOTNET_PATH/);
  const health = source.slice(source.indexOf("app.get('/api/health'"), source.indexOf("app.get('/api/config'"));
  assert.ok(health.includes("downloader:'yt-dlp'"));
  assert.ok(health.includes('ytdlp:'));
  assert.ok(health.includes('deno:'));
});
test('server module can be imported for integration tests without binding the production port', () => {
  assert.equal(typeof app, 'function');
  assert.equal(typeof app.listen, 'function');
});


test('Clip Studio renders the glass three-panel editing workspace', async () => {
  const response = await call('/');
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /class="studio-workspace"/);
  assert.match(html, /id="accessForm"/);
  assert.doesNotMatch(html, /id="view-settings"|id="serverToken"|data-view="settings"/);
  assert.match(html, /class="glass-panel source-panel"/);
  assert.match(html, /class="glass-panel preview-panel"/);
  assert.match(html, /class="glass-panel details-panel"/);
  assert.match(html, /ViceClips Mini Editor/);
  assert.match(html, /id="videoScrubber"/);
  assert.match(html, /id="clipStart"/);
  assert.match(html, /id="clipEnd"/);
  assert.match(html, /id="clipPreview"/);
  assert.match(html, /id="mediaUrl"/);
  assert.match(html, /id="videoFileInput"/);
  assert.match(html, /id="fileDropZone"/);
  assert.match(html, /id="fileUploadBar"/);
  assert.match(html, /function importVideoFile\(file\)/);
  assert.match(html, /function uploadVideoChunk\(sessionId,chunk,offset,total\)/);
  assert.match(html, /api\/imports/);
  assert.match(html, /1 GB per file/);
  assert.match(html, /id="queueList"/);
  assert.match(html, /id="clipDownload"/);
  assert.match(html, /function loadSourcePreview\(sourceId\)/);
  assert.match(html, /addEventListener\('play'/);
  assert.match(html, /addEventListener\('pause'/);
  assert.match(html, /if\(\$\('clipSource'\)\.value\)loadSourcePreview\(\$\('clipSource'\)\.value\)/);
  assert.match(html, /id="view-studio" class="view active"|class="view active" id="view-studio"/);
  assert.doesNotMatch(html, /id="view-import"/);
  const ids = [...html.matchAll(/\bid=["']([^"']+)["']/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'HTML element IDs must be unique');
  const script = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(script, 'main application script exists');
  assert.doesNotThrow(() => new vm.Script(script[1]), 'studio interaction script parses');
});


test('source and rendered-clip previews stream inline with HTTP byte ranges', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viceclips-preview-test-'));
  const sourcePath = path.join(dir, 'source.mp4');
  const clipPath = path.join(dir, 'clip.mp4');
  fs.writeFileSync(sourcePath, Buffer.from('0123456789'));
  fs.writeFileSync(clipPath, Buffer.from('abcdefghij'));
  const sourceId = 'test-source-preview';
  const clipId = 'test-clip-preview';
  app.locals.jobs.set(sourceId, {id:sourceId,status:'completed',filePath:sourcePath,filename:'source.mp4',createdAt:Date.now(),dir});
  app.locals.clips.set(clipId, {id:clipId,status:'completed',filePath:clipPath,filename:'clip.mp4',createdAt:Date.now(),dir});
  let sourcePreviewTicket, clipPreviewTicket, downloadTicket;
  try {
    const sourceTicketResponse = await call('/api/preview-ticket/'+sourceId, {method:'POST',headers:auth()});
    assert.equal(sourceTicketResponse.status, 200);
    const sourceTicket = await sourceTicketResponse.json();
    sourcePreviewTicket = new URL(sourceTicket.url, base).searchParams.get('ticket');
    const sourcePreview = await call(sourceTicket.url, {headers:{Range:'bytes=2-5'}});
    assert.equal(sourcePreview.status, 206);
    assert.match(sourcePreview.headers.get('content-disposition'), /^inline;/i);
    assert.equal(sourcePreview.headers.get('content-range'), 'bytes 2-5/10');
    assert.deepEqual(Buffer.from(await sourcePreview.arrayBuffer()), Buffer.from('2345'));

    const clipTicketResponse = await call('/api/clip/'+clipId+'/preview-ticket', {method:'POST',headers:auth()});
    assert.equal(clipTicketResponse.status, 200);
    const clipTicket = await clipTicketResponse.json();
    clipPreviewTicket = new URL(clipTicket.url, base).searchParams.get('ticket');
    const clipPreview = await call(clipTicket.url, {headers:{Range:'bytes=0-3'}});
    assert.equal(clipPreview.status, 206);
    assert.match(clipPreview.headers.get('content-disposition'), /^inline;/i);
    assert.equal(clipPreview.headers.get('content-range'), 'bytes 0-3/10');
    assert.deepEqual(Buffer.from(await clipPreview.arrayBuffer()), Buffer.from('abcd'));

    const downloadTicketResponse = await call('/api/file-ticket/'+sourceId, {method:'POST',headers:auth()});
    const downloadData = await downloadTicketResponse.json();
    downloadTicket = new URL(downloadData.url, base).searchParams.get('ticket');
    const download = await call(downloadData.url);
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), /^attachment;/i);

    app.locals.downloadTickets.delete(sourcePreviewTicket);
    const expiredPreview = await call(sourceTicket.url);
    assert.equal(expiredPreview.status, 401);
  } finally {
    if (sourcePreviewTicket) app.locals.downloadTickets.delete(sourcePreviewTicket);
    if (clipPreviewTicket) app.locals.downloadTickets.delete(clipPreviewTicket);
    if (downloadTicket) app.locals.downloadTickets.delete(downloadTicket);
    app.locals.jobs.delete(sourceId);
    app.locals.clips.delete(clipId);
    fs.rmSync(dir, {recursive:true,force:true});
  }
});


test('AI Studio routes are served and show provider readiness without exposing a key', async () => {
  const [scriptResponse, styleResponse, readinessResponse] = await Promise.all([
    call('/viceclips-ai.js'),
    call('/viceclips-ai.css'),
    call('/api/ai/status', {headers:auth()})
  ]);
  assert.equal(scriptResponse.status, 200);
  assert.equal(styleResponse.status, 200);
  const script = await scriptResponse.text();
  assert.match(script, /Generate transcript/);
  assert.match(script, /B-ROLL VIDEO/);
  assert.match(script, /Voiceover/);
  const readiness = await readinessResponse.json();
  assert.equal(readinessResponse.status, 200);
  assert.equal(readiness.groqConfigured, false);
  assert.equal(Object.hasOwn(readiness, 'apiKey'), false);
});

test('AI endpoints fail with a clear configuration message when Groq is not configured', async () => {
  const previousGroq = process.env.VICECLIPS_GROQ_API_KEY;
  const previousGeneric = process.env.GROQ_API_KEY;
  delete process.env.VICECLIPS_GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  try {
    const transcription = await call('/api/transcriptions', {
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({sourceId:'missing-source',rightsConfirmed:true})
    });
    assert.equal(transcription.status, 503);
    assert.match((await transcription.json()).error, /VICECLIPS_GROQ_API_KEY/);

    const highlights = await call('/api/ai-highlights', {
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({transcriptionId:'missing-transcript'})
    });
    assert.equal(highlights.status, 503);
    assert.match((await highlights.json()).error, /VICECLIPS_GROQ_API_KEY/);

    const voiceover = await call('/api/voiceovers', {
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({text:'Hello world',language:'en',voice:'hannah'})
    });
    assert.equal(voiceover.status, 503);
    assert.match((await voiceover.json()).error, /VICECLIPS_GROQ_API_KEY/);
  } finally {
    if (previousGroq === undefined) delete process.env.VICECLIPS_GROQ_API_KEY;
    else process.env.VICECLIPS_GROQ_API_KEY = previousGroq;
    if (previousGeneric === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = previousGeneric;
  }
});

test('AI clip and B-roll UI exposes controls while preserving the existing manual editor', async () => {
  const [aiScript, extrasScript, workerScript] = await Promise.all([
    (await call('/viceclips-ai.js')).text(),
    (await call('/viceclips-extras.js')).text(),
    fs.promises.readFile(path.join(root,'public','Start-ViceClips-Worker.ps1'),'utf8')
  ]);
  assert.match(aiScript,/vcAiSmartReframe/);
  assert.match(aiScript,/vcAiBrollSource/);
  assert.match(aiScript,/vcAiBrollDuration/);
  assert.match(aiScript,/vcAiGenerateVoice/);
  assert.match(extrasScript,/Content Calendar/);
  assert.match(workerScript,/broll-source/);
  assert.match(workerScript,/filter_complex/);
});


test('generated WAV assets can be attached to a clip with B-roll and voiceover timing', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(),'viceclips-audio-track-test-'));
  const mainPath = path.join(rootDir,'main.mp4');
  const brollPath = path.join(rootDir,'broll.mp4');
  fs.writeFileSync(mainPath, Buffer.from('source-video-placeholder'));
  fs.writeFileSync(brollPath, Buffer.from('broll-video-placeholder'));
  const mainId = 'test-main-with-audio';
  const brollId = 'test-broll-with-audio';
  app.locals.jobs.set(mainId,{id:mainId,status:'completed',filePath:mainPath,filename:'main.mp4',audioOnly:false,createdAt:Date.now(),dir:rootDir});
  app.locals.jobs.set(brollId,{id:brollId,status:'completed',filePath:brollPath,filename:'broll.mp4',audioOnly:false,createdAt:Date.now(),dir:rootDir});

  const wav = Buffer.alloc(256);
  wav.write('RIFF',0,'ascii');
  wav.writeUInt32LE(248,4);
  wav.write('WAVE',8,'ascii');
  const assetResponse = await call('/api/voiceover-assets',{
    method:'POST',
    headers:auth({'Content-Type':'audio/wav','X-ViceClips-Filename':'voiceover.wav'}),
    body:wav
  });
  assert.equal(assetResponse.status,201);
  const asset = await assetResponse.json();
  assert.ok(app.locals.voiceoverAssets.has(asset.id));

  const clipResponse = await call('/api/clip',{
    method:'POST',
    headers:auth({'Content-Type':'application/json'}),
    body:JSON.stringify({
      sourceId:mainId,start:0,end:10,aspectRatio:'9:16',
      brollSourceId:brollId,brollSourceStart:1,brollAt:2,brollDuration:5,
      voiceoverAssetId:asset.id,voiceoverAt:3,voiceoverVolume:0.8
    })
  });
  assert.equal(clipResponse.status,202);
  const clip = await clipResponse.json();
  const saved = app.locals.clips.get(clip.id);
  assert.equal(saved.brollSourceId,brollId);
  assert.equal(saved.brollAt,2);
  assert.equal(saved.voiceoverAssetId,asset.id);
  assert.equal(saved.voiceoverAt,3);
  assert.equal(saved.voiceoverVolume,0.8);

  await fs.promises.rm(saved.dir,{recursive:true,force:true});
  app.locals.clips.delete(clip.id);
  const savedAsset=app.locals.voiceoverAssets.get(asset.id);
  if(savedAsset) await fs.promises.rm(savedAsset.dir,{recursive:true,force:true});
  app.locals.voiceoverAssets.delete(asset.id);
  app.locals.jobs.delete(mainId);
  app.locals.jobs.delete(brollId);
  fs.rmSync(rootDir,{recursive:true,force:true});
});


test('legacy invite workspace cannot read sources or clips owned by another customer workspace', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'viceclips-workspace-scope-'));
  const sourcePath = path.join(dir,'private-source.mp4');
  fs.writeFileSync(sourcePath, Buffer.from('workspace-private-source'));
  const sourceId = 'account-private-source-fixture';
  const clipId = 'account-private-clip-fixture';
  app.locals.jobs.set(sourceId, {
    id:sourceId, workspaceId:'workspace-customer-a', status:'completed',
    filePath:sourcePath, filename:'private-source.mp4', audioOnly:false, createdAt:Date.now(), dir
  });
  app.locals.clips.set(clipId, {
    id:clipId, workspaceId:'workspace-customer-a', status:'completed',
    filePath:sourcePath, filename:'private-clip.mp4', createdAt:Date.now(), dir
  });
  try {
    const status = await call('/api/status/'+sourceId,{headers:auth()});
    assert.equal(status.status,404);
    const sourceTicket = await call('/api/file-ticket/'+sourceId,{method:'POST',headers:auth()});
    assert.equal(sourceTicket.status,404);
    const highlights = await call('/api/highlights',{
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({sourceId,clipCount:3,clipSeconds:30,rightsConfirmed:true})
    });
    assert.equal(highlights.status,400);
    const clipStatus = await call('/api/clip/'+clipId,{headers:auth()});
    assert.equal(clipStatus.status,404);
    const clipTicket = await call('/api/clip/'+clipId+'/file-ticket',{method:'POST',headers:auth()});
    assert.equal(clipTicket.status,404);
    const crossWorkspaceRender = await call('/api/clip',{
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({sourceId,start:0,end:10,aspectRatio:'9:16'})
    });
    assert.equal(crossWorkspaceRender.status,400);
  } finally {
    app.locals.jobs.delete(sourceId);
    app.locals.clips.delete(clipId);
    fs.rmSync(dir,{recursive:true,force:true});
  }
});


test('billing status explains that personal accounts are required and checkout never opens without one', async () => {
  const status = await call('/api/billing/status',{headers:auth()});
  assert.equal(status.status,200);
  const data=await status.json();
  assert.equal(data.enabled,false);
  assert.equal(data.accountRequired,true);

  const checkout=await call('/api/billing/checkout',{
    method:'POST',
    headers:auth({'Content-Type':'application/json'}),
    body:JSON.stringify({plan:'creator'})
  });
  assert.equal(checkout.status,403);

  const portal=await call('/api/billing/portal',{
    method:'POST',
    headers:auth({'Content-Type':'application/json'}),
    body:JSON.stringify({})
  });
  assert.equal(portal.status,403);
});

test('Stripe webhook rejects unsigned events', async () => {
  const previous=process.env.STRIPE_WEBHOOK_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET='viceclips-test-stripe-webhook-secret';
  try {
    const response=await call('/api/billing/webhook',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:'evt_test_unsigned',type:'invoice.paid',data:{object:{}}})
    });
    assert.equal(response.status,400);
  } finally {
    if(previous===undefined)delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET=previous;
  }
});

test('billing page assets are included in the Clip Vault app shell', async () => {
  const [script,style]=await Promise.all([
    (await call('/viceclips-pro.js')).text(),
    (await call('/viceclips-pro.css')).text()
  ]);
  assert.match(script,/Billing & Credits/);
  assert.match(script,/\/api\/billing\/checkout/);
  assert.match(script,/\/api\/billing\/portal/);
  assert.match(style,/vc-billing-grid/);
});


test('Windows worker thumbnail upload produces a secure workspace-scoped JPEG download', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'viceclips-thumbnail-test-'));
  const clipId = 'thumbnail-test-' + crypto.randomUUID();
  app.locals.clips.set(clipId,{
    id:clipId,dir,status:'completed',progress:100,assignedWorkerId:'central-windows-host',
    workspaceId:'legacy-shared',filename:'ViceClips-thumbnail-test.mp4',createdAt:Date.now()
  });
  try {
    const jpeg = Buffer.from([0xff,0xd8,0xff,0xe0,0x00,0x10,0x4a,0x46,0x49,0x46,0x00,0x01,...Array(160).fill(0)]);
    const upload = await call('/api/worker/clips/'+clipId+'/thumbnail',{
      method:'PUT',
      headers:{Authorization:'Bearer '+WINDOWS_WORKER_TOKEN,'Content-Type':'image/jpeg','Content-Length':String(jpeg.length)},
      body:jpeg
    });
    assert.equal(upload.status,200);
    assert.equal(app.locals.clips.get(clipId).thumbnailBytes,jpeg.length);

    const ticketResponse = await call('/api/clip/'+clipId+'/thumbnail-ticket',{method:'POST',headers:auth()});
    assert.equal(ticketResponse.status,200);
    const ticket = await ticketResponse.json();
    assert.ok(ticket.url.includes('/thumbnail?ticket='));
    const imageResponse = await call(ticket.url);
    assert.equal(imageResponse.status,200);
    assert.ok((imageResponse.headers.get('content-type') || '').includes('image/jpeg'));
    assert.equal((await imageResponse.arrayBuffer()).byteLength,jpeg.length);
  } finally {
    app.locals.clips.delete(clipId);
    await fs.promises.rm(dir,{recursive:true,force:true});
  }
});

test('AI Studio exposes thumbnail title and branded caption choices', async () => {
  const response = await call('/viceclips-ai.js');
  const script = await response.text();
  assert.equal(response.status,200);
  assert.match(script,/vcAiThumbnailTitle/);
  assert.match(script,/vcAiThumbnailTime/);
  assert.match(script,/vcAiThumbnailStyle/);
  assert.match(script,/vcAiEnhanceSpeech/);
  assert.match(script,/Gaming Impact/);
  assert.match(script,/Download thumbnail/);
});


test('finished clips can export a workspace-scoped FCPXML timeline', async () => {
  const sourceId='xml-source-'+crypto.randomUUID();
  const clipId='xml-clip-'+crypto.randomUUID();
  const brollId='xml-broll-'+crypto.randomUUID();
  const voiceId='xml-voice-'+crypto.randomUUID();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'viceclips-xml-test-'));
  app.locals.jobs.set(sourceId,{id:sourceId,status:'completed',filePath:path.join(dir,'source.mp4'),filename:'main & source.mp4',duration:90,workspaceId:'legacy-shared'});
  app.locals.jobs.set(brollId,{id:brollId,status:'completed',filePath:path.join(dir,'broll.mp4'),filename:'broll.mp4',duration:40,workspaceId:'legacy-shared'});
  app.locals.voiceoverAssets.set(voiceId,{id:voiceId,filePath:path.join(dir,'voice.wav'),filename:'voice.wav',createdAt:Date.now(),workspaceId:'legacy-shared'});
  app.locals.clips.set(clipId,{
    id:clipId,sourceId,status:'completed',filePath:path.join(dir,'rendered.mp4'),filename:'finished.mp4',
    start:10,end:40,duration:30,aspectRatio:'9:16',workspaceId:'legacy-shared',
    brollSourceId:brollId,brollSourceStart:2,brollAt:4,brollDuration:5,
    voiceoverAssetId:voiceId,voiceoverAt:3
  });
  try {
    const statusResponse=await call('/api/clip/'+clipId,{headers:auth()});
    assert.equal(statusResponse.status,200,await statusResponse.clone().text());
    const response=await call('/api/clip/'+clipId+'/edit-xml',{headers:auth()});
    assert.equal(response.status,200,await response.clone().text());
    assert.ok((response.headers.get('content-type') || '').includes('application/xml'));
    const xml=await response.text();
    assert.match(xml,/<fcpxml version="1.10">/);
    assert.ok(xml.includes('main &amp; source.mp4'));
    assert.match(xml,/lane="1"/);
    assert.match(xml,/lane="-1"/);
  } finally {
    app.locals.clips.delete(clipId);
    app.locals.jobs.delete(sourceId);
    app.locals.jobs.delete(brollId);
    app.locals.voiceoverAssets.delete(voiceId);
    fs.rmSync(dir,{recursive:true,force:true});
  }
});


test('Team Workspace and developer APIs require an email account and workspace database', async () => {
  const team=await call('/api/team',{headers:auth()});
  assert.equal(team.status,403);
  assert.match((await team.json()).error,/email account/i);

  const invite=await call('/api/team/invites',{
    method:'POST',
    headers:auth({'Content-Type':'application/json'}),
    body:JSON.stringify({email:'person@example.com',role:'editor'})
  });
  assert.equal(invite.status,403);

  const apiKeys=await call('/api/developer/keys',{headers:auth()});
  assert.equal(apiKeys.status,403);
});

test('REST API and MCP endpoints reject requests without a scoped API key', async () => {
  const rest=await call('/api/v1/jobs');
  assert.equal(rest.status,401);
  const mcp=await call('/mcp',{
    method:'POST',
    headers:{'Content-Type':'application/json','Accept':'application/json, text/event-stream','MCP-Protocol-Version':'2026-07-28','Mcp-Method':'tools/list'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})
  });
  assert.equal(mcp.status,401);
});


test('AI Producer and AI B-roll planning are available in AI Studio', async () => {
  const [scriptResponse, styleResponse] = await Promise.all([
    call('/viceclips-ai.js'),
    call('/viceclips-ai.css')
  ]);
  assert.equal(scriptResponse.status,200);
  assert.equal(styleResponse.status,200);
  const script=await scriptResponse.text();
  const style=await styleResponse.text();
  assert.match(script,/vcAiProducer/);
  assert.match(script,/obtainProducerTranscript/);
  assert.match(script,/obtainProducerHighlights/);
  assert.match(script,/renderProducerSuggestion/);
  assert.match(script,/api\/ai-broll\/suggestions/);
  assert.match(script,/vcAiSuggestBroll/);
  assert.match(style,/vc-ai-producer-results/);
  assert.match(style,/vc-ai-broll-suggestions/);
});

test('AI B-roll planning gives a clear setup response when Groq is not configured', async () => {
  const previousSpecific=process.env.VICECLIPS_GROQ_API_KEY;
  const previousGeneric=process.env.GROQ_API_KEY;
  delete process.env.VICECLIPS_GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  try {
    const response=await call('/api/ai-broll/suggestions',{
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({transcriptionId:'missing',start:0,end:30})
    });
    assert.equal(response.status,503);
    assert.match((await response.json()).error,/VICECLIPS_GROQ_API_KEY/);
  } finally {
    if(previousSpecific===undefined)delete process.env.VICECLIPS_GROQ_API_KEY;
    else process.env.VICECLIPS_GROQ_API_KEY=previousSpecific;
    if(previousGeneric===undefined)delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY=previousGeneric;
  }
});

test('persistent Social Scheduler is restricted to a signed-in personal workspace', async () => {
  const [list, create] = await Promise.all([
    call('/api/calendar/posts',{headers:auth()}),
    call('/api/calendar/posts',{
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({platform:'TikTok',caption:'Test scheduled caption',scheduledAt:new Date(Date.now()+3600000).toISOString()})
    })
  ]);
  assert.equal(list.status,403);
  assert.equal(create.status,403);
  assert.match((await list.json()).error,/personal workspace/);
});


test('AI Video Dubbing endpoint reports a clear configuration error without Groq', async () => {
  const previousGroq = process.env.VICECLIPS_GROQ_API_KEY;
  const previousGeneric = process.env.GROQ_API_KEY;
  delete process.env.VICECLIPS_GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  try {
    const response = await call('/api/dubbing', {
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({transcriptionId:'missing-transcript',start:0,end:20,language:'en',voice:'hannah'})
    });
    assert.equal(response.status,503);
    assert.match((await response.json()).error,/AI dubbing is not configured/);
  } finally {
    if (previousGroq === undefined) delete process.env.VICECLIPS_GROQ_API_KEY;
    else process.env.VICECLIPS_GROQ_API_KEY = previousGroq;
    if (previousGeneric === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = previousGeneric;
  }
});

test('AI Studio exposes timed video dubbing and browser WAV assembly', async () => {
  const script = await (await call('/viceclips-ai.js')).text();
  assert.match(script,/vcAiGenerateDub/);
  assert.match(script,/assembleDubbedTrack/);
  assert.match(script,/OfflineAudioContext/);
  assert.match(script,/\/api\/dubbing/);
});


test('clip jobs retain the selected thumbnail frame for the Windows worker', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'viceclips-thumbnail-settings-'));
  const sourceId='thumbnail-source-'+crypto.randomUUID();
  app.locals.jobs.set(sourceId,{
    id:sourceId,status:'completed',filePath:path.join(dir,'source.mp4'),
    filename:'source.mp4',duration:60,audioOnly:false,workspaceId:'legacy-shared'
  });
  try {
    const response=await call('/api/clip',{
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({
        sourceId,start:0,end:30,aspectRatio:'9:16',
        thumbnailText:'BEST MOMENT',
        thumbnailTime:12.5,
        thumbnailStyle:'gaming',
      })
    });
    assert.equal(response.status,202,await response.clone().text());
    const data=await response.json();
    const clip=app.locals.clips.get(data.id);
    assert.equal(clip.thumbnailText,'BEST MOMENT');
    assert.equal(clip.thumbnailTime,12.5);
    assert.equal(clip.thumbnailStyle,'gaming');
    await fs.promises.rm(clip.dir,{recursive:true,force:true});
    app.locals.clips.delete(data.id);
  } finally {
    app.locals.jobs.delete(sourceId);
    await fs.promises.rm(dir,{recursive:true,force:true});
  }
});


test('AI Studio timeline overview maps main video, captions, B-roll and voice tracks', async () => {
  const script=await (await call('/viceclips-ai.js')).text();
  const style=await (await call('/viceclips-ai.css')).text();
  assert.match(script,/vcAiTimelineMain/);
  assert.match(script,/vcAiTimelineCaptions/);
  assert.match(script,/vcAiTimelineBroll/);
  assert.match(script,/vcAiTimelineVoice/);
  assert.match(script,/updateTimeline\(\)/);
  assert.match(script,/vcAiTimelinePlayhead/);
  assert.match(style,/vc-ai-track-segment/);
  assert.match(style,/vc-ai-timeline-playhead/);
});


test('Clip Studio B-roll and voice timeline blocks can be dragged and inline scripts parse', async () => {
  const [htmlResponse,styleResponse]=await Promise.all([call('/'),call('/viceclips-extras.css')]);
  assert.equal(htmlResponse.status,200);
  assert.equal(styleResponse.status,200);
  const html=await htmlResponse.text();
  const style=await styleResponse.text();
  const inlineScripts=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(match=>match[1]).filter(source=>source.trim());
  assert.ok(inlineScripts.length>0,'the editor page should include its application script');
  inlineScripts.forEach((source,index)=>{
    assert.doesNotThrow(()=>new vm.Script(source,{filename:'viceclips-inline-'+index+'.js'}));
  });
  assert.match(html,/enableTimelineTrackDrag\('timelineBrollBlock','editorBrollAt','broll'\)/);
  assert.match(html,/enableTimelineTrackDrag\('timelineVoiceBlock','editorVoiceAt','voice'\)/);
  assert.match(html,/Drag the trim handles · Move B-roll and voice tracks/);
  assert.match(style,/\.vc-timeline-block\{[^}]*pointer-events:auto/);
  assert.match(style,/\.vc-timeline-block:active\{cursor:grabbing\}/);
});


test('dubbing assets retain their type and are routed to the ducked dubbing mix', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'viceclips-dubbing-asset-test-'));
  const sourceId='dubbing-source-'+crypto.randomUUID();
  app.locals.jobs.set(sourceId,{
    id:sourceId,status:'completed',filePath:path.join(dir,'source.mp4'),
    filename:'source.mp4',duration:60,audioOnly:false,workspaceId:'legacy-shared'
  });
  const dataBytes=960000;
  const wav=Buffer.alloc(44+dataBytes);
  wav.write('RIFF',0,'ascii');
  wav.writeUInt32LE(36+dataBytes,4);
  wav.write('WAVE',8,'ascii');
  wav.write('fmt ',12,'ascii');
  wav.writeUInt32LE(16,16);
  wav.writeUInt16LE(1,20);
  wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(48000,24);
  wav.writeUInt32LE(96000,28);
  wav.writeUInt16LE(2,32);
  wav.writeUInt16LE(16,34);
  wav.write('data',36,'ascii');
  wav.writeUInt32LE(dataBytes,40);
  try{
    const assetResponse=await call('/api/voiceover-assets',{
      method:'POST',
      headers:auth({'Content-Type':'audio/wav','X-ViceClips-Filename':'dubbed-track.wav','X-ViceClips-Asset-Type':'dubbing'}),
      body:wav
    });
    assert.equal(assetResponse.status,201,await assetResponse.clone().text());
    const assetInfo=await assetResponse.json();
    const asset=app.locals.voiceoverAssets.get(assetInfo.id);
    assert.equal(asset.assetType,'dubbing');
    assert.equal(asset.durationSeconds,10);

    const clipResponse=await call('/api/clip',{
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({
        sourceId,start:0,end:10,aspectRatio:'9:16',
        voiceoverAssetId:asset.id,voiceoverAt:0,voiceoverVolume:1
      })
    });
    assert.equal(clipResponse.status,202,await clipResponse.clone().text());
    const clipInfo=await clipResponse.json();
    const clip=app.locals.clips.get(clipInfo.id);
    assert.equal(clip.voiceoverMode,'dubbing');
    assert.equal(clip.voiceoverAssetId,asset.id);
    await fs.promises.rm(clip.dir,{recursive:true,force:true});
    app.locals.clips.delete(clip.id);
    await fs.promises.rm(asset.dir,{recursive:true,force:true});
    app.locals.voiceoverAssets.delete(asset.id);
  }finally{
    app.locals.jobs.delete(sourceId);
    await fs.promises.rm(dir,{recursive:true,force:true});
  }
});

test('Windows worker ducks the source soundtrack under dubbing speech', async () => {
  const worker=await fs.promises.readFile(path.join(root,'public','Start-ViceClips-Worker.ps1'),'utf8');
  assert.match(worker,/voiceoverMode -eq 'dubbing'/);
  assert.match(worker, /sidechaincompress=threshold=0\.035:ratio=8:attack=18:release=280/);
  const script=await (await call('/viceclips-ai.js')).text();
  assert.match(script,/X-ViceClips-Asset-Type/);
  assert.match(script,/uploadVoiceoverAsset\(wav,filename,'dubbing'\)/);
});


test('AI calendar planning reports missing provider configuration clearly', async () => {
  const previousSpecific=process.env.VICECLIPS_GROQ_API_KEY;
  const previousGeneric=process.env.GROQ_API_KEY;
  delete process.env.VICECLIPS_GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  try {
    const response=await call('/api/social/calendar-plan',{
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({
        campaign:'Gaming clips for short-form creator audiences',
        count:7,platforms:['TikTok'],startAt:new Date(Date.now()+86400000).toISOString(),cadenceDays:1
      })
    });
    assert.equal(response.status,503);
    assert.match((await response.json()).error,/VICECLIPS_GROQ_API_KEY/);
  } finally {
    if(previousSpecific===undefined)delete process.env.VICECLIPS_GROQ_API_KEY;
    else process.env.VICECLIPS_GROQ_API_KEY=previousSpecific;
    if(previousGeneric===undefined)delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY=previousGeneric;
  }
});

test('batch calendar save rejects invite-code sessions without a personal workspace', async () => {
  const response=await call('/api/calendar/posts/batch',{
    method:'POST',
    headers:auth({'Content-Type':'application/json'}),
    body:JSON.stringify({posts:[{
      platform:'TikTok',caption:'A test post',scheduledAt:new Date(Date.now()+86400000).toISOString()
    }]})
  });
  assert.equal(response.status,403);
  assert.match((await response.json()).error,/personal workspace/);
});

test('Social Studio exposes the AI 7/14/30-day calendar builder', async () => {
  const [scriptResponse,styleResponse]=await Promise.all([
    call('/viceclips-extras.js'),
    call('/viceclips-extras.css')
  ]);
  assert.equal(scriptResponse.status,200);
  assert.equal(styleResponse.status,200);
  const script=await scriptResponse.text();
  const style=await styleResponse.text();
  assert.match(script,/vcCalendarGeneratePlan/);
  assert.match(script,/vcCalendarPlanCount/);
  assert.match(script,/data-calendar-platform/);
  assert.ok(script.includes('/api/social/calendar-plan'));
  assert.ok(script.includes('/api/calendar/posts/batch'));
  assert.match(style,/vc-calendar-plan-preview/);
});

test('thumbnail style is validated and stored on the clip render job', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'viceclips-thumbnail-style-'));
  const sourceId='thumbnail-style-source-'+crypto.randomUUID();
  app.locals.jobs.set(sourceId,{
    id:sourceId,status:'completed',filePath:path.join(dir,'source.mp4'),
    filename:'source.mp4',duration:60,audioOnly:false,workspaceId:'legacy-shared'
  });
  try{
    const invalid=await call('/api/clip',{
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({sourceId,start:0,end:30,aspectRatio:'9:16',thumbnailStyle:'not-a-style'})
    });
    assert.equal(invalid.status,400);
    const response=await call('/api/clip',{
      method:'POST',
      headers:auth({'Content-Type':'application/json'}),
      body:JSON.stringify({sourceId,start:0,end:30,aspectRatio:'9:16',thumbnailText:'CLUTCH',thumbnailStyle:'neon'})
    });
    assert.equal(response.status,202,await response.clone().text());
    const job=await response.json();
    const clip=app.locals.clips.get(job.id);
    assert.equal(clip.thumbnailStyle,'neon');
    await fs.promises.rm(clip.dir,{recursive:true,force:true});
    app.locals.clips.delete(job.id);
  }finally{
    app.locals.jobs.delete(sourceId);
    await fs.promises.rm(dir,{recursive:true,force:true});
  }
});


test('Clip Studio exposes keyboard-accessible trim handles and direct track dragging', async () => {
  const html=await (await call('/')).text();
  const style=await (await call('/viceclips-extras.css')).text();
  assert.ok(html.includes('id="timelineInHandle"'));
  assert.ok(html.includes('id="timelineOutHandle"'));
  assert.ok(html.includes("enableTrimHandle('timelineInHandle','in')"));
  assert.ok(html.includes("enableTrimHandle('timelineOutHandle','out')"));
  assert.ok(html.includes("enableTimelineTrackDrag('timelineBrollBlock','editorBrollAt','broll')"));
  assert.ok(html.includes("enableTimelineTrackDrag('timelineVoiceBlock','editorVoiceAt','voice')"));
  assert.ok(style.includes('.timeline-trim-handle{'));
  assert.ok(style.includes('touch-action:none'));
  assert.ok(style.includes('.timeline-trim-handle:focus-visible'));
});
