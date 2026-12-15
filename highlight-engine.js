'use strict';

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

/**
 * Build transparent scene-activity suggestions from FFmpeg scene-change timestamps.
 * This is deliberately not described as semantic AI: it does not understand speech,
 * jokes, gameplay context, or emotional meaning.
 */
function buildSceneSuggestions({ sceneTimes, duration, clipCount = 5, clipSeconds = 30 }) {
  const total = Number(duration);
  const length = Number(clipSeconds);
  const count = Number(clipCount);
  if (!Number.isFinite(total) || total <= 0) throw new Error('The source video duration could not be read.');
  if (!Number.isInteger(count) || count < 1 || count > 10) throw new Error('Choose between 1 and 10 suggested clips.');
  if (!Number.isFinite(length) || length < 10 || length > 90) throw new Error('Choose a clip length between 10 and 90 seconds.');
  if (total < 1) throw new Error('The source video is too short to analyze.');

  const safeLength = Math.min(length, total);
  const maxStart = Math.max(0, total - safeLength);
  const cleanTimes = [...new Set((Array.isArray(sceneTimes) ? sceneTimes : [])
    .map(Number)
    .filter(value => Number.isFinite(value) && value >= 0 && value <= total)
    .map(value => Math.round(value * 10) / 10))].sort((a, b) => a - b).slice(0, 1200);

  const candidates = cleanTimes.map(time => {
    const start = clamp(time - safeLength * 0.38, 0, maxStart);
    const end = Math.min(total, start + safeLength);
    const nearby = cleanTimes.filter(point => point >= start && point <= end).length;
    const score = Math.min(96, 48 + nearby * 7);
    return {
      start: Math.round(start * 10) / 10,
      end: Math.round(end * 10) / 10,
      duration: Math.round((end - start) * 10) / 10,
      score,
      reason: nearby >= 4 ? 'High visual scene-change activity' :
        nearby >= 2 ? 'Several visual scene changes' : 'Visual scene transition'
    };
  }).sort((a, b) => b.score - a.score || a.start - b.start);

  const selected = [];
  for (const candidate of candidates) {
    if (selected.some(item => Math.abs(item.start - candidate.start) < safeLength * 0.62)) continue;
    selected.push(candidate);
    if (selected.length >= count) break;
  }

  return selected.map((item, index) => ({ ...item, rank: index + 1 }));
}

module.exports = { buildSceneSuggestions };
