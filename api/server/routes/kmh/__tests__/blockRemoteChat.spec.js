const express = require('express');
const { loopbackRequest, closeLoopbackServers } = require('~/test/loopback');
const blockRemoteChat = require('../blockRemoteChat');

const blocked = {
  error: {
    code: 'remote_chat_disabled',
    message: 'Disabled on KMH: use the team MCP (/mcp).',
  },
};

function serve() {
  const app = express();
  app.use(blockRemoteChat);
  app.use((_req, res) => res.json({ passed: true }));
  return loopbackRequest(app);
}

afterEach(closeLoopbackServers);

describe('blockRemoteChat', () => {
  it.each([
    '/v1/chat/completions',
    '/v1/chat/completions/',
    '/v1/Chat/Completions',
    '/v1/responses',
    '/v1/responses/',
    '/v1/RESPONSES',
  ])('blocks POST %s', async (path) => {
    const res = await (await serve()).post(path).send({});
    expect(res.status).toBe(403);
    expect(res.body).toEqual(blocked);
  });

  it('blocks POST under /v1/responses/', async () => {
    const res = await (await serve()).post('/v1/responses/resp_1/cancel').send({});
    expect(res.status).toBe(403);
    expect(res.body).toEqual(blocked);
  });

  it('passes GET /v1/models', async () => {
    const res = await (await serve()).get('/v1/models');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ passed: true });
  });

  it('passes GET /v1/responses', async () => {
    const res = await (await serve()).get('/v1/responses');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ passed: true });
  });

  it('passes POST /chat/agents', async () => {
    const res = await (await serve()).post('/chat/agents').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ passed: true });
  });
});
