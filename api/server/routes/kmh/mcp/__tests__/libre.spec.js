const { createLibreClient, LibreError, USER_AGENT } = require('../libre');

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 KMH-MCP/1';

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const sseRes = (text) =>
  new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });

function make(fetchImpl, extra = {}) {
  const fetch = jest.fn(fetchImpl);
  const mintToken = jest.fn(() => 'tok-123');
  const client = createLibreClient({
    userId: 'u1',
    callerIp: '203.0.113.9',
    baseUrl: 'http://127.0.0.1:3080',
    fetch,
    mintToken,
    ...extra,
  });
  return { client, fetch, mintToken };
}

describe('libre loopback client', () => {
  it('exports the UA string verbatim', () => {
    expect(USER_AGENT).toBe(UA);
  });

  it('sends auth, UA, forwarded ip and protocol headers on every call, minting once', async () => {
    const { client, fetch, mintToken } = make(async () => jsonRes({ ok: true }));
    await client.json('GET', '/api/agents');
    await client.json('POST', '/api/agents', { body: { a: 1 } });
    await client.form('/api/files', new FormData());
    expect(mintToken).toHaveBeenCalledTimes(1);
    expect(mintToken).toHaveBeenCalledWith('u1');
    for (const [, init] of fetch.mock.calls) {
      expect(init.headers.Authorization).toBe('Bearer tok-123');
      expect(init.headers['User-Agent']).toBe(UA);
      expect(init.headers['X-Forwarded-For']).toBe('203.0.113.9');
      expect(init.headers['X-LibreChat-Generation-Protocol']).toBe('2');
    }
  });

  describe('timeouts', () => {
    /** A fetch that never answers, rejecting only when its signal aborts. */
    const hang = (url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal.reason));
      });

    it.each([
      ['json', (c) => c.json('GET', '/api/agents')],
      ['form', (c) => c.form('/api/files', new FormData())],
    ])('%s gives up after timeoutMs with libre_timeout', async (_name, call) => {
      const { client } = make(hang, { timeoutMs: 20 });
      const err = await call(client).catch((e) => e);
      expect(err).toBeInstanceOf(LibreError);
      expect(err.code).toBe('libre_timeout');
      expect(err.message).toMatch(/did not answer within 20 ms/);
    });

    it('a timed-out upload says to check before retrying', async () => {
      const { client } = make(hang, { timeoutMs: 20 });
      const err = await client.form('/api/files', new FormData()).catch((e) => e);
      expect(err.message).toMatch(/check list_agent_files before retrying/);
    });

    it('a json call can ask for a longer deadline', async () => {
      const { client } = make(async () => jsonRes({}));
      const spy = jest.spyOn(AbortSignal, 'timeout');
      await client.json('GET', '/api/mcp/tools', { timeoutMs: 120000 });
      expect(spy).toHaveBeenCalledWith(120000);
      spy.mockRestore();
    });

    it('defaults to 30 seconds', async () => {
      const { client, fetch } = make(async () => jsonRes({}));
      const spy = jest.spyOn(AbortSignal, 'timeout');
      await client.json('GET', '/api/agents');
      expect(spy).toHaveBeenCalledWith(30000);
      expect(fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
      spy.mockRestore();
    });

    it('a slow body read is a timeout too', async () => {
      const slowBody = (url, init) =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: () =>
            new Promise((_r, reject) =>
              init.signal.addEventListener('abort', () => reject(init.signal.reason)),
            ),
        });
      const { client } = make(slowBody, { timeoutMs: 20 });
      await expect(client.json('GET', '/a')).rejects.toMatchObject({ code: 'libre_timeout' });
    });
  });

  it('sets Content-Type only for json bodies, never for form', async () => {
    const { client, fetch } = make(async () => jsonRes({}));
    await client.json('GET', '/a');
    await client.json('POST', '/b', { body: { x: 1 }, query: { q: 'y z' } });
    await client.form('/c', new FormData());
    const [get, post, form] = fetch.mock.calls;
    expect(get[1].headers['Content-Type']).toBeUndefined();
    expect(post[1].headers['Content-Type']).toBe('application/json');
    expect(post[1].body).toBe('{"x":1}');
    expect(post[0]).toBe('http://127.0.0.1:3080/b?q=y+z');
    expect(form[1].headers['Content-Type']).toBeUndefined();
    expect(form[1].method).toBe('POST');
  });

  it('throws LibreError with status and message on a 404 JSON error', async () => {
    const { client } = make(async () => jsonRes({ error: 'Agent not found' }, 404));
    const err = await client.json('GET', '/api/agents/x').catch((e) => e);
    expect(err).toBeInstanceOf(LibreError);
    expect(err.status).toBe(404);
    expect(err.message).toBe('Agent not found');
  });

  it('throws libre_rejected for a 200 handleError SSE body', async () => {
    const { client } = make(async () =>
      sseRes('event: error\ndata: {"message":"Illegal request"}\n\n'),
    );
    const err = await client.json('POST', '/api/x', { body: {} }).catch((e) => e);
    expect(err).toBeInstanceOf(LibreError);
    expect(err.code).toBe('libre_rejected');
    expect(err.message).toContain('Illegal request');
  });

  it('throws libre_rejected for a 200 denyRequest created+final error body (form too)', async () => {
    const body =
      'event: message\ndata: {"message":{"text":"hi"},"created":true}\n\n' +
      'event: message\ndata: {"final":true,"error":true,"text":"Moderated"}\n\n';
    const { client } = make(async () => sseRes(body));
    for (const p of [
      client.json('POST', '/api/x', { body: {} }),
      client.form('/api/y', new FormData()),
    ]) {
      const err = await p.catch((e) => e);
      expect(err).toBeInstanceOf(LibreError);
      expect(err.code).toBe('libre_rejected');
      expect(err.message).toContain('Moderated');
    }
  });

  it.each([
    ['{"message":"Illegal request"}', 'Illegal request'],
    ['{"error":"Banned"}', 'Banned'],
  ])('keeps the reason from an error frame %s', async (data, expected) => {
    const { client } = make(async () => sseRes(`event: error\ndata: ${data}\n\n`));
    const err = await client.json('GET', '/x').catch((e) => e);
    expect(err.code).toBe('libre_rejected');
    expect(err.message).toContain(expected);
  });

  it('omits X-Forwarded-For without a caller ip and skips undefined query values', async () => {
    const { client, fetch } = make(async () => jsonRes({}), { callerIp: undefined });
    await client.json('GET', '/x', { query: { a: undefined, b: '1' } });
    expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:3080/x?b=1');
    expect(fetch.mock.calls[0][1].headers['X-Forwarded-For']).toBeUndefined();
  });

  it('listAll follows cursors across 3 pages and never resends a cursor', async () => {
    const pages = [
      { data: [1, 2], has_more: true, after: 'c1' },
      { data: [3], has_more: true, after: 'c2' },
      { data: [4], has_more: false, after: 'c2' },
    ];
    let i = 0;
    const { client, fetch } = make(async () => jsonRes(pages[i++]));
    expect(await client.listAll('/api/agents', 'data')).toEqual([1, 2, 3, 4]);
    const urls = fetch.mock.calls.map((c) => c[0]);
    expect(urls[0]).toBe('http://127.0.0.1:3080/api/agents?limit=100');
    expect(urls[1]).toContain('cursor=c1');
    expect(urls[2]).toContain('cursor=c2');
    expect(urls[1]).toContain('limit=100');
  });

  it('listAll reads page[itemsKey] and stops if the server repeats the cursor', async () => {
    const { client, fetch } = make(async () =>
      jsonRes({ items: [9], has_more: true, after: 'same' }),
    );
    const out = await client.listAll('/api/x', 'items');
    expect(out).toEqual([9, 9]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('stream yields parsed frames across chunk boundaries', async () => {
    const enc = new TextEncoder();
    const chunks = [
      'event: mess',
      'age\ndata: {"a":',
      '1}\n\nevent: error\nda',
      'ta: {"m":"x"}\n\n',
    ];
    const body = new ReadableStream({
      start(c) {
        chunks.forEach((s) => c.enqueue(enc.encode(s)));
        c.close();
      },
    });
    const { client, fetch } = make(async () => new Response(body, { status: 200 }));
    const out = [];
    for await (const f of client.stream('/api/agents/chat/stream/abc')) out.push(f);
    expect(out).toEqual([
      { event: 'message', data: { a: 1 } },
      { event: 'error', data: { m: 'x' } },
    ]);
    expect(fetch.mock.calls[0][1].headers.Accept).toBe('text/event-stream');
  });

  it('stream passes the AbortSignal to fetch and ends cleanly when aborted', async () => {
    const enc = new TextEncoder();
    const { client, fetch } = make(
      async (_url, init) =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc.encode('data: {"a":1}\n\n'));
              init.signal.addEventListener('abort', () =>
                c.error(new DOMException('aborted', 'AbortError')),
              );
            },
          }),
          { status: 200 },
        ),
    );
    const controller = new AbortController();
    const it = client.stream('/s', { signal: controller.signal })[Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ done: false, value: { event: 'message', data: { a: 1 } } });
    const pendingNext = it.next();
    controller.abort();
    await expect(pendingNext).resolves.toEqual({ done: true, value: undefined });
    expect(fetch.mock.calls[0][1].signal).toBe(controller.signal);
  });

  it('stream ends cleanly when aborted before the response arrives', async () => {
    const controller = new AbortController();
    controller.abort();
    const { client } = make(async (_url, init) => {
      init.signal.throwIfAborted();
      return new Response('', { status: 200 });
    });
    const it = client.stream('/s', { signal: controller.signal })[Symbol.asyncIterator]();
    await expect(it.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it('stream throws LibreError on a non-2xx open', async () => {
    const { client } = make(async () => jsonRes({ error: 'nope' }, 403));
    const it = client.stream('/s')[Symbol.asyncIterator]();
    const err = await it.next().catch((e) => e);
    expect(err).toBeInstanceOf(LibreError);
    expect(err.status).toBe(403);
  });
});
