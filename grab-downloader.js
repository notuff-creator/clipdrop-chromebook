'use strict';

const path = require('node:path');

const QUALITY = Object.freeze({
  best: 'bestvideo*+bestaudio/best',
  '2160': 'bestvideo[height<=2160]+bestaudio/best[height<=2160]',
  '1440': 'bestvideo[height<=1440]+bestaudio/best[height<=1440]',
  '1080': 'bestvideo[height<=1080]+bestaudio/best[height<=1080]',
  '720': 'bestvideo[height<=720]+bestaudio/best[height<=720]',
  '480': 'bestvideo[height<=480]+bestaudio/best[height<=480]',
  '360': 'bestvideo[height<=360]+bestaudio/best[height<=360]'
});

const SORT_BY_FORMAT = Object.freeze({
  mp4: 'res,vcodec:h264,acodec:aac,ext:mp4:m4a',
  webm: 'res,vcodec:vp9,acodec:opus,ext:webm',
  mkv: 'res,vcodec,acodec'
});

const POSTPROCESS_STAGES = Object.freeze({
  Merger: 'Merging video and audio',
  ExtractAudio: 'Converting audio',
  VideoConvertor: 'Converting video',
  VideoRemuxer: 'Finalizing video format',
  EmbedThumbnail: 'Embedding thumbnail',
  Metadata: 'Adding metadata',
  EmbedSubtitle: 'Embedding subtitles',
  SponsorBlock: 'Processing sponsor segments',
  ModifyChapters: 'Updating chapters',
  FixupM3u8: 'Fixing media container',
  FixupM4a: 'Fixing audio container',
  FixupTimestamp: 'Fixing timestamps',
  FixupDuplicateMoov: 'Fixing MP4 metadata',
  ThumbnailsConvertor: 'Converting thumbnail',
  SubtitlesConvertor: 'Converting subtitles',
  FFmpegConcat: 'Joining media parts'
});

