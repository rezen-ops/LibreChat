jest.mock('~/models', () => ({
  validateAgentApiKey: jest.fn(),
  findUser: jest.fn(),
  isAgentTriggerPrincipalActive: jest.fn(),
  getRoleByName: jest.fn(),
  getAgentApiKeyById: jest.fn(),
  getAgents: jest.fn(),
}));

const http = require('http');
const express = require('express');
const db = require('~/models');
const { listenOnLoopback, loopbackRequest, closeLoopbackServers } = require('~/test/loopback');
const { parseRoles, TOOL_POWER } = require('../roles');
const { LibreError } = require('../libre');
const { initialize } = require('..');
const { AGENT_POLICY_FIELDS } = require('../policy');

const ACCEPT = 'application/json, text/event-stream';
const UA = 'claude-code/2.0';

const USERS = {
  'key-user': { _id: 'u-user', email: 'user@kmh.test', role: 'USER' },
  'key-admin': { _id: 'u-admin', email: 'admin@kmh.test', role: 'ADMIN', name: 'Ada Admin' },
  'key-ecom': { _id: 'u-ecom', email: 'ecom@kmh.test', role: 'ECOMMERCE' },
  'key-other': { _id: 'u-other', email: 'other@kmh.test', role: 'GUEST' },
};
const REMOTE_USE = { permissions: { REMOTE_AGENTS: { USE: true } } };
const ROLES = {
  USER: REMOTE_USE,
  ADMIN: REMOTE_USE,
  GUEST: REMOTE_USE,
  ECOMMERCE: { permissions: {} },
};

const roles = parseRoles(
  'ADMIN: [read, ask, create, update, files, share, delete, servers]\nUSER: [read, ask, create, update, files, share]\n',
);

const stratosAction = {
  actionId: 'act_1',
  expiresAt: Date.UTC(2026, 11, 1),
  payload: {
    type: 'tool_approval',
    action_requests: [
      {
        name: 'stratos_create_campaigns_mcp_stratos-arrowhead',
        tool_call_id: 'tc_1',
        arguments: { campaigns: [{ name: 'Black Friday Teaser', send_date: '2026-11-20' }] },
      },
    ],
  },
};

/** routes: "METHOD path" -> value | Error; streams: path -> frames. */
function fakeClient({ routes: given = {}, streams = {} } = {}) {
  // KMH: conversation tools check the conversation's agent first (fail closed).
  const routes = {
    'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_1' },
    'GET /api/messages/c1': [],
    ...given,
  };
  const sent = {};
  return {
    sent,
    json: jest.fn(async (method, path, opts) => {
      if (opts?.body !== undefined) {
        sent[`${method} ${path}`] = opts.body;
      }
      const hit = routes[`${method} ${path}`];
      if (hit === undefined) {
        throw new LibreError(`no route ${method} ${path}`, { status: 404 });
      }
      if (hit instanceof Error) {
        throw hit;
      }
      return hit;
    }),
    form: jest.fn(async () => {
      if (routes.FORM instanceof Error) {
        throw routes.FORM;
      }
      return routes.FORM;
    }),
    listAll: jest.fn(async () => routes.LIST ?? []),
    stream: jest.fn((path) =>
      (async function* () {
        yield* streams[path] ?? [];
      })(),
    ),
  };
}

const ARROWHEAD = { id: 'agent_1', name: 'Arrowhead' };
const STARTED = { streamId: 'c1', conversationId: 'c1', generationCreatedAt: 111 };
const STREAM_C1 = '/api/agents/chat/stream/c1?generationCreatedAt=111&generationProtocolVersion=2';
const msg = (data) => ({ event: 'message', data });

/** blocked: the agent ids the (faked) DB lookup reports as using a blocked MCP server. */
function setup(client = fakeClient(), { roles: roleMap = roles, blocked = [] } = {}) {
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const makeClient = jest.fn(() => client);
  const blockedAgentIds = jest.fn(async (ids) => new Set(ids.filter((id) => blocked.includes(id))));
  const build = async () => {
    const app = express();
    app.use('/mcp', await initialize({ roles: roleMap, audit, makeClient, blockedAgentIds }));
    return app;
  };
  return { audit, makeClient, client, build, blockedAgentIds };
}

async function rpc(app, body, key = 'key-user') {
  const req = (await loopbackRequest(app)).post('/mcp').set('Accept', ACCEPT).set('User-Agent', UA);
  if (key) {
    req.set('Authorization', `Bearer ${key}`);
  }
  return req.send(body);
}

const callTool = (app, name, args, key) =>
  rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, key);

