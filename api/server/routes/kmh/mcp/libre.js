const { generateShortLivedToken } = require('@librechat/api');

/**
 * KMH: loopback client for Libre's own UI routes, acting as the calling user.
 * Every MCP tool goes through this so Libre's permissions, validation and
 * limiters apply exactly as they do for the web UI.
 */

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 KMH-MCP/1';
const PAGE_LIMIT = 100;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_PAGES = 1000;

class LibreError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string }} [opts]
   */
  constructor(message, { status = 500, code = 'libre_error' } = {}) {
    super(message);
    this.name = 'LibreError';
    this.status = status;
    this.code = code;
  }
}

/** Parse one SSE frame ("event: x\ndata: y") into { event, data }. */
function parseFrame(raw) {
  let event = 'message';
  const dataLines = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
  }
  if (dataLines.length === 0) {
    return null;
  }
  const text = dataLines.join('\n');
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* keep the raw text */
  }
  return { event, data };
}

function splitFrames(buffer) {
  const parts = buffer.replace(/\r\n/g, '\n').split('\n\n');
  return { frames: parts.slice(0, -1), rest: parts[parts.length - 1] };
}

function messageOf(data, fallback) {
  if (typeof data === 'string' && data) {
    return data;
  }
  const candidates = [
    data?.error,
    data?.error?.message,
    data?.message,
    data?.message?.text,
    data?.text,
    data?.responseMessage?.text,
  ];
  return candidates.find((m) => typeof m === 'string' && m) ?? fallback;
}

/**
 * Libre middleware rejections (handleError, denyRequest) answer HTTP 200 with
 * an SSE body instead of JSON. Detect that and surface it as an error.
 */
function rejectionFromSse(text) {
  const frames = text.replace(/\r\n/g, '\n').split('\n\n').map(parseFrame).filter(Boolean);
  const bad = frames.find((f) => f.event === 'error' || (f.data && f.data.error === true));
  const message = bad
    ? messageOf(bad.data, 'Request rejected')
    : 'Unexpected event-stream response';
  return new LibreError(`Libre rejected the request: ${message}`, {
    status: 200,
    code: 'libre_rejected',
  });
}

/**
 * @param {{
 *   userId: string,
 *   callerIp: string,
 *   baseUrl?: string,
 *   fetch?: typeof fetch,
 *   mintToken?: (userId: string) => string,
 *   timeoutMs?: number,
 * }} opts
 */
function createLibreClient({
  userId,
  callerIp,
  baseUrl = `http://127.0.0.1:${process.env.PORT || 3080}`,
  fetch: fetchImpl = globalThis.fetch,
  mintToken = (id) => generateShortLivedToken(id, '5m'),
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  let token;

  function headers(extra) {
    token ??= mintToken(userId);
    return {
      Authorization: `Bearer ${token}`,
      'User-Agent': USER_AGENT,
      ...(callerIp ? { 'X-Forwarded-For': callerIp } : {}),
      'X-LibreChat-Generation-Protocol': '2',
      ...extra,
    };
  }

  function url(path, query) {
    const defined = Object.entries(query ?? {}).filter(([, v]) => v !== undefined && v !== null);
    const qs = new URLSearchParams(defined).toString();
    return `${baseUrl}${path}${qs ? `${path.includes('?') ? '&' : '?'}${qs}` : ''}`;
  }

  async function failFromResponse(res) {
    const text = await res.text().catch(() => '');
    let message = text.slice(0, 500) || res.statusText || `HTTP ${res.status}`;
    try {
      message = messageOf(JSON.parse(text), message);
    } catch {
      /* non-JSON body */
    }
    return new LibreError(message, { status: res.status });
  }

  /** json and form calls get a deadline; streams keep their own signal. */
  async function send(path, init, query, timeoutHint = '', limitMs = timeoutMs) {
    try {
      return await sendOnce(path, { ...init, signal: AbortSignal.timeout(limitMs) }, query);
    } catch (err) {
      if (err?.name === 'TimeoutError') {
        const message = `Libre did not answer within ${limitMs} ms (${path}).${timeoutHint}`;
        throw new LibreError(message, { status: 504, code: 'libre_timeout' });
      }
      throw err;
    }
  }

  async function sendOnce(path, init, query) {
    const res = await fetchImpl(url(path, query), init);
    if (!res.ok) {
      throw await failFromResponse(res);
    }
    const text = await res.text();
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream') || /^\s*(event|data):/.test(text)) {
      throw rejectionFromSse(text);
    }
    if (!text) {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  /** `timeoutMs` overrides the client's deadline for one slow-but-legitimate call. */
  async function json(method, path, { body, query, timeoutMs: limitMs } = {}) {
    const hasBody = body !== undefined;
    return send(
      path,
      {
        method,
        headers: headers({
          Accept: 'application/json',
          ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        }),
        ...(hasBody ? { body: JSON.stringify(body) } : {}),
      },
      query,
      '',
      limitMs ?? timeoutMs,
    );
  }

  /** Multipart upload; fetch sets the Content-Type boundary itself. */
  async function form(path, formData) {
    return send(
      path,
      { method: 'POST', headers: headers({ Accept: 'application/json' }), body: formData },
      undefined,
      ' Libre may still finish the upload: check list_agent_files before retrying.',
    );
  }

  async function listAll(path, itemsKey) {
    const items = [];
    const seen = new Set();
    let cursor;
    for (let n = 0; n < MAX_PAGES; n++) {
      const query = { limit: String(PAGE_LIMIT), ...(cursor ? { cursor } : {}) };
      const page = await json('GET', path, { query });
      items.push(...(page?.[itemsKey] ?? page?.data ?? []));
      const next = page?.after;
      if (!page?.has_more || !next || seen.has(next)) {
        return items;
      }
      seen.add(next);
      cursor = next;
    }
    throw new LibreError(`Too many pages listing ${path}`, { code: 'libre_too_many_pages' });
  }

  /**
   * Yields { event, data } per SSE frame. Error frames are yielded, not thrown.
   * Aborting `signal` ends the iteration quietly (no more frames, no throw).
   */
  async function* stream(path, { signal } = {}) {
    let res;
    try {
      res = await fetchImpl(url(path), {
        method: 'GET',
        headers: headers({ Accept: 'text/event-stream' }),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) {
        return;
      }
      throw err;
    }
    if (!res.ok) {
      throw await failFromResponse(res);
    }
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of res.body) {
        buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
        const { frames, rest } = splitFrames(buffer);
        buffer = rest;
        for (const raw of frames) {
          const frame = parseFrame(raw);
          if (frame) {
            yield frame;
          }
        }
      }
    } catch (err) {
      if (signal?.aborted) {
        return;
      }
      throw err;
    }
    const tail = parseFrame(buffer.replace(/\r\n/g, '\n'));
    if (tail) {
      yield tail;
    }
  }

  return { json, form, listAll, stream };
}

module.exports = { createLibreClient, LibreError, USER_AGENT };
