'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFcpxml, mediaReference, seconds } = require('../project-xml');

test('creates a valid FCPXML timeline for the main source trim', () => {
  const xml = buildFcpxml(
    { id:'clip-1',filename:'ViceClips.mp4',start:12.5,end:42.5,duration:30,aspectRatio:'9:16' },
    { filename:'my-video.mp4',duration:120 }
  );
  assert.match(xml,/<fcpxml version="1.10">/);
  assert.match(xml,/FFVideoFormat1080x1920p30/);
  assert.match(xml,/name="my-video.mp4"/);
  assert.match(xml,/start="12.5s" duration="30s"/);
  assert.match(xml,/ViceClips_Relink/);
});

test('adds connected B-roll and voiceover edit lanes', () => {
  const xml = buildFcpxml(
    {
      filename:'clip.mp4',start:10,end:40,duration:30,aspectRatio:'1:1',
      brollSourceId:'broll-1',brollSourceStart:5,brollAt:4,brollDuration:8,
      voiceoverAssetId:'voice-1',voiceoverAt:2
    },
    {filename:'source.mp4',duration:80},
    {filename:'broll.mp4'},
    {filename:'voice.wav'}
  );
  assert.match(xml,/FFVideoFormat1080x1080p30/);
  assert.match(xml,/lane="1" offset="4s" start="5s" duration="8s"/);
  assert.match(xml,/lane="-1" offset="2s"/);
  assert.match(xml,/broll.mp4/);
  assert.match(xml,/voice.wav/);
});

test('escapes XML values and creates portable relink references', () => {
  const xml = buildFcpxml(
    {filename:'A & B.mp4',start:0,end:10,duration:10,aspectRatio:'16:9'},
    {filename:'A & B.mp4'}
  );
  assert.ok(xml.includes('A &amp; B.mp4'));
  assert.equal(mediaReference('hello world.mp4'),'file:///ViceClips_Relink/hello%20world.mp4');
  assert.equal(seconds(2.5),'2.5s');
  assert.throws(()=>seconds(-1),/invalid time/);
});
