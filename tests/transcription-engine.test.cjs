'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeTranscriptWords,
  buildTimedTranscript,
  validateAiSuggestions,
  buildAssCaptions,
  assTime
} = require('../transcription-engine');

test('normalizes word timestamps and applies a chunk offset', () => {
  const words = normalizeTranscriptWords({words:[
    {word:'hello',start:0.1,end:0.4},
    {word:'bad',start:2,end:1},
    {word:'world!',start:0.5,end:0.9}
  ]}, 180);
  assert.deepEqual(words, [
    {word:'hello',start:180.1,end:180.4},
    {word:'world!',start:180.5,end:180.9}
  ]);
});

test('groups timed words into readable transcript sentences', () => {
  const groups = buildTimedTranscript([
    {word:'This',start:0,end:.2},{word:'is',start:.2,end:.3},
    {word:'great!',start:.3,end:.8},{word:'Next',start:1,end:1.2},
    {word:'sentence.',start:1.2,end:1.8}
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].text, 'This is great!');
  assert.equal(groups[1].start, 1);
});

test('validates and removes overlapping AI highlight candidates', () => {
  const items = validateAiSuggestions({suggestions:[
    {start_seconds:10,end_seconds:42,score:94,title:'Big moment'},
    {start_seconds:15,end_seconds:47,score:88,title:'Overlapping moment'},
    {start_seconds:110,end_seconds:145,score:81,title:'Later moment'},
    {start_seconds:-50,end_seconds:900,score:80,title:'Out of range'}
  ]}, 200, 3, 30);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'Big moment');
  assert.equal(items[1].title, 'Later moment');
  assert.ok(items.every(x => x.start >= 0 && x.end <= 200 && x.duration <= 90));
});

test('builds styled ASS captions relative to a selected clip', () => {
  const ass = buildAssCaptions([
    {word:'hello',start:5,end:5.3},
    {word:'there',start:5.3,end:5.8},
    {word:'outside',start:20,end:21}
  ], {clipStart:5,clipEnd:12,style:'karaoke'});
  assert.match(ass, /Style: Default,Arial,54/);
  assert.match(ass, /Dialogue: 0,0:00:00.00/);
  assert.match(ass, /\\kf30/);
  assert.doesNotMatch(ass, /outside/);
});

test('formats subtitle timestamps as ASS time', () => {
  assert.equal(assTime(65.23), '0:01:05.23');
});


test('builds branded ASS caption presets for gaming, podcasts and neon styles', () => {
  const words = [{word:'Test',start:0,end:.4}];
  const gaming = buildAssCaptions(words,{clipStart:0,clipEnd:2,style:'gaming'});
  const podcast = buildAssCaptions(words,{clipStart:0,clipEnd:2,style:'podcast'});
  const neon = buildAssCaptions(words,{clipStart:0,clipEnd:2,style:'neon'});
  assert.match(gaming,/Style: Default,Arial Black,62/);
  assert.match(podcast,/Style: Default,Arial,44/);
  assert.match(neon,/Style: Default,Arial Black,56/);
  assert.match(gaming,/Dialogue:/);
});


test('uses the selected approved caption font in ASS output', () => {
  const ass = buildAssCaptions([
    {word:'Brand',start:0,end:.4},
    {word:'type!',start:.4,end:.9}
  ], {clipStart:0,clipEnd:3,style:'gaming',fontFamily:'Impact'});
  assert.match(ass,/Style: Default,Impact,62/);
});

test('caption font selection rejects unapproved font names and falls back to the preset', () => {
  const ass = buildAssCaptions([
    {word:'Brand',start:0,end:.4}
  ], {clipStart:0,clipEnd:3,style:'podcast',fontFamily:'Comic Sans<script>'});
  assert.match(ass,/Style: Default,Arial,44/);
  assert.doesNotMatch(ass,/Comic Sans/);
});