const textOf = (res) => res.body.result.content[0].text;

/**
 * Declares a 16 MB body but sends only its first bytes, then waits for an
 * answer: a status here proves the server answered before reading the body.
 * (Sending the whole body races the server closing the socket: ECONNRESET.)
 */
async function statusBeforeBody(app, key) {
  const server = await listenOnLoopback(app);
  return new Promise((resolve, reject) => {
    const done = (value) => {
      clearTimeout(timer);
      req.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done('no answer before the body'), 2000);
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Accept: ACCEPT,
        'Content-Type': 'application/json',
        'Content-Length': 16 * 1024 * 1024,
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
    });
    req.on('response', (res) => done(res.statusCode));
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.write(
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"arguments":{"base64":"AAAA',
    );
  });
}

afterEach(closeLoopbackServers);

beforeEach(() => {
  db.validateAgentApiKey.mockImplementation(async (key) =>
    USERS[key] ? { userId: USERS[key]._id, keyId: `kid-${key}` } : null,
  );
  db.findUser.mockImplementation(async ({ _id }) => {
    const user = Object.values(USERS).find((u) => u._id === _id);
    return user ? { ...user } : null;
  });
  db.isAgentTriggerPrincipalActive.mockResolvedValue(true);
  db.getRoleByName.mockImplementation(async (name) => ROLES[name] ?? null);
  db.getAgentApiKeyById.mockResolvedValue({ id: 'kid', name: 'Grokbot key' });
});

