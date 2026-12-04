'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  buildYtDlpArgs,
  cleanError,
  createProgressParser,
  readFinalPath
} = require('../grab-downloader');

function videoJob(overrides = {}) {
  return {
    id: 'job-123',
    dir: '/tmp/viceclips-jobs/job-123',
    url: 'https://www.youtube.com/watch?v=example',
    audioOnly: false,
    quality: '1080',
    format: 'mp4',
    options: { embedThumbnail: true, embedMetadata: true },
    ...overrides
  };
}

test('YouTube bot-check failures are reported as a hosting restriction without asking for account cookies', () => {
  const message = cleanError('ERROR: [youtube] YE7VzlLtp-4: Sign in to confirm you’re not a bot. This helps protect our community. Use --cookies-from-browser or --cookies for the authentication.');
  assert.match(message, /hosting server/i);
  assert.match(message, /not a URL error/i);
  assert.match(message, /does not collect or use Google account cookies/i);
  assert.doesNotMatch(message, /--cookies-from-browser|cookies\.txt/i);
  const humanChallenge = cleanError('ERROR: [youtube] YE7VzlLtp-4: Sign in to confirm you\'re human. This helps protect our community from bots.');
  assert.match(humanChallenge, /hosting server/i);
  assert.match(humanChallenge, /does not collect or use Google account cookies/i);
});

test('rate-limit failures advise waiting rather than repeated retries', () => {
  const message = cleanError('ERROR: [youtube] HTTP Error 429: Too Many Requests');
  assert.match(message, /rate-limiting this server/i);
  assert.match(message, /Wait before retrying/i);
});


test('video command uses Grab-style progress reporting and reliable final path output', () => {
  const pathFile = path.join(videoJob().dir, '.viceclips-final-path');
  const args = buildYtDlpArgs(videoJob(), {
    pathFile,
    denoPath: '/opt/viceclips-tools/deno'
  });

  assert.ok(args.includes('--force-ipv4'));
  assert.ok(args.includes('--verbose'));
  const extractorArgs = args.filter((value, index) => args[index - 1] === '--extractor-args');
  assert.ok(extractorArgs.includes('youtube:player_client=default;fetch_pot=always'));
  assert.ok(extractorArgs.includes('youtubepot-bgutilscript:server_home=/opt/bgutil-ytdlp-pot-provider/server'));
  assert.ok(args.includes('--progress-template'));
  assert.match(args[args.indexOf('--progress-template') + 1], /^download:VICECLIPS_PROGRESS /);
  assert.deepEqual(args.slice(args.indexOf('--print-to-file'), args.indexOf('--print-to-file') + 3),
    ['--print-to-file', 'after_move:filepath', pathFile]);
  assert.deepEqual(args.slice(args.indexOf('-S'), args.indexOf('-S') + 2),
    ['-S', 'res,vcodec:h264,acodec:aac,ext:mp4:m4a']);
  assert.deepEqual(args.slice(args.indexOf('--remux-video'), args.indexOf('--remux-video') + 2),
    ['--remux-video', 'mp4']);
  assert.ok(args.includes('--fragment-retries'));
  assert.deepEqual(args.slice(args.indexOf('-f'), args.indexOf('-f') + 2), ['-f', 'bestvideo[height<=1080]+bestaudio/best[height<=1080]']);
  assert.ok(args.includes('10'));
  assert.ok(args.includes('deno:/opt/viceclips-tools/deno'));
  assert.equal(args[args.length - 1], videoJob().url);
});

test('audio command uses Grab-style extraction and selectable bitrate', () => {
  const args = buildYtDlpArgs(videoJob({
    audioOnly: true,
    format: 'mp3',
    audioQuality: '192'
  }), {
    pathFile: '/tmp/viceclips-jobs/job-123/.viceclips-final-path',
    denoPath: '/opt/viceclips-tools/deno'
  });

  assert.ok(args.includes('-x'));
  assert.ok(args.includes('--audio-format'));
  assert.ok(args.includes('mp3'));
  assert.deepEqual(args.slice(args.indexOf('--audio-quality'), args.indexOf('--audio-quality') + 2),
    ['--audio-quality', '192K']);
  assert.ok(args.includes('--embed-thumbnail'));
});

test('progress parser combines video and audio progress like Grab', () => {
  const job = { progress: 0 };
  const parser = createProgressParser(job);
  parser.parse('[info] Downloading 2 format(s): 137+140');
  parser.parse('[download] Destination: video.f137.mp4');
  parser.parse('VICECLIPS_PROGRESS 850|1000|1000|1048576|2');
  assert.equal(job.stage, 'Downloading video');
  assert.ok(Math.abs(job.progress - 72.25) < 1e-9);
  assert.equal(job.speedBytesPerSecond, 1048576);
  assert.equal(job.etaSeconds, 2);

  parser.parse('[download] Destination: audio.f140.m4a');
  parser.parse('VICECLIPS_PROGRESS 50|100|100|262144|1');
  assert.equal(job.stage, 'Downloading audio');
  assert.ok(Math.abs(job.progress - 92.5) < 1e-9);

  parser.parse('[Merger] Merging formats into "final.mp4"');
  assert.equal(job.stage, 'Merging video and audio');
  assert.equal(job.progress, 99);
});

test('final output path reader accepts files inside the job folder only', () => {
  const dir = '/tmp/viceclips-jobs/job-123';
  assert.equal(
    readFinalPath(path.join(dir, 'finished.mp4') + '\n', dir),
    path.join(dir, 'finished.mp4')
  );
  assert.equal(readFinalPath('../../etc/passwd\n', dir), null);
  assert.equal(readFinalPath('', dir), null);
});

test('subtitle language input is validated before it reaches yt-dlp', () => {
  assert.throws(() => buildYtDlpArgs(videoJob({
    options: { writeSubtitles: true, subtitleLanguages: 'en.* --exec evil' }
  }), {
    pathFile: '/tmp/viceclips-jobs/job-123/path.txt',
    denoPath: '/opt/viceclips-tools/deno'
  }), /Subtitle language selection is invalid/);
});


test('4K and 1440p quality profiles are available for video downloads', () => {
  for (const [quality, maxHeight] of [['2160', '2160'], ['1440', '1440']]) {
    const args = buildYtDlpArgs(videoJob({ quality }), {
      pathFile: '/tmp/viceclips-jobs/job-123/path.txt',
      denoPath: '/opt/viceclips-tools/deno'
    });
    assert.ok(args.includes('bestvideo[height<=' + maxHeight + ']+bestaudio/best[height<=' + maxHeight + ']'));
  }
});
