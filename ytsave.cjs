'use strict';

class YTSaveError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'YTSaveError';
    this.status = options.status || 0;
    this.retryAfterSeconds = options.retryAfterSeconds || 0;
    this.code = options.code || 'YTSaveError';
  }
}

function unwrap(value) {
  if (!value || typeof value !== 'object') return value;
  return value.data && typeof value.data === 'object' ? value.data : value;
}

function createClient({ apiKey, fetchImpl = fetch, baseUrl = 'https://ytsave.app' } = {}) {
  if (!apiKey || typeof apiKey !== 'string') {
    throw new YTSaveError('YTSave is not configured. Add YTSAVE_API_KEY in Render → Environment.', { code: 'NOT_CONFIGURED' });
  }

  async function request(path, options = {}) {
    let response;
    try {
      response = await fetchImpl(new URL(path, baseUrl), {
        method: options.method || 'GET',
        headers: {
          'X-API-Key': apiKey,
          'Accept': 'application/json',
          ...(options.body ? { 'Content-Type': 'application/json' } : {})
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(45000)
      });
    } catch (error) {
      throw new YTSaveError('Could not reach YTSave. Check the provider status and try again.', { code: 'NETWORK_ERROR' });
    }

    let payload = {};
    const raw = await response.text();
    if (raw) {
      try { payload = JSON.parse(raw); }
      catch { payload = { message: raw.slice(0, 300) }; }
    }
    const data = unwrap(payload);
    if (!response.ok || payload.success === false || data.success === false) {
      const error = payload.error || data.error || {};
      const message = error.message || payload.message || data.message || 'YTSave rejected the request.';
      const retryAfter = Number(error.details && error.details.retry_after_seconds) || Number(response.headers.get('retry-after')) || 0;
      throw new YTSaveError(message, {
        status: response.status,
        retryAfterSeconds: retryAfter,
        code: error.code || 'PROVIDER_ERROR'
      });
    }
    return data;
  }

  return {
    resolve(url) {
      return request('/v1/resolve', { method: 'POST', body: { url } });
    },
    createJob(url, formatId) {
      return request('/v1/jobs', { method: 'POST', body: { url, format_id: String(formatId) } });
    },
    getJob(jobId) {
      return request('/v1/jobs/' + encodeURIComponent(jobId));
    }
  };
}

function qualityValue(format) {
  const raw = String(format.quality || '');
  const match = raw.match(/(\\d{2,4})\\s*p?/i);
  if (match) return Number(match[1]);
  const height = Number(format.height || 0);
  return Number.isFinite(height) ? height : 0;
}

function selectFormat(formats, options = {}) {
  if (!Array.isArray(formats) || !formats.length) {
    throw new YTSaveError('YTSave did not return any downloadable formats for this link.', { code: 'NO_FORMATS' });
  }
  const audioOnly = options.audioOnly === true;
  const wanted = String(options.format || (audioOnly ? 'm4a' : 'mp4')).toLowerCase();
  const typeMatches = formats.filter(format => {
    const type = String(format.type || '').toLowerCase();
    return audioOnly ? type.includes('audio') : type.includes('video');
  });
  if (!typeMatches.length) {
    throw new YTSaveError(audioOnly ? 'YTSave did not offer an audio format for this link.' : 'YTSave did not offer a video format for this link.', { code: 'NO_COMPATIBLE_FORMAT' });
  }

  const exactContainer = typeMatches.filter(format => String(format.container || format.ext || '').toLowerCase().replace(/^\\./, '') === wanted);
  const pool = exactContainer.length ? exactContainer : typeMatches;
  if (audioOnly) return pool[0];

  const max = options.quality && options.quality !== 'best' ? Number(options.quality) : Infinity;
  const ranked = [...pool].sort((a, b) => qualityValue(b) - qualityValue(a));
  if (!Number.isFinite(max)) return ranked[0];
  const underCap = ranked.filter(format => qualityValue(format) > 0 && qualityValue(format) <= max);
  if (underCap.length) return underCap[0];
  return [...ranked].sort((a, b) => qualityValue(a) - qualityValue(b))[0];
}

function jobIdOf(value) {
  const data = unwrap(value);
  const id = data.job_id || data.jobId || data.id || (data.job && (data.job.job_id || data.job.id));
  if (!id || typeof id !== 'string') throw new YTSaveError('YTSave accepted the request but did not return a job ID.', { code: 'MISSING_JOB_ID' });
  return id;
}

function statusOf(value) {
  const data = unwrap(value);
  const job = data.job && typeof data.job === 'object' ? data.job : data;
  return String(job.status || data.status || '').toLowerCase();
}

function downloadUrlOf(value) {
  const data = unwrap(value);
  const job = data.job && typeof data.job === 'object' ? data.job : data;
  const candidates = [
    job.download_url, job.downloadUrl, job.file_url, job.fileUrl, job.url,
    data.download_url, data.downloadUrl, data.file_url, data.fileUrl, data.url,
    job.download && (job.download.url || job.download.download_url),
    data.download && (data.download.url || data.download.download_url),
    job.result && (job.result.download_url || job.result.url),
    data.result && (data.result.download_url || data.result.url)
  ];
  const found = candidates.find(item => typeof item === 'string' && /^https:\\/\\//i.test(item));
  return found || null;
}

module.exports = { YTSaveError, createClient, selectFormat, qualityValue, jobIdOf, statusOf, downloadUrlOf };
