'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PIPED_FALLBACK_BASES,
  isPipedApiHost,
  parsePipedInstances,
  choosePipedMuxedStream,
  choosePipedSplitStreams,
  streamExtension,
  safeVideoFilename
} = require('../piped-downloader');

test('Piped instance parser accepts only HTTPS API hosts in table rows', () => {
  const markdown = [
    'Instance Name | Instance API URL | Location',
    '--- | --- | ---',
    'official | https://pipedapi.kavin.rocks | 🇺🇸',
    'backup | https://piped-api.privacy.com.de | 🇩🇪',
    'other | http://pipedapi.invalid | 🇫🇮',
    'bad | https://example.com | 🇺🇸',
    'badge | ![](https://pipedapi.kavin.rocks/registered/badge) |'
  ].join('\n');
  assert.deepEqual(parsePipedInstances(markdown), [
    'https://pipedapi.kavin.rocks',
    'https://piped-api.privacy.com.de'
  ]);
  assert.equal(isPipedApiHost('pipedapi.adminforge.de'), true);
  assert.equal(isPipedApiHost('api.piped.yt'), true);
  assert.equal(isPipedApiHost('127.0.0.1'), false);
});

test('Piped fallback list contains documented HTTPS public API origins', () => {
  assert.ok(PIPED_FALLBACK_BASES.length >= 5);
  for (const base of PIPED_FALLBACK_BASES) {
    assert.equal(new URL(base).protocol, 'https:');
    assert.equal(isPipedApiHost(new URL(base).hostname), true);
  }
});

test('Piped stream selector prefers a muxed stream under the requested quality cap', () => {
  const data = {videoStreams:[
    {url:'https://cdn.example/1080.mp4',mimeType:'video/mp4',videoOnly:false,height:1080,quality:'1080p'},
    {url:'https://cdn.example/720.mp4',mimeType:'video/mp4',videoOnly:false,height:720,quality:'720p'},
    {url:'https://cdn.example/2160.mp4',mimeType:'video/mp4',videoOnly:false,height:2160,quality:'2160p'}
  ]};
  const selected = choosePipedMuxedStream(data,{format:'mp4',quality:'720'});
  assert.equal(selected.height,720);
  assert.equal(choosePipedMuxedStream(data,{format:'mp4',quality:'best'}).height,2160);
});

test('Piped stream selector can pair separate video and audio streams', () => {
  const data = {
    videoStreams:[
      {url:'https://cdn.example/v1080.mp4',mimeType:'video/mp4',videoOnly:true,height:1080},
      {url:'https://cdn.example/v720.mp4',mimeType:'video/mp4',videoOnly:true,height:720}
    ],
    audioStreams:[
      {url:'https://cdn.example/a-low.m4a',mimeType:'audio/mp4',bitrate:64000},
      {url:'https://cdn.example/a-high.m4a',mimeType:'audio/mp4',bitrate:128000}
    ]
  };
  const selected = choosePipedSplitStreams(data,{format:'mp4',quality:'720'});
  assert.equal(selected.video.height,720);
  assert.equal(selected.audio.bitrate,128000);
});

test('Piped stream names are filesystem-safe and retain the requested container', () => {
  assert.equal(safeVideoFilename('A title/with path bits', 'abc-123', 'mp4'), 'A-title-with-path-bits-abc-123.mp4');
  assert.equal(streamExtension({mimeType:'video/webm'},'mp4'),'webm');
});
