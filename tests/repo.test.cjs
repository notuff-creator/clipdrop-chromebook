const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');

const root = path.join(__dirname, '..');
const TOKEN = 'viceclips-test-token-0123456789abcdef0123456789abcdef';
process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN = TOKEN;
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

test('health endpoint confirms service identity', async () => {
  const response = await call('/api/health');
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.service, 'ViceClips');
});

test('download endpoints reject requests without the private token', async () => {
  const response = await call('/api/download', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({url:'https://youtube.com/watch?v=abc',rightsConfirmed:true})
  });
  assert.equal(response.status, 401);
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

test('YouTube uses the Tyrrrz bridge while TikTok remains on yt-dlp', () => {
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.ok(source.includes('function startTyrrrzYoutubeJob(job)'));
  assert.ok(source.includes('function startYtDlpJob(job)'));
  assert.ok(source.includes('if (isYouTubeUrl(job.url) && !job.audioOnly)'));
  assert.ok(source.includes("'tiktok.com'"));
  const health = source.slice(source.indexOf("app.get('/api/health'"), source.indexOf("app.get('/api/config'"));
  assert.ok(health.includes('youtubeDownloader:'));
  assert.ok(health.includes('ytdlp:'));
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
  assert.match(html, /class="glass-panel source-panel"/);
  assert.match(html, /class="glass-panel preview-panel"/);
  assert.match(html, /class="glass-panel details-panel"/);
  assert.match(html, /ViceClips Mini Editor/);
  assert.match(html, /id="videoScrubber"/);
  assert.match(html, /id="clipStart"/);
  assert.match(html, /id="clipEnd"/);
  assert.match(html, /id="clipPreview"/);
  assert.match(html, /id="mediaUrl"/);
  assert.match(html, /id="queueList"/);
  assert.match(html, /id="clipDownload"/);
  assert.match(html, /id="view-studio" class="view active"|class="view active" id="view-studio"/);
  assert.doesNotMatch(html, /id="view-import"/);
  const ids = [...html.matchAll(/\bid=["']([^"']+)["']/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'HTML element IDs must be unique');
  const script = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(script, 'main application script exists');
  assert.doesNotThrow(() => new vm.Script(script[1]), 'studio interaction script parses');
});
