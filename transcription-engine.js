'use strict';

function clampNumber(value, min, max, fallback = min) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function cleanCaptionText(value) {
  return String(value == null ? '' : value)
    .replace(/\\/g, '\\\\')
    .replace(/[{}]/g, '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function assTime(seconds) {
  const centiseconds = Math.max(0, Math.round(Number(seconds || 0) * 100));
  const hours = Math.floor(centiseconds / 360000);
  const minutes = Math.floor((centiseconds % 360000) / 6000);
  const secs = Math.floor((centiseconds % 6000) / 100);
  const cs = centiseconds % 100;
  return hours + ':' + String(minutes).padStart(2, '0') + ':' + String(secs).padStart(2, '0') + '.' + String(cs).padStart(2, '0');
}

function normalizeTranscriptWords(payload, offsetSeconds = 0) {
  const list = Array.isArray(payload && payload.words) ? payload.words : [];
  const offset = clampNumber(offsetSeconds, 0, 24 * 60 * 60, 0);
  return list.map(item => {
    const text = cleanCaptionText(item && (item.word || item.text));
    const start = Number(item && item.start);
    const end = Number(item && item.end);
    if (!text || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return null;
    return {
      word: text,
      start: Math.round((start + offset) * 1000) / 1000,
      end: Math.round((end + offset) * 1000) / 1000
    };
  }).filter(Boolean).sort((a, b) => a.start - b.start);
}

function buildTimedTranscript(words, maxWords = 14) {
  const result = [];
  let group = [];
  const flush = () => {
    if (!group.length) return;
    result.push({
      start: group[0].start,
      end: group[group.length - 1].end,
      text: group.map(x => x.word).join(' ').replace(/\s+([,.!?;:])/g, '$1')
    });
    group = [];
  };
  for (const word of Array.isArray(words) ? words : []) {
    if (!word || !word.word || !Number.isFinite(Number(word.start)) || !Number.isFinite(Number(word.end))) continue;
    group.push(word);
    const text = group.map(x => x.word).join(' ');
    if (group.length >= maxWords || /[.!?]["')\]]?$/.test(String(word.word)) || text.length >= 115 || (group.length > 1 && word.end - group[0].start > 8)) flush();
  }
  flush();
  return result;
}

function validateAiSuggestions(payload, duration, clipCount = 5, clipSeconds = 30) {
  const list = Array.isArray(payload && payload.suggestions) ? payload.suggestions : [];
  const total = clampNumber(duration, 1, 24 * 60 * 60, 1);
  const maxCount = Math.round(clampNumber(clipCount, 1, 10, 5));
  const preferred = clampNumber(clipSeconds, 10, 90, 30);
  const normalized = [];
  for (const item of list) {
    let start = Number(item && (item.start_seconds ?? item.start));
    let end = Number(item && (item.end_seconds ?? item.end));
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    // Reject clearly hallucinated ranges; allow only tiny floating-point overflow.
    if (start < 0 || end > total + 2 || start > total) continue;
    start = clampNumber(start, 0, total, 0);
    end = clampNumber(end, 0, total, 0);
    if (end <= start) continue;
    const span = end - start;
    if (span < 8) {
      const center = (start + end) / 2;
      start = Math.max(0, center - preferred / 2);
      end = Math.min(total, start + preferred);
      start = Math.max(0, end - preferred);
    } else if (span > 90) {
      const center = (start + end) / 2;
      start = Math.max(0, center - preferred / 2);
      end = Math.min(total, start + preferred);
      start = Math.max(0, end - preferred);
    }
    if (end - start < 5) continue;
    normalized.push({
      start: Math.round(start * 10) / 10,
      end: Math.round(end * 10) / 10,
      duration: Math.round((end - start) * 10) / 10,
      score: Math.round(clampNumber(item.score, 0, 100, 65)),
      title: String(item.title || item.label || 'AI highlight').slice(0, 80),
      reason: String(item.reason || item.explanation || 'Selected from the transcript context.').slice(0, 240),
      category: String(item.category || 'general').slice(0, 32)
    });
  }
  normalized.sort((a, b) => b.score - a.score);
  const chosen = [];
  for (const item of normalized) {
    const overlaps = chosen.some(existing => Math.min(existing.end, item.end) - Math.max(existing.start, item.start) > Math.min(existing.duration, item.duration) * 0.45);
    if (!overlaps) chosen.push(item);
    if (chosen.length >= maxCount) break;
  }
  return chosen.sort((a, b) => a.start - b.start);
}

function buildAssCaptions(words, options = {}) {
  const clipStart = clampNumber(options.clipStart, 0, 24 * 60 * 60, 0);
  const clipEnd = clampNumber(options.clipEnd, clipStart + 0.1, 24 * 60 * 60, clipStart + 30);
  const style = String(options.style || 'karaoke').toLowerCase();
  const styles = {
    karaoke: { font: 'Arial', size: 54, bold: -1, primary: '&H0000FFFF', outline: 4, margin: 90 },
    bold: { font: 'Arial Black', size: 58, bold: -1, primary: '&H00FFFFFF', outline: 5, margin: 105 },
    clean: { font: 'Arial', size: 42, bold: 0, primary: '&H00FFFFFF', outline: 2, margin: 80 },
    gaming: { font: 'Arial Black', size: 62, bold: -1, primary: '&H0000FFFF', outline: 6, margin: 110 },
    podcast: { font: 'Arial', size: 44, bold: -1, primary: '&H00FFFFFF', outline: 3, margin: 82 },
    neon: { font: 'Arial Black', size: 56, bold: -1, primary: '&H00FFFF00', outline: 5, margin: 96 }
  };
  const selected = styles[style] || styles.karaoke;
  const allowedFonts = new Set(['Arial','Arial Black','Verdana','Trebuchet MS','Georgia','Impact']);
  const fontName = allowedFonts.has(String(options.fontFamily || '')) ? String(options.fontFamily) : selected.font;
  const filtered = (Array.isArray(words) ? words : []).filter(word =>
    word && Number.isFinite(Number(word.start)) && Number.isFinite(Number(word.end)) &&
    Number(word.end) > clipStart && Number(word.start) < clipEnd && cleanCaptionText(word.word)
  ).map(word => ({
    word: cleanCaptionText(word.word),
    start: Math.max(clipStart, Number(word.start)) - clipStart,
    end: Math.min(clipEnd, Number(word.end)) - clipStart
  }));
  const groups = [];
  let group = [];
  for (const word of filtered) {
    const candidate = group.concat(word);
    const textLength = candidate.map(x => x.word).join(' ').length;
    if (group.length && (candidate.length > 5 || textLength > 34 || word.end - group[0].start > 2.8)) {
      groups.push(group);
      group = [];
    }
    group.push(word);
  }
  if (group.length) groups.push(group);
  const dialogue = groups.map(items => {
    const start = items[0].start;
    const end = Math.max(items[items.length - 1].end, start + 0.25);
    const body = items.map(item => {
      const duration = Math.max(1, Math.round((item.end - item.start) * 100));
      return '{\\kf' + duration + '}' + item.word;
    }).join(' ');
    return 'Dialogue: 0,' + assTime(start) + ',' + assTime(Math.min(clipEnd - clipStart, end + 0.12)) + ',Default,,0,0,0,,' + body;
  });
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    'PlayResX: 1080',
    'PlayResY: 1920',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,' + fontName + ',' + selected.size + ',' + selected.primary + ',&H000000FF,&H00000000,&H80000000,' + selected.bold + ',0,0,0,100,100,0,0,1,' + selected.outline + ',1,2,72,72,' + selected.margin + ',1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];
  return header.concat(dialogue).join('\r\n') + '\r\n';
}

module.exports = { normalizeTranscriptWords, buildTimedTranscript, validateAiSuggestions, buildAssCaptions, assTime };