function numeric(value) {
  if (value === undefined || value === null || value === '' || value === 'NA') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function cleanError(value) {
  const lines = String(value || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const errorLine = lines.filter(line => line.startsWith('ERROR:')).pop();
  let result = errorLine || lines[lines.length - 1] || 'yt-dlp stopped without an error message.';
  result = result.replace(/^ERROR:\s*/, '');
  result = result.replace(/^\[[\w:]+\]\s*[\w-]+:\s*/, '');

  if (/LOGIN_REQUIRED|sign in to confirm.{0,80}not a bot/i.test(result)) {
    return 'YouTube rejected requests from this hosting server with its anti-bot sign-in check. The video URL may be valid; this is a server access restriction, not a URL error. ViceClips does not collect or use Google account cookies. Try again later or import a video file from a source that permits server downloads.';
  }
  if (/HTTP Error 429|Too Many Requests/i.test(result)) {
    return 'The source is temporarily rate-limiting this server. Wait before retrying; repeated requests may extend the restriction.';
  }
  if (/Use --cookies-from-browser or --cookies for the authentication\./i.test(result)) {
    return 'This source requires an authenticated session. ViceClips does not collect or store personal account cookies.';
  }
  return result.slice(0, 360);
}

function buildYtDlpArgs(job, options = {}) {
  if (!job || !job.dir || !job.url || !job.format) {
    throw new TypeError('A download job with dir, url and format is required.');
  }
  if (!options.pathFile || !options.denoPath) {
    throw new TypeError('The final-path file and Deno runtime path are required.');
  }

  const args = [
    '--no-playlist',
    '--force-ipv4',
    '--newline',
    '--progress',
    '--no-warnings',
    '--progress-template',
    'download:VICECLIPS_PROGRESS %(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s',
    '--print-to-file',
    'after_move:filepath',
    options.pathFile,
    '--no-mtime',
    '--restrict-filenames',
    '--max-filesize',
    '1G',
    '--socket-timeout',
    '20',
    '--extractor-retries',
    '3',
    '--fragment-retries',
    '10',
    '--retries',
    '5',
    '--js-runtimes',
    'deno:' + options.denoPath,
    '--output',
    path.join(job.dir, '%(title).120B [%(id)s].%(ext)s')
  ];

  const extra = job.options || {};
  let youtubeHost = false;
  try {
    const hostname = new URL(job.url).hostname.toLowerCase();
    youtubeHost = hostname === 'youtube.com' || hostname.endsWith('.youtube.com') || hostname === 'youtu.be';
  } catch {
    youtubeHost = false;
  }
  if (youtubeHost) {
    args.push(
      '--verbose',
      '--extractor-args',
      'youtube:player_client=mweb,web_safari;fetch_pot=always',
      '--extractor-args',
      'youtubepot-bgutilscript:server_home=' + (options.potProviderHome || process.env.YTDLP_POT_PROVIDER_HOME || '/opt/bgutil-ytdlp-pot-provider/server'),
      '--extractor-args',
      'youtubepot-wpc:browser_path=/usr/bin/chromium'
    );
  }

  if (job.audioOnly) {
    args.push('-f', 'ba/b', '-x', '--audio-format', job.format);
    const audioQuality = Number(job.audioQuality) || 0;
    if (['mp3', 'm4a', 'opus'].includes(job.format)) {
      args.push('--audio-quality', audioQuality > 0 ? String(audioQuality) + 'K' : '0');
    }
    if (extra.embedThumbnail && ['mp3', 'm4a', 'opus', 'flac'].includes(job.format)) {
      args.push('--embed-thumbnail');
    }
  } else {
    args.push(
      '-f',
      QUALITY[job.quality] || QUALITY.best,
      '-S',
      SORT_BY_FORMAT[job.format] || SORT_BY_FORMAT.mp4,
      '--merge-output-format',
      job.format
    );
    if (job.format !== 'webm') args.push('--remux-video', job.format);
    if (extra.embedThumbnail && ['mp4', 'mkv'].includes(job.format)) args.push('--embed-thumbnail');
    if (extra.writeSubtitles) {
      const languages = String(extra.subtitleLanguages || 'en.*');
      if (!/^[\w.*,-]{1,80}$/.test(languages)) throw new Error('Subtitle language selection is invalid.');
      args.push('--write-subs', '--sub-langs', languages, '--embed-subs');
    }
  }

  if (extra.embedMetadata) args.push('--embed-metadata');
  if (extra.embedChapters) args.push('--embed-chapters');
  if (extra.sponsorBlock) args.push('--sponsorblock-remove', 'sponsor');

  return args.concat(['--', job.url]);
}

function createProgressParser(job) {
  let weights = [1];
  let part = -1;

  function parse(line) {
    const text = String(line || '').trim();
    if (!text) return;

    const formats = text.match(/\[info\].*Downloading\s+\d+\s+format\(s\):\s*(\S+)/i);
    if (formats) {
      const count = formats[1].split('+').length;
      weights = count === 2 ? [0.85, 0.15] : Array(count).fill(1 / count);
      return;
    }

    const progress = text.match(/^VICECLIPS_PROGRESS\s+([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)$/);
    if (progress) {
      const downloaded = numeric(progress[1]);
      const total = numeric(progress[2]) || numeric(progress[3]);
      const speed = numeric(progress[4]);
      const eta = numeric(progress[5]);
      if (part < 0) part = 0;
      const fraction = downloaded !== null && total > 0 ? Math.min(1, downloaded / total) : 0;
      const index = Math.min(part, weights.length - 1);
      const completeWeight = weights.slice(0, index).reduce((sum, value) => sum + value, 0);
      const combined = completeWeight + weights[index] * fraction;
      job.progress = Math.min(99, Math.max(Number(job.progress) || 0, combined * 100));
      job.speedBytesPerSecond = speed;
      job.etaSeconds = eta;
      job.stage = weights.length === 2 ? (part === 0 ? 'Downloading video' : 'Downloading audio') : 'Downloading';
      job.message = job.stage;
      return;
    }

    const destination = text.match(/^\[download\]\s+Destination:\s*(.+)$/);
    if (destination) {
      part += 1;
      return;
    }

    const stage = text.match(/^\[([A-Za-z]+)\]/);
    if (stage && POSTPROCESS_STAGES[stage[1]]) {
      job.stage = POSTPROCESS_STAGES[stage[1]];
      job.message = job.stage;
      job.speedBytesPerSecond = null;
      job.etaSeconds = null;
      job.progress = Math.max(Number(job.progress) || 0, 99);
      return;
    }

    const legacyPercent = text.match(/(\d+(?:\.\d+)?)%/);
    if (legacyPercent && /^\[download\]/.test(text)) {
      job.progress = Math.min(99, Math.max(Number(job.progress) || 0, Number(legacyPercent[1])));
      job.stage = 'Downloading';
      job.message = text.replace(/^\[download\]\s*/, '').slice(0, 180);
    }

    if (text.startsWith('ERROR:')) job.error = cleanError(text);
  }

  return { parse };
}

function readFinalPath(fileContents, jobDir) {
  const base = path.resolve(jobDir);
  const lines = String(fileContents || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const candidate = path.resolve(base, lines[index]);
    const relative = path.relative(base, candidate);
    if (relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) {
      return candidate;
    }
    if (!relative) return candidate;
  }
  return null;
}

module.exports = {
  QUALITY,
  SORT_BY_FORMAT,
  buildYtDlpArgs,
  cleanError,
  createProgressParser,
  readFinalPath
};
