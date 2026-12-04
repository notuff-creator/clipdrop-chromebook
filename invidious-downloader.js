'use strict';

const INVIDIOUS_INSTANCE_LIST_URL = 'https://raw.githubusercontent.com/iv-org/documentation/master/docs/instances.md';
const INVIDIOUS_FALLBACK_BASES = Object.freeze([
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://yt.chocolatemoo53.com',
  'https://invidious.tiekoetter.com'
]);

function parseInvidiousInstances(markdown) {
  const found = [];
  const lines = String(markdown || '').split(/\r?\n/);
  let insideList = false;
  for (const line of lines) {
    if (/^##\s+List of public Invidious Instances/i.test(line.trim())) {
      insideList = true;
      continue;
    }
    if (insideList && /^###\s/.test(line.trim())) break;
    if (!insideList) continue;
    const match = line.match(/\]\((https:\/\/[a-z0-9.-]+)\/?\)/i);
    if (!match) continue;
    try {
      const url = new URL(match[1]);
      if (url.protocol !== 'https:' || url.username || url.password || url.port) continue;
      const host = url.hostname.toLowerCase();
      if (!host.includes('invidious') && !host.startsWith('inv.') && !host.startsWith('yt.')) continue;
      if (host.endsWith('.onion') || host.endsWith('.i2p') || host.includes('.ygg')) continue;
      found.push(url.origin);
    } catch {
      // Ignore invalid entries.
    }
  }
  return [...new Set(found)];
}

function getFormatHeight(format) {
  const direct = Number(format && format.height);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const text = String((format && (format.qualityLabel || format.resolution || format.quality)) || '');
  const match = text.match(/(\d{3,4})\s*p?/i);
  return match ? Number(match[1]) : 0;
}

function getInvidiousMime(format) {
  return String((format && (format.type || format.mimeType)) || '').toLowerCase();
}

function invidiousFormatMatches(format, outputFormat, isVideo) {
  const mime = getInvidiousMime(format);
  const container = String((format && format.container) || '').toLowerCase();
  if (outputFormat === 'mp4') return (isVideo ? mime.startsWith('video/mp4') : mime.startsWith('audio/mp4')) || container === (isVideo ? 'mp4' : 'm4a');
  if (outputFormat === 'webm') return mime.includes('webm') || container === 'webm';
  return isVideo ? mime.startsWith('video/') : mime.startsWith('audio/');
}

function chooseInvidiousMuxedStream(data, job) {
  const streams = Array.isArray(data && data.formatStreams) ? data.formatStreams : [];
  const matches = streams.filter(stream =>
    stream && typeof stream.url === 'string' &&
    invidiousFormatMatches(stream, job && job.format, true)
  );
  const quality = String((job && job.quality) || 'best');
  const limit = quality === 'best' ? Infinity : Number(quality);
  const eligible = matches.filter(format => getFormatHeight(format) > 0 && getFormatHeight(format) <= (Number.isFinite(limit) ? limit : Infinity));
  return (eligible.length ? eligible : matches).sort((a, b) => getFormatHeight(b) - getFormatHeight(a))[0] || null;
}

function chooseInvidiousSplitStreams(data, job) {
  const formats = Array.isArray(data && data.adaptiveFormats) ? data.adaptiveFormats : [];
  const video = formats.filter(format =>
    format && typeof format.url === 'string' &&
    invidiousFormatMatches(format, job && job.format, true)
  );
  const audio = formats.filter(format =>
    format && typeof format.url === 'string' &&
    invidiousFormatMatches(format, job && job.format, false)
  );
  const quality = String((job && job.quality) || 'best');
  const limit = quality === 'best' ? Infinity : Number(quality);
  const eligible = video.filter(format => getFormatHeight(format) > 0 && getFormatHeight(format) <= (Number.isFinite(limit) ? limit : Infinity));
  const selectedVideo = (eligible.length ? eligible : video).sort((a, b) => getFormatHeight(b) - getFormatHeight(a))[0] || null;
  const selectedAudio = audio.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0] || null;
  return selectedVideo && selectedAudio ? { video: selectedVideo, audio: selectedAudio } : null;
}

module.exports = {
  INVIDIOUS_INSTANCE_LIST_URL,
  INVIDIOUS_FALLBACK_BASES,
  parseInvidiousInstances,
  getFormatHeight,
  getInvidiousMime,
  invidiousFormatMatches,
  chooseInvidiousMuxedStream,
  chooseInvidiousSplitStreams
};
