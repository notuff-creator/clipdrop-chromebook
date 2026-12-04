'use strict';

const PIPED_INSTANCE_LIST_URL = 'https://raw.githubusercontent.com/TeamPiped/documentation/main/content/docs/public-instances/index.md';
const PIPED_FALLBACK_BASES = Object.freeze([
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.leptons.xyz',
  'https://pipedapi.nosebs.ru',
  'https://pipedapi.adminforge.de',
  'https://piped-api.privacy.com.de',
  'https://api.piped.yt',
  'https://pipedapi.drgns.space',
  'https://api.piped.private.coffee'
]);

function isPipedApiHost(host) {
  return /^(?:pipedapi(?:-[a-z0-9-]+)?|piped-api|api\.piped)\.[a-z0-9.-]+$/i.test(String(host || ''));
}

function parsePipedInstances(markdown) {
  const found = [];
  for (const line of String(markdown || '').split(/\r?\n/)) {
    if (!line.includes('|')) continue;
    const cells = line.split('|').map(cell => cell.trim()).filter(Boolean);
    for (const cell of cells) {
      const match = cell.match(/^(https:\/\/[a-z0-9.-]+)\/?$/i);
      if (!match) continue;
      try {
        const parsed = new URL(match[1]);
        if (parsed.protocol !== 'https:' || !isPipedApiHost(parsed.hostname)) continue;
        found.push(parsed.origin);
      } catch {
        // Ignore malformed or untrusted entries in the public directory.
      }
    }
  }
  return [...new Set(found)];
}

function getStreamHeight(stream) {
  const direct = Number(stream && stream.height);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const label = String((stream && (stream.quality || stream.qualityLabel)) || '');
  const match = label.match(/(\d{3,4})\s*p?/i);
  return match ? Number(match[1]) : 0;
}

function getQualityLimit(quality) {
  const value = String(quality || 'best');
  if (value === 'best') return Infinity;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : Infinity;
}

function mimeMatchesFormat(mimeType, format) {
  const mime = String(mimeType || '').toLowerCase();
  const wanted = String(format || 'mp4').toLowerCase();
  if (wanted === 'mp4') return mime.includes('video/mp4');
  if (wanted === 'webm') return mime.includes('video/webm');
  return mime.startsWith('video/');
}

function rankByHeight(streams, quality) {
  const limit = getQualityLimit(quality);
  const normalized = streams.slice().sort((a, b) => getStreamHeight(b) - getStreamHeight(a));
  const withinLimit = normalized.filter(stream => getStreamHeight(stream) > 0 && getStreamHeight(stream) <= limit);
  return withinLimit.length ? withinLimit[0] : (normalized[normalized.length - 1] || null);
}

function choosePipedMuxedStream(data, job) {
  const streams = Array.isArray(data && data.videoStreams) ? data.videoStreams : [];
  const candidates = streams.filter(stream =>
    stream &&
    typeof stream.url === 'string' &&
    stream.videoOnly === false &&
    mimeMatchesFormat(stream.mimeType, job && job.format)
  );
  return rankByHeight(candidates, job && job.quality);
}

function choosePipedSplitStreams(data, job) {
  const videos = Array.isArray(data && data.videoStreams) ? data.videoStreams : [];
  const audios = Array.isArray(data && data.audioStreams) ? data.audioStreams : [];
  const format = String((job && job.format) || 'mp4').toLowerCase();
  const videoMime = format === 'webm' ? 'video/webm' : (format === 'mp4' ? 'video/mp4' : 'video/');
  const audioMime = format === 'webm' ? 'audio/webm' : (format === 'mp4' ? 'audio/mp4' : 'audio/');
  const videoCandidates = videos.filter(stream =>
    stream && stream.videoOnly === true && typeof stream.url === 'string' &&
    String(stream.mimeType || '').toLowerCase().includes(videoMime)
  );
  const audioCandidates = audios.filter(stream =>
    stream && typeof stream.url === 'string' &&
    String(stream.mimeType || '').toLowerCase().startsWith(audioMime)
  );
  const video = rankByHeight(videoCandidates, job && job.quality);
  const audio = audioCandidates.slice().sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0] || null;
  return video && audio ? { video, audio } : null;
}

function streamExtension(stream, fallback) {
  const mime = String((stream && stream.mimeType) || '').toLowerCase();
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('mp4')) return 'mp4';
  const format = String((stream && stream.format) || '').toLowerCase();
  if (format.includes('webm')) return 'webm';
  if (format.includes('mp4') || format.includes('m4a')) return 'mp4';
  return fallback || 'bin';
}

function safeVideoFilename(title, videoId, format) {
  const slug = String(title || 'youtube-video')
    .normalize('NFKD')
    .replace(/[^\w-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90) || 'youtube-video';
  const id = String(videoId || 'video').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'video';
  const ext = ['mp4', 'webm', 'mkv'].includes(String(format).toLowerCase()) ? String(format).toLowerCase() : 'mp4';
  return slug + '-' + id + '.' + ext;
}

module.exports = {
  PIPED_INSTANCE_LIST_URL,
  PIPED_FALLBACK_BASES,
  isPipedApiHost,
  parsePipedInstances,
  getStreamHeight,
  getQualityLimit,
  choosePipedMuxedStream,
  choosePipedSplitStreams,
  streamExtension,
  safeVideoFilename
};
