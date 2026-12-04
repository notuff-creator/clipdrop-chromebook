'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  INVIDIOUS_FALLBACK_BASES,
  parseInvidiousInstances,
  chooseInvidiousMuxedStream,
  chooseInvidiousSplitStreams
} = require('../invidious-downloader');

test('Invidious parser accepts only HTTPS public-domain instance links', () => {
  const markdown = [
    '## List of public Invidious Instances',
    '* [inv.nadeko.net](https://inv.nadeko.net) 🇨🇱',
    '* [invidious.nerdvpn.de](https://invidious.nerdvpn.de)',
    '* [yt.chocolatemoo53.com](https://yt.chocolatemoo53.com)',
    '* [bad](http://invidious.invalid)',
    '* [bad](https://example.com)',
    '* [onion](http://abc.onion)',
    '* [bad port](https://inv.nadeko.net:8443)',
    '### Tor Onion Services',
    '* [inv.example.onion](http://inv.example.onion)'
  ].join('\n');
  assert.deepEqual(parseInvidiousInstances(markdown), [
    'https://inv.nadeko.net',
    'https://invidious.nerdvpn.de',
    'https://yt.chocolatemoo53.com'
  ]);
});

test('Invidious fallback list contains the documented HTTPS instances', () => {
  assert.ok(INVIDIOUS_FALLBACK_BASES.length >= 3);
  for (const base of INVIDIOUS_FALLBACK_BASES) assert.equal(new URL(base).protocol, 'https:');
});

test('Invidious selects a muxed stream within the quality cap', () => {
  const data = {formatStreams:[
    {url:'https://inv.example/v360',type:'video/mp4',container:'mp4',qualityLabel:'360p'},
    {url:'https://inv.example/v720',type:'video/mp4',container:'mp4',qualityLabel:'720p'},
    {url:'https://inv.example/v1080',type:'video/mp4',container:'mp4',qualityLabel:'1080p'}
  ]};
  assert.equal(chooseInvidiousMuxedStream(data,{format:'mp4',quality:'720'}).qualityLabel,'720p');
  assert.equal(chooseInvidiousMuxedStream(data,{format:'mp4',quality:'best'}).qualityLabel,'1080p');
});

test('Invidious selects separate proxied video and audio formats', () => {
  const data = {adaptiveFormats:[
    {url:'https://inv.example/v720',type:'video/mp4; codecs="avc1"',container:'mp4',resolution:'720p',bitrate:'900000'},
    {url:'https://inv.example/v1080',type:'video/mp4; codecs="avc1"',container:'mp4',resolution:'1080p',bitrate:'1600000'},
    {url:'https://inv.example/a64',type:'audio/mp4; codecs="mp4a"',container:'m4a',bitrate:'64000'},
    {url:'https://inv.example/a128',type:'audio/mp4; codecs="mp4a"',container:'m4a',bitrate:'128000'}
  ]};
  const selected=chooseInvidiousSplitStreams(data,{format:'mp4',quality:'720'});
  assert.equal(selected.video.resolution,'720p');
  assert.equal(selected.audio.bitrate,'128000');
});
