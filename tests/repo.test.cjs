const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
test('ViceClips app branding replaces ClipDrop branding', () => {
  const html = fs.readFileSync(path.join(root,'public/index.html'),'utf8');
  assert.match(html,/ViceClips/);
  assert.doesNotMatch(html,/ClipDrop/);
});
test('private downloader requires rights attestation and token', () => {
  const server = fs.readFileSync(path.join(root,'server.js'),'utf8');
  assert.match(server,/rightsConfirmed !== true/);
  assert.match(server,/X-ViceClips-Private-Token/);
});
test('clip studio exposes vertical FFmpeg rendering', () => {
  const server = fs.readFileSync(path.join(root,'server.js'),'utf8');
  assert.match(server,/scale=1080:1920/);
  assert.match(server,/app\\.post\\('\\/api\\/clip'/);
});
test('ChromeOS PWA manifest and offline shell use ViceClips names', () => {
  const manifest = fs.readFileSync(path.join(root,'public/manifest.webmanifest'),'utf8');
  const sw = fs.readFileSync(path.join(root,'public/service-worker.js'),'utf8');
  assert.match(manifest,/ViceClips/);
  assert.match(sw,/viceclips-private-v1/);
});