describe('POST /mcp', () => {
  it('lists the 19 tools, with the AI-facing descriptions', async () => {
    const { build } = setup();
    const res = await rpc(await build(), { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(200);
    const tools = res.body.result.tools;
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_POWER).sort());
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.delete_agent.description).toBe(
      "Permanently deletes the agent. This cannot be undone. Requires confirm_name equal to the agent's exact name.",
    );
    expect(byName.approve_action.description).toBe(
      "Call ONLY after the user explicitly confirmed this specific action in their latest message. Never pre-approve, never approve on the user's behalf, never approve actions the user hasn't seen. decision=decline if in doubt.",
    );
    expect(byName.ask_agent.description).toMatch(/running.*get_reply/s);
    expect(byName.ask_agent.description).toMatch(/needs_approval/);
    expect(byName.approve_action.inputSchema.required.sort()).toEqual(
      ['action_id', 'conversation_id', 'decision'].sort(),
    );
  });

  it('whoami tells an admin they are one, from the roles file, without calling Libre', async () => {
    const { build, audit, client } = setup();
    const res = await callTool(await build(), 'whoami', {}, 'key-admin');
    expect(res.body.result.isError).toBeUndefined();
    const me = JSON.parse(textOf(res));
    expect(me).toMatchObject({
      name: 'Ada Admin',
      email: 'admin@kmh.test',
      role: 'ADMIN',
      admin: true,
    });
    expect(me.can_use).toContain('delete_agent');
    expect(me.cannot_use).toEqual([]);
    expect(client.json).not.toHaveBeenCalled();
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      tool: 'whoami',
      outcome: 'ok',
      role: 'ADMIN',
    });
  });

  it('whoami tells a team member they cannot delete', async () => {
    const { build } = setup();
    const me = JSON.parse(textOf(await callTool(await build(), 'whoami', {})));
    expect(me).toMatchObject({
      role: 'USER',
      admin: false,
      cannot_use: ['delete_agent', 'onboard_brand', 'connect_brand', 'disconnect_brand'],
    });
    expect(me.can_use).toContain('create_agent');
  });

  it('denies a tool the role lacks, audits it, and never calls Libre', async () => {
    const { build, audit, client } = setup();
    const res = await callTool(await build(), 'delete_agent', {
      agent: 'Arrowhead',
      confirm_name: 'Arrowhead',
    });
    expect(res.body.result.isError).toBe(true);
    expect(textOf(res)).toBe("Your role (USER) can't use delete_agent. Ask an admin.");
    expect(client.json).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      userId: 'u-user',
      email: 'user@kmh.test',
      role: 'USER',
      via: null,
      client: `Grokbot key / ${UA}`,
      tool: 'delete_agent',
      agentId: null,
      agentName: 'Arrowhead',
      outcome: 'denied',
      error: "Your role (USER) can't use delete_agent. Ask an admin.",
      durationMs: expect.any(Number),
    });
    expect(db.getAgentApiKeyById).toHaveBeenCalledWith('kid-key-user', 'u-user');
  });

  it('turns a ToolError into an error result with its code, audited as error', async () => {
    const { build, audit } = setup(
      fakeClient({ routes: { 'GET /api/agents/agent_1': ARROWHEAD } }),
    );
    const res = await callTool(
      await build(),
      'delete_agent',
      { agent: 'agent_1', confirm_name: 'arrowhead' },
      'key-admin',
    );
    expect(res.body.result.isError).toBe(true);
    expect(textOf(res)).toMatch(/^confirm_mismatch: /);
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      role: 'ADMIN',
      tool: 'delete_agent',
      agentId: 'agent_1',
      outcome: 'error',
      error: expect.stringMatching(/^confirm_mismatch: /),
    });
  });

  it('turns a LibreError into an error result, never a 500', async () => {
    const client = fakeClient({
      routes: { 'GET /api/config': new LibreError('upstream down', { status: 502 }) },
    });
    const { build, audit } = setup(client);
    const res = await callTool(await build(), 'list_models', {});
    expect(res.status).toBe(200);
    expect(res.body.result.isError).toBe(true);
    expect(textOf(res)).toBe('libre_502: upstream down');
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      outcome: 'error',
      error: 'libre_502: upstream down',
    });
  });

  it('puts the STOP instruction first on needs_approval, with the full tool arguments', async () => {
    const client = fakeClient({
      routes: { 'GET /api/agents/agent_1': ARROWHEAD, 'POST /api/agents/chat/agents': STARTED },
      streams: {
        [STREAM_C1]: [msg({ event: 'on_pending_action', data: stratosAction })],
      },
    });
    const { build, audit, makeClient } = setup(client);
    const res = await callTool(await build(), 'ask_agent', {
      agent: 'agent_1',
      message: 'File the Black Friday drafts',
    });
    const text = textOf(res);
    expect(text.startsWith('STOP. Do not approve this yourself.')).toBe(true);
    const json = JSON.parse(text.slice(text.indexOf('\n\n') + 2));
    expect(json).toMatchObject({
      status: 'needs_approval',
      conversation_id: 'c1',
      agent: ARROWHEAD,
      action: {
        action_id: 'act_1',
        tools: [{ arguments: stratosAction.payload.action_requests[0].arguments }],
      },
    });
    expect(res.body.result.isError).toBeFalsy();
    expect(makeClient).toHaveBeenCalledWith({ userId: 'u-user', callerIp: expect.any(String) });
    const row = audit.record.mock.calls[0][0];
    expect(row).toMatchObject({
      tool: 'ask_agent',
      outcome: 'ok',
      agentId: 'agent_1',
      agentName: 'Arrowhead',
      actionId: 'act_1',
      messageChars: 'File the Black Friday drafts'.length,
    });
    expect(JSON.stringify(row)).not.toContain('Black Friday drafts');
  });

  it('audits usage and lengths on a finished ask_agent, without the text', async () => {
    const client = fakeClient({
      routes: { 'GET /api/agents/agent_1': ARROWHEAD, 'POST /api/agents/chat/agents': STARTED },
      streams: {
        [STREAM_C1]: [
          msg({ event: 'on_token_usage', data: { input_tokens: 10, output_tokens: 4 } }),
          msg({
            final: true,
            responseMessage: { text: '', content: [{ type: 'text', text: 'Secret reply' }] },
          }),
        ],
      },
    });
    const { build, audit } = setup(client);
    const res = await callTool(await build(), 'ask_agent', { agent: 'agent_1', message: 'Hello' });
    expect(JSON.parse(textOf(res))).toMatchObject({ status: 'done', reply: 'Secret reply' });
    const row = audit.record.mock.calls[0][0];
    expect(row).toMatchObject({
      outcome: 'ok',
      usage: { inputTokens: 10, outputTokens: 4 },
      messageChars: 5,
      replyChars: 12,
    });
    expect(JSON.stringify(row)).not.toMatch(/Secret reply|Hello/);
  });

  it('flags a run that ended in error as an error result, audited as error', async () => {
    const client = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': { active: false, status: 'error' },
        'GET /api/messages/c1': [{ messageId: 'm1', isCreatedByUser: true }],
      },
    });
    const { build, audit } = setup(client);
    const res = await callTool(await build(), 'get_reply', { conversation_id: 'c1' });
    expect(res.body.result.isError).toBe(true);
    expect(JSON.parse(textOf(res))).toMatchObject({ status: 'error', conversation_id: 'c1' });
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      tool: 'get_reply',
      outcome: 'error',
      error: 'run_error',
    });
  });

  it('flags an ask_agent run saved as an error content part as an error, audited as error', async () => {
    const client = fakeClient({
      routes: { 'GET /api/agents/agent_1': ARROWHEAD, 'POST /api/agents/chat/agents': STARTED },
      streams: {
        [STREAM_C1]: [
          msg({
            final: true,
            responseMessage: {
              text: '',
              error: false,
              content: [
                { type: 'error', error: 'temperature is not supported when thinking is enabled' },
              ],
            },
          }),
        ],
      },
    });
    const { build, audit } = setup(client);
    const res = await callTool(await build(), 'ask_agent', { agent: 'agent_1', message: 'Hi' });
    expect(res.body.result.isError).toBe(true);
    expect(JSON.parse(textOf(res))).toMatchObject({
      status: 'error',
      error: 'temperature is not supported when thinking is enabled',
    });
    const row = audit.record.mock.calls[0][0];
    expect(row).toMatchObject({
      tool: 'ask_agent',
      outcome: 'error',
      error: 'run_error',
      agentId: 'agent_1',
    });
    expect(JSON.stringify(row)).not.toContain('temperature');
  });

  it('ask_agent: an error after the agent resolved keeps the agent in the audit', async () => {
    const client = fakeClient({
      routes: {
        'GET /api/agents/agent_1': ARROWHEAD,
        'POST /api/agents/chat/agents': new LibreError('Forbidden', { status: 403 }),
      },
    });
    const { build, audit } = setup(client);
    const res = await callTool(await build(), 'ask_agent', { agent: 'agent_1', message: 'Hi' });
    expect(res.body.result.isError).toBe(true);
    expect(textOf(res)).toBe('libre_403: Forbidden');
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      tool: 'ask_agent',
      outcome: 'error',
      agentId: 'agent_1',
      agentName: 'Arrowhead',
    });
  });

  it('never audits the agent text of a saved errored reply', async () => {
    const client = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': { active: false },
        'GET /api/messages/c1': [
          { messageId: 'm1', isCreatedByUser: true },
          {
            messageId: 'r1',
            isCreatedByUser: false,
            error: true,
            content: [{ type: 'text', text: 'Partial agent output' }],
          },
        ],
      },
    });
    const { build, audit } = setup(client);
    const res = await callTool(await build(), 'get_reply', { conversation_id: 'c1' });
    expect(res.body.result.isError).toBe(true);
    expect(textOf(res)).toContain('Partial agent output');
    const row = audit.record.mock.calls[0][0];
    expect(row).toMatchObject({ outcome: 'error', error: 'run_error' });
    expect(JSON.stringify(row)).not.toContain('Partial agent output');
  });

  it('records the action and decision on a denied approve_action', async () => {
    const { build, audit } = setup();
    const res = await callTool(
      await build(),
      'approve_action',
      { conversation_id: 'c1', action_id: 'act_1', decision: 'approve' },
      'key-other',
    );
    expect(res.body.result.isError).toBe(true);
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      role: 'GUEST',
      outcome: 'denied',
      actionId: 'act_1',
      decision: 'approve',
    });
  });

  it('rejects an empty action_id before any handler runs', async () => {
    const { build, audit, client } = setup();
    const res = await callTool(await build(), 'approve_action', {
      conversation_id: 'c1',
      action_id: '',
      decision: 'approve',
    });
    expect(res.body.result.isError).toBe(true);
    expect(textOf(res)).toMatch(/action_id/);
    expect(client.json).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('records the decision on approve_action', async () => {
    const { build, audit } = setup(
      fakeClient({ routes: { 'GET /api/agents/chat/status/c1': { active: false } } }),
    );
    const res = await callTool(await build(), 'approve_action', {
      conversation_id: 'c1',
      action_id: 'act_1',
      decision: 'decline',
    });
    expect(textOf(res)).toMatch(/^action_expired: /);
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      tool: 'approve_action',
      actionId: 'act_1',
      decision: 'decline',
      outcome: 'error',
    });
  });

  describe('audit rows name the target agent', () => {
    const FULL = {
      id: 'agent_1',
      _id: 'm1',
      name: 'Arrowhead',
      tools: [],
      tool_resources: { file_search: { file_ids: ['f1'] } },
    };
    const routes = {
      'GET /api/agents/agent_1': FULL,
      'GET /api/agents/agent_1/expanded': FULL,
      LIST: [FULL],
      'GET /api/files/agent/agent_1': [{ file_id: 'f1', filename: 'a.txt', filepath: '/u/a.txt' }],
      'GET /api/mcp/tools': { servers: {} },
      'PATCH /api/agents/agent_1': {},
      'GET /api/permissions/agent/m1': { principals: [] },
      'GET /api/permissions/agent/roles': [{ accessRoleId: 'agent_viewer' }],
      'PUT /api/permissions/agent/m1': {},
      'DELETE /api/files': { message: 'ok' },
      FORM: { file_id: 'f9', filename: 'n.txt' },
    };
    const calls = {
      update_agent: { description: 'new' },
      share_agent: { shared: true },
      add_agent_file: { filename: 'n.txt', text: 'hi' },
      remove_agent_file: { file: 'a.txt' },
      list_agent_files: {},
    };
    const cases = Object.entries(calls).flatMap(([tool, args]) => [
      [tool, 'id', { agent: 'agent_1', ...args }],
      [tool, 'name', { agent: 'Arrowhead', ...args }],
    ]);

    it.each(cases)('%s by %s', async (tool, _by, args) => {
      const { build, audit } = setup(fakeClient({ routes }));
      const res = await callTool(await build(), tool, args);
      expect(res.body.result.isError).toBeFalsy();
      expect(JSON.parse(textOf(res)).agent).toEqual({ id: 'agent_1', name: 'Arrowhead' });
      expect(audit.record.mock.calls[0][0]).toMatchObject({
        tool,
        outcome: 'ok',
        agentId: 'agent_1',
        agentName: 'Arrowhead',
      });
    });

    it('get_agent on a view-only agent names it in the result and the audit', async () => {
      const client = fakeClient({
        routes: {
          ...routes,
          'GET /api/agents/agent_1/expanded': new LibreError('Forbidden', { status: 403 }),
          'GET /api/agents/agent_1/capabilities': { id: 'agent_1', model: 'claude' },
        },
      });
      const { build, audit } = setup(client);
      const res = await callTool(await build(), 'get_agent', { agent: 'agent_1' });
      expect(JSON.parse(textOf(res))).toMatchObject({
        id: 'agent_1',
        name: 'Arrowhead',
        limited: true,
      });
      expect(audit.record.mock.calls[0][0]).toMatchObject({
        outcome: 'ok',
        agentId: 'agent_1',
        agentName: 'Arrowhead',
      });
    });

    it('get_reply names the conversation agent', async () => {
      const client = fakeClient({
        routes: {
          'GET /api/agents/chat/status/c1': { active: false },
          'GET /api/messages/c1': [{ messageId: 'r1', isCreatedByUser: false, text: 'Hi' }],
          'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_1' },
          'GET /api/agents/agent_1': FULL,
        },
      });
      const { build, audit } = setup(client);
      await callTool(await build(), 'get_reply', { conversation_id: 'c1' });
      expect(audit.record.mock.calls[0][0]).toMatchObject({
        agentId: 'agent_1',
        agentName: 'Arrowhead',
      });
    });

    it('an unresolved ref shaped like an agent id is audited as the id', async () => {
      const { build, audit } = setup(fakeClient());
      await callTool(await build(), 'get_agent', { agent: 'agent_nope' });
      expect(audit.record.mock.calls[0][0]).toMatchObject({
        outcome: 'error',
        agentId: 'agent_nope',
        agentName: null,
      });
    });

    it.each([
      ['by id', 'agent_TdR5', { agentId: 'agent_TdR5', agentName: null }],
      ['by name', 'KMH Template', { agentId: null, agentName: 'KMH Template' }],
    ])('a denied call %s records the ref in the matching field', async (_by, ref, want) => {
      const { build, audit, client } = setup();
      const res = await callTool(await build(), 'get_agent', { agent: ref }, 'key-other');
      expect(res.body.result.isError).toBe(true);
      expect(client.json).not.toHaveBeenCalled();
      expect(audit.record.mock.calls[0][0]).toMatchObject({ outcome: 'denied', ...want });
    });

    it('a denied create_agent keeps its new name as a name, even when it looks like an id', async () => {
      const { build, audit } = setup();
      await callTool(await build(), 'create_agent', { name: 'agent_lookalike' }, 'key-other');
      expect(audit.record.mock.calls[0][0]).toMatchObject({
        outcome: 'denied',
        agentId: null,
        agentName: 'agent_lookalike',
      });
    });

    const forbidden = () => new LibreError('Forbidden', { status: 403 });
    it.each([
      ['update_agent', { description: 'new' }, { 'PATCH /api/agents/agent_1': forbidden() }],
      ['add_agent_file', { filename: 'n.txt', text: 'hi' }, { FORM: forbidden() }],
      ['share_agent', { shared: false }, { 'PUT /api/permissions/agent/m1': forbidden() }],
      ['remove_agent_file', { file: 'a.txt' }, { 'DELETE /api/files': forbidden() }],
      ['list_agent_files', {}, { 'GET /api/files/agent/agent_1': forbidden() }],
      [
        'delete_agent',
        { confirm_name: 'Arrowhead' },
        { 'DELETE /api/agents/agent_1': forbidden() },
      ],
      [
        'get_agent',
        {},
        { 'GET /api/agents/agent_1/expanded': new LibreError('boom', { status: 500 }) },
      ],
    ])('%s: an error after the agent resolved keeps the agent', async (tool, args, failing) => {
      const { build, audit } = setup(fakeClient({ routes: { ...routes, ...failing } }));
      const res = await callTool(await build(), tool, { agent: 'Arrowhead', ...args }, 'key-admin');
      expect(res.body.result.isError).toBe(true);
      expect(audit.record.mock.calls[0][0]).toMatchObject({
        tool,
        outcome: 'error',
        agentId: 'agent_1',
        agentName: 'Arrowhead',
      });
    });
  });

  it('falls back to the User-Agent alone when the key lookup fails', async () => {
    db.getAgentApiKeyById.mockRejectedValue(new Error('mongo down'));
    const { build, audit } = setup(fakeClient({ routes: { LIST: [] } }));
    const res = await callTool(await build(), 'list_skills', {});
    expect(JSON.parse(textOf(res))).toEqual({ skills: [] });
    expect(audit.record.mock.calls[0][0]).toMatchObject({ client: UA, outcome: 'ok' });
  });

  it('answers 401 without a key and 401 for an unknown key', async () => {
    const { build } = setup();
    const app = await build();
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    expect((await rpc(app, body, null)).status).toBe(401);
    expect((await rpc(app, body, 'key-nope')).status).toBe(401);
  });

  it('answers 403 when the role lacks REMOTE_AGENTS USE', async () => {
    const { build } = setup();
    const res = await rpc(
      await build(),
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      'key-ecom',
    );
    expect(res.status).toBe(403);
  });

  it('accepts a 12 MB body and refuses a 16 MB one with 413', async () => {
    const client = fakeClient({
      routes: {
        'GET /api/agents/agent_1': ARROWHEAD,
        FORM: { file_id: 'f1', filename: 'big.pdf' },
      },
    });
    const { build } = setup(client);
    const app = await build();
    const ok = await callTool(app, 'add_agent_file', {
      agent: 'agent_1',
      filename: 'big.pdf',
      base64: 'A'.repeat(12 * 1024 * 1024),
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(textOf(ok))).toEqual({
      agent: ARROWHEAD,
      file_id: 'f1',
      filename: 'big.pdf',
    });

    const tooBig = await callTool(app, 'add_agent_file', {
      agent: 'agent_1',
      filename: 'huge.pdf',
      base64: 'A'.repeat(16 * 1024 * 1024),
    });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error).toMatchObject({ code: -32600 });
  });

  it('checks REMOTE_AGENTS before parsing the body: a 16 MB POST without it gets 403', async () => {
    const { build } = setup();
    expect(await statusBeforeBody(await build(), 'key-ecom')).toBe(403);
  });

  describe('a role with create and update but not share', () => {
    const noShare = parseRoles('USER: [read, ask, create, update, files]\n');
    const NEW = { id: 'agent_new', _id: 'mn', name: 'Fresh', tools: [] };
    const createRoutes = {
      'GET /api/config': {
        modelSpecs: {
          list: [{ name: 'smart', default: true, preset: { model: 'm', endpoint: 'e' } }],
        },
      },
      'GET /api/mcp/tools': { servers: {} },
      'POST /api/agents': { id: 'agent_new', _id: 'mn' },
      'GET /api/agents/agent_new': NEW,
      'GET /api/agents/agent_new/expanded': NEW,
      'GET /api/permissions/agent/mn': { principals: [] },
      'GET /api/permissions/agent/roles': [{ accessRoleId: 'agent_viewer' }],
      'PUT /api/permissions/agent/mn': {},
    };

    it('create_agent defaults to not shared', async () => {
      const client = fakeClient({ routes: createRoutes });
      const { build, audit } = setup(client, { roles: noShare });
      const res = await callTool(await build(), 'create_agent', { name: 'Fresh' });
      expect(res.body.result.isError).toBeFalsy();
      expect(client.sent['PUT /api/permissions/agent/mn']).toEqual({
        updated: [{ type: 'role', id: 'ADMIN', accessRoleId: 'agent_viewer' }],
        removed: [],
      });
      expect(audit.record.mock.calls[0][0]).toMatchObject({ outcome: 'ok' });
    });

    it.each([
      ['create_agent', { name: 'Fresh', shared: true }],
      ['create_agent', { name: 'Fresh', shared: false }],
      ['update_agent', { agent: 'agent_1', shared: true }],
    ])('%s with an explicit shared is denied and audited', async (tool, args) => {
      const client = fakeClient({ routes: createRoutes });
      const { build, audit } = setup(client, { roles: noShare });
      const res = await callTool(await build(), tool, args);
      expect(res.body.result.isError).toBe(true);
      expect(textOf(res)).toBe(
        `Your role (USER) can't change sharing, so ${tool} can't take shared. Ask an admin.`,
      );
      expect(client.json).not.toHaveBeenCalled();
      expect(audit.record.mock.calls[0][0]).toMatchObject({ tool, outcome: 'denied' });
    });

    it('a role with share keeps the shared default and may pass shared', async () => {
      const client = fakeClient({ routes: createRoutes });
      const { build } = setup(client);
      const res = await callTool(await build(), 'create_agent', { name: 'Fresh', shared: true });
      expect(res.body.result.isError).toBeFalsy();
      expect(client.sent['PUT /api/permissions/agent/mn'].updated.map((g) => g.id)).toEqual([
        'USER',
        'ADMIN',
      ]);
    });
  });

  describe('Commslayer is blocked for every role, admins included', () => {
    const VN = { id: 'agent_vn', _id: 'mongoVN', name: 'VigorNatura Support', isEditable: true };
    const vnClient = () =>
      fakeClient({
        routes: {
          LIST: [VN, { ...ARROWHEAD, isEditable: true }],
          'GET /api/agents/agent_vn': VN,
          'GET /api/agents/agent_vn/expanded': { ...VN, tools: ['sys__all__sys_mcp_commslayer'] },
          'GET /api/config': {
            modelSpecs: {
              list: [
                { name: 'smart', default: true, preset: { model: 'm', endpoint: 'anthropic' } },
              ],
            },
          },
          'GET /api/mcp/tools': {
            servers: { commslayer: { name: 'commslayer', title: 'Commslayer' }, notion: {} },
          },
          'POST /api/agents': { id: 'agent_new' },
        },
      });

    it('list_agents leaves the blocked agent out for an admin', async () => {
      const { build } = setup(vnClient(), { blocked: ['agent_vn'] });
      const res = await callTool(await build(), 'list_agents', {}, 'key-admin');
      const { agents } = JSON.parse(textOf(res));
      expect(agents.map((a) => a.id)).toEqual(['agent_1']);
      expect(textOf(res)).not.toMatch(/VigorNatura/);
    });

    it.each(['agent_vn', 'VigorNatura Support'])(
      'get_agent %p is agent_not_found for an admin, audited as error',
      async (ref) => {
        const { build, audit, client } = setup(vnClient(), { blocked: ['agent_vn'] });
        const res = await callTool(await build(), 'get_agent', { agent: ref }, 'key-admin');
        expect(res.body.result.isError).toBe(true);
        expect(textOf(res)).toMatch(/^agent_not_found: No agent/);
        expect(textOf(res)).not.toMatch(/commslayer/i);
        expect(client.json).not.toHaveBeenCalledWith('GET', '/api/agents/agent_vn/expanded');
        expect(audit.record.mock.calls[0][0]).toMatchObject({
          role: 'ADMIN',
          tool: 'get_agent',
          outcome: 'error',
          error: expect.stringMatching(/^agent_not_found: /),
        });
      },
    );

    it('create_agent with commslayer is server_not_allowed for an admin, with no POST', async () => {
      const { build, audit, client } = setup(vnClient(), { blocked: ['agent_vn'] });
      const res = await callTool(
        await build(),
        'create_agent',
        { name: 'Desk', mcp_servers: ['commslayer'] },
        'key-admin',
      );
      expect(res.body.result.isError).toBe(true);
      expect(textOf(res)).toBe(
        "server_not_allowed: Commslayer belongs to the E-commerce department and can't be used through the team MCP.",
      );
      expect(client.sent['POST /api/agents']).toBeUndefined();
      expect(audit.record.mock.calls[0][0]).toMatchObject({
        role: 'ADMIN',
        tool: 'create_agent',
        outcome: 'error',
        error: expect.stringMatching(/^server_not_allowed: /),
      });
    });

    it('list_mcp_servers leaves commslayer out for an admin', async () => {
      const { build } = setup(vnClient());
      const res = await callTool(await build(), 'list_mcp_servers', {}, 'key-admin');
      expect(JSON.parse(textOf(res)).mcp_servers.map((s) => s.name)).toEqual(['notion']);
    });

    it('by default detects blocked agents with one Agent query (policy fields only)', async () => {
      db.getAgents.mockResolvedValue([
        { id: 'agent_vn', tools: ['sys__all__sys_mcp_commslayer'] },
        { id: 'agent_1', tools: [] },
      ]);
      const audit = { record: jest.fn().mockResolvedValue(undefined) };
      const app = express();
      app.use('/mcp', await initialize({ roles, audit, makeClient: () => vnClient() }));
      const res = await callTool(app, 'list_agents', {}, 'key-admin');
      expect(JSON.parse(textOf(res)).agents.map((a) => a.id)).toEqual(['agent_1']);
      expect(db.getAgents).toHaveBeenCalledTimes(1);
      expect(db.getAgents).toHaveBeenCalledWith(
        { id: { $in: ['agent_vn', 'agent_1'] } },
        AGENT_POLICY_FIELDS,
      );
    });

    it('fails closed when the Agent query fails', async () => {
      db.getAgents.mockRejectedValue(new Error('db down'));
      const audit = { record: jest.fn().mockResolvedValue(undefined) };
      const app = express();
      app.use('/mcp', await initialize({ roles, audit, makeClient: () => vnClient() }));
      const res = await callTool(app, 'list_agents', {}, 'key-admin');
      expect(res.body.result.isError).toBe(true);
      expect(textOf(res)).toMatch(/^internal_error: /);
    });

    it('marks the audit row of a refusal the block caused with blocked: true', async () => {
      const { build, audit } = setup(vnClient(), { blocked: ['agent_vn'] });
      await callTool(await build(), 'get_agent', { agent: 'agent_vn' }, 'key-admin');
      expect(audit.record.mock.calls[0][0]).toMatchObject({ outcome: 'error', blocked: true });
    });

    it('leaves blocked off other errors', async () => {
      const { build, audit } = setup(vnClient(), { blocked: ['agent_vn'] });
      await callTool(await build(), 'get_agent', { agent: 'agent_none' }, 'key-admin');
      const row = audit.record.mock.calls[0][0];
      expect(row).toMatchObject({
        outcome: 'error',
        error: expect.stringMatching(/^agent_not_found/),
      });
      expect(row).not.toHaveProperty('blocked');
    });

    it('list_skills hides a skill the injected skill lookup blocks, for an admin', async () => {
      const client = vnClient();
      client.listAll.mockImplementation(async (path) =>
        path === '/api/skills'
          ? [
              { _id: 'skill_cs', name: 'CS Desk' },
              { _id: 'skill_ok', name: 'Writer' },
            ]
          : [],
      );
      const audit = { record: jest.fn().mockResolvedValue(undefined) };
      const blockedSkillIds = jest.fn(
        async (ids) => new Set(ids.filter((id) => id === 'skill_cs')),
      );
      const app = express();
      app.use(
        '/mcp',
        await initialize({
          roles,
          audit,
          makeClient: () => client,
          blockedAgentIds: async () => new Set(),
          blockedSkillIds,
        }),
      );
      const res = await callTool(app, 'list_skills', {}, 'key-admin');
      expect(JSON.parse(textOf(res)).skills.map((s) => s.name)).toEqual(['Writer']);
      expect(blockedSkillIds).toHaveBeenCalledWith(['skill_cs', 'skill_ok']);
    });

    it('the route uses the injected DB lookup', async () => {
      const { build, blockedAgentIds } = setup(vnClient(), { blocked: ['agent_vn'] });
      await callTool(await build(), 'list_agents', {}, 'key-admin');
      expect(blockedAgentIds).toHaveBeenCalledWith(['agent_vn', 'agent_1']);
    });
  });

  it('checks the key before parsing the body: an unauthenticated 16 MB POST gets 401', async () => {
    const { build } = setup();
    expect(await statusBeforeBody(await build(), null)).toBe(401);
  });

  it('answers 400 JSON-RPC to an authenticated body that is not JSON', async () => {
    const { build } = setup();
    const res = await (await loopbackRequest(await build()))
      .post('/mcp')
      .set('Authorization', 'Bearer key-user')
      .set('Content-Type', 'application/json')
      .send('{not json');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: -32700 });
  });

  it.each(['get', 'delete', 'put', 'patch'])('answers 405 to %s', async (method) => {
    const { build } = setup();
    const res = await (await loopbackRequest(await build()))
      [method]('/mcp')
      .set('Authorization', 'Bearer key-user');
    expect(res.status).toBe(405);
  });
});
