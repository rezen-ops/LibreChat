const { LibreError } = require('../libre');
const { ToolError } = require('../agents');
const { askAgent, getReply, approveAction, APPROVAL_INSTRUCTION } = require('../chat');

const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const START = 'POST /api/agents/chat/agents';
const RESUME = 'POST /api/agents/chat/resume';
const STREAM_C1 = '/api/agents/chat/stream/c1?generationCreatedAt=111&generationProtocolVersion=2';
const RESUME_STREAM_C1 = '/api/agents/chat/stream/c1?resume=true&generationProtocolVersion=2';

/** Waits until the stream's AbortSignal fires, then ends the stream. */
const HANG = Symbol('hang');

/**
 * Hand-written fake: routes maps "METHOD path" to a value, an Error or a
 * function of the request options; streams maps a path to scripted frames.
 */
function fakeClient({ routes: given = {}, streams = {} } = {}) {
  // KMH: every conversation tool first checks the conversation's agent (and
  // its messages' agents) against the Commslayer block; default to an allowed one.
  const routes = {
    'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_1' },
    'GET /api/messages/c1': [],
    ...given,
  };
  const calls = [];
  const signals = [];
  return {
    // KMH: no agent uses a blocked MCP server here (blocked.spec.js covers that).
    blockedAgentIds: jest.fn(async () => new Set()),
    blockedSkillIds: jest.fn(async () => new Set()),
    calls,
    signals,
    json: jest.fn(async (method, path, opts = {}) => {
      calls.push({ method, path, body: opts.body });
      const hit = routes[`${method} ${path}`];
      if (hit === undefined) {
        throw new LibreError(`no route ${method} ${path}`, { status: 404 });
      }
      if (hit instanceof Error) {
        throw hit;
      }
      return typeof hit === 'function' ? hit(opts) : hit;
    }),
    listAll: jest.fn(async () => []),
    stream: jest.fn((path, { signal } = {}) => {
      calls.push({ method: 'STREAM', path });
      signals.push(signal);
      const script = streams[path];
      return (async function* () {
        if (script instanceof Error) {
          throw script;
        }
        for (const item of script ?? []) {
          if (item === HANG) {
            await new Promise((resolve) => {
              if (signal?.aborted) {
                return resolve();
              }
              signal?.addEventListener('abort', resolve);
            });
            return;
          }
          yield item;
        }
      })();
    }),
  };
}

const posted = (c, route) =>
  c.calls.filter((x) => `${x.method} ${x.path}` === route).map((x) => x.body);

const msg = (data) => ({ event: 'message', data });
const usage = (input_tokens, output_tokens) =>
  msg({ event: 'on_token_usage', data: { input_tokens, output_tokens, total_tokens: 0 } });
const text = (t) => ({ type: 'text', text: t });
const final = (content, extra = {}) =>
  msg({
    final: true,
    conversation: { conversationId: 'c1' },
    responseMessage: { messageId: 'r1', text: '', content },
    ...extra,
  });
const pending = (action) => msg({ event: 'on_pending_action', data: action });

/** A short settle window, so tests that end on running stay fast. */
const QUICK = { settleMs: 20, settleEveryMs: 5 };
const statusReads = (c) => c.calls.filter((x) => x.path === '/api/agents/chat/status/c1').length;
/** Status route answering `first` for the first `n` reads, then `then`. */
const flips =
  (n, first, then) =>
  (reads = { count: 0 }) =>
  () =>
    ++reads.count <= n ? first : then;

const agentRoute = { 'GET /api/agents/agent_1': { id: 'agent_1', name: 'Arrowhead' } };
const started = {
  streamId: 'c1',
  conversationId: 'c1',
  generationCreatedAt: 111,
  status: 'started',
};

const stratosAction = (over = {}) => ({
  actionId: 'act_1',
  streamId: 'c1',
  conversationId: 'c1',
  createdAt: 1,
  expiresAt: Date.UTC(2026, 11, 1),
  payload: {
    type: 'tool_approval',
    action_requests: [
      {
        name: 'stratos_create_campaigns_mcp_stratos-arrowhead',
        tool_call_id: 'tc_1',
        arguments: {
          campaigns: [
            { name: 'Black Friday Teaser', send_date: '2026-11-20' },
            { name: 'Cyber Monday Last Call', send_date: '2026-12-01', send_time: '09:00' },
          ],
        },
      },
    ],
    review_configs: [
      {
        action_name: 'stratos_create_campaigns_mcp_stratos-arrowhead',
        tool_call_id: 'tc_1',
        allowed_decisions: ['approve', 'reject'],
      },
    ],
  },
  ...over,
});

describe('APPROVAL_INSTRUCTION', () => {
  it('is the exact text from the global constraints', () => {
    expect(APPROVAL_INSTRUCTION).toBe(
      'STOP. Do not approve this yourself. Show the user exactly what will be filed, ask them to confirm, and call `approve_action` only if their next message is an explicit yes to this action. Anything else (silence, "maybe", a new topic, an earlier approval) means decline.',
    );
  });
});

describe('askAgent', () => {
  it('starts a new conversation with NO_PARENT, joins text parts and sums usage', async () => {
    const c = fakeClient({
      routes: { ...agentRoute, [START]: started },
      streams: {
        [STREAM_C1]: [
          msg({ created: true, message: { messageId: 'u1' } }),
          usage(10, 3),
          usage(5, 4),
          final([text('Hi'), { type: 'tool_call', tool_call: {} }, text(' there')]),
        ],
      },
    });
    const result = await askAgent(c, { agent: 'agent_1', message: 'Hello' }, { waitMs: 1000 });
    expect(result).toEqual({
      status: 'done',
      conversation_id: 'c1',
      reply: 'Hi there',
      usage: { inputTokens: 15, outputTokens: 7 },
      agent: { id: 'agent_1', name: 'Arrowhead' },
    });
    const [body] = posted(c, START);
    expect(body).toEqual({
      text: 'Hello',
      endpoint: 'agents',
      agent_id: 'agent_1',
      parentMessageId: NO_PARENT,
      clientRequestId: expect.stringMatching(/^kmh-mcp:[0-9a-f-]{36}$/),
      generationProtocolVersion: 2,
      isContinued: false,
      isRegenerate: false,
    });
    expect(body).not.toHaveProperty('conversationId');
    expect(c.calls.some((x) => x.path.startsWith('/api/agents/chat/status/'))).toBe(false);
  });

  it('continues a conversation from the last non-user message, with its agent', async () => {
    const c = fakeClient({
      routes: {
        ...agentRoute,
        'GET /api/agents/chat/status/c1': { active: false },
        'GET /api/messages/c1': [
          { messageId: 'm1', isCreatedByUser: true },
          { messageId: 'r1', isCreatedByUser: false },
          { messageId: 'm2', isCreatedByUser: true },
          { messageId: 'r2', isCreatedByUser: false },
          { messageId: 'm3', isCreatedByUser: true },
        ],
        'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_conv' },
        'GET /api/agents/agent_conv': { id: 'agent_conv', name: 'Lyra' },
        [START]: started,
      },
      streams: { [STREAM_C1]: [final([text('Again')])] },
    });
    const result = await askAgent(
      c,
      { agent: 'agent_1', message: 'More', conversation_id: 'c1' },
      { waitMs: 1000 },
    );
    expect(result).toMatchObject({
      status: 'done',
      reply: 'Again',
      conversation_id: 'c1',
      agent: { id: 'agent_conv', name: 'Lyra' },
    });
    const [body] = posted(c, START);
    expect(body).toMatchObject({
      conversationId: 'c1',
      parentMessageId: 'r2',
      agent_id: 'agent_conv',
    });
    expect(c.calls[0].path).toBe('/api/agents/chat/status/c1');
  });

  it('names the answering agent by id alone when the caller cannot read it', async () => {
    const c = fakeClient({
      routes: {
        ...agentRoute,
        'GET /api/agents/chat/status/c1': { active: false },
        'GET /api/messages/c1': [{ messageId: 'r1', isCreatedByUser: false }],
        'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_gone' },
        [START]: started,
      },
      streams: { [STREAM_C1]: [final([text('Ok')])] },
    });
    const result = await askAgent(
      c,
      { agent: 'agent_1', message: 'x', conversation_id: 'c1' },
      { waitMs: 1000 },
    );
    expect(result.agent).toEqual({ id: 'agent_gone', name: null });
  });

  it('refuses an unknown conversation without posting', async () => {
    const c = fakeClient({
      routes: {
        ...agentRoute,
        'GET /api/agents/chat/status/c1': { active: false },
        'GET /api/messages/c1': [],
        [START]: started,
      },
    });
    await expect(
      askAgent(c, { agent: 'agent_1', message: 'x', conversation_id: 'c1' }),
    ).rejects.toMatchObject({ code: 'conversation_not_found' });
    expect(posted(c, START)).toHaveLength(0);
  });

  it.each([
    ['running', { active: true, status: 'running' }, /get_reply/],
    [
      'paused',
      { active: true, status: 'requires_action', pendingAction: stratosAction() },
      /approve_action/,
    ],
  ])(
    'throws conversation_busy when %s and never posts the start route',
    async (_label, status, hint) => {
      const c = fakeClient({
        routes: { ...agentRoute, 'GET /api/agents/chat/status/c1': status, [START]: started },
      });
      const err = await askAgent(c, {
        agent: 'agent_1',
        message: 'x',
        conversation_id: 'c1',
      }).catch((e) => e);
      expect(err).toBeInstanceOf(ToolError);
      expect(err.code).toBe('conversation_busy');
      expect(err.message).toMatch(hint);
      expect(err.message).toMatch(/this conversation is still running; use get_reply/);
      expect(posted(c, START)).toHaveLength(0);
    },
  );

  it('pauses on a Stratos filing with a summary naming the brand, count, names and dates', async () => {
    const c = fakeClient({
      routes: { ...agentRoute, [START]: started },
      streams: { [STREAM_C1]: [usage(20, 2), pending(stratosAction()), HANG] },
    });
    const result = await askAgent(c, { agent: 'agent_1', message: 'File them' }, { waitMs: 1000 });
    expect(result.status).toBe('needs_approval');
    expect(result.conversation_id).toBe('c1');
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 2 });
    expect(result.action).toMatchObject({
      action_id: 'act_1',
      expires_at: '2026-12-01T00:00:00.000Z',
      tools: [
        {
          name: 'stratos_create_campaigns_mcp_stratos-arrowhead',
          arguments: stratosAction().payload.action_requests[0].arguments,
        },
      ],
    });
    const { summary } = result.action;
    expect(summary).toMatch(/arrowhead/);
    expect(summary).toMatch(/2 campaigns/);
    expect(summary).toMatch(/Black Friday Teaser.*2026-11-20/);
    expect(summary).toMatch(/Cyber Monday Last Call.*2026-12-01/);
    expect(c.signals[0].aborted).toBe(true);
  });

  it('parses string arguments and falls back to the JSON for other tools, truncated', async () => {
    const action = stratosAction();
    action.payload.action_requests = [
      {
        name: 'stratos_create_campaigns_mcp_stratos-kmh',
        tool_call_id: 'tc_1',
        arguments: JSON.stringify({ campaigns: [{ name: 'Solo', send_date: '2026-12-24' }] }),
      },
      { name: 'web_search', tool_call_id: 'tc_2', arguments: { query: 'x'.repeat(5000) } },
    ];
    const c = fakeClient({
      routes: { ...agentRoute, [START]: started },
      streams: { [STREAM_C1]: [pending(action)] },
    });
    const { action: out } = await askAgent(
      c,
      { agent: 'agent_1', message: 'go' },
      { waitMs: 1000 },
    );
    expect(out.summary).toMatch(/kmh/);
    expect(out.summary).toMatch(/1 campaign\b/);
    expect(out.summary).toMatch(/Solo.*2026-12-24/);
    expect(out.summary).toMatch(/web_search/);
    expect(out.summary).toMatch(/"query":"xxx/);
    expect(out.summary.length).toBeLessThan(2600);
    expect(out.tools[0].arguments).toEqual({
      campaigns: [{ name: 'Solo', send_date: '2026-12-24' }],
    });
  });

  it.each([
    ['the start POST', { [START]: new LibreError('Too many requests', { status: 429 }) }, {}],
    [
      'the stream',
      { [START]: started },
      { [STREAM_C1]: new LibreError('upstream down', { status: 502 }) },
    ],
  ])('an error from %s carries the agent for the audit', async (_label, routes, streams) => {
    const c = fakeClient({ routes: { ...agentRoute, ...routes }, streams });
    const err = await askAgent(c, { agent: 'agent_1', message: 'go' }, { waitMs: 1000 }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(LibreError);
    expect(err.agent).toEqual({ id: 'agent_1', name: 'Arrowhead' });
  });

  it("an error on a continued conversation carries the conversation's agent", async () => {
    const c = fakeClient({
      routes: {
        ...agentRoute,
        'GET /api/agents/chat/status/c1': { active: false },
        'GET /api/messages/c1': [{ messageId: 'r1', isCreatedByUser: false }],
        'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_conv' },
        'GET /api/agents/agent_conv': { id: 'agent_conv', name: 'Lyra' },
        [START]: new LibreError('Forbidden', { status: 403 }),
      },
    });
    const err = await askAgent(c, { agent: 'agent_1', message: 'x', conversation_id: 'c1' }).catch(
      (e) => e,
    );
    expect(err.agent).toEqual({ id: 'agent_conv', name: 'Lyra' });
  });

  it('returns an error for an ask_user_question pause', async () => {
    const c = fakeClient({
      routes: { ...agentRoute, [START]: started },
      streams: {
        [STREAM_C1]: [
          pending({
            actionId: 'q1',
            payload: { type: 'ask_user_question', question: { question: '?' } },
          }),
        ],
      },
    });
    const result = await askAgent(c, { agent: 'agent_1', message: 'go' }, { waitMs: 1000 });
    expect(result).toEqual({
      status: 'error',
      error:
        'This agent asked a question that the MCP cannot answer yet; continue in the Libre UI.',
      conversation_id: 'c1',
      agent: { id: 'agent_1', name: 'Arrowhead' },
    });
  });

  describe('with fake timers', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('by default waits 45 s for the stream', async () => {
      const c = fakeClient({
        routes: { ...agentRoute, [START]: started },
        streams: { [STREAM_C1]: [HANG] },
      });
      let settled = false;
      const promise = askAgent(c, { agent: 'agent_1', message: 'slow' }).then((r) => {
        settled = true;
        return r;
      });
      await jest.advanceTimersByTimeAsync(44999);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toMatchObject({ status: 'running' });
    });

    it('returns running when the stream does not finish within waitMs', async () => {
      const c = fakeClient({
        routes: { ...agentRoute, [START]: started },
        streams: { [STREAM_C1]: [usage(4, 1), HANG] },
      });
      const promise = askAgent(c, { agent: 'agent_1', message: 'slow' }, { waitMs: 5000 });
      await jest.advanceTimersByTimeAsync(4999);
      expect(c.signals[0].aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toEqual({
        status: 'running',
        conversation_id: 'c1',
        usage: { inputTokens: 4, outputTokens: 1 },
        agent: { id: 'agent_1', name: 'Arrowhead' },
      });
      expect(c.signals[0].aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('returns an error for an error frame', async () => {
    const c = fakeClient({
      routes: { ...agentRoute, [START]: started },
      streams: { [STREAM_C1]: [{ event: 'error', data: { error: 'Model overloaded' } }] },
    });
    const result = await askAgent(c, { agent: 'agent_1', message: 'go' }, { waitMs: 1000 });
    expect(result).toMatchObject({
      status: 'error',
      error: 'Model overloaded',
      conversation_id: 'c1',
    });
  });

  it('returns an error for an aborted final, keeping any partial reply', async () => {
    const c = fakeClient({
      routes: { ...agentRoute, [START]: started },
      streams: { [STREAM_C1]: [final([text('Half')], { aborted: true })] },
    });
    const result = await askAgent(c, { agent: 'agent_1', message: 'go' }, { waitMs: 1000 });
    expect(result).toMatchObject({ status: 'error', reply: 'Half', conversation_id: 'c1' });
    expect(result.error).toMatch(/stopped/);
  });

  it('reports a final frame carrying an error content part as an error, with its text', async () => {
    const c = fakeClient({
      routes: { ...agentRoute, [START]: started },
      streams: {
        [STREAM_C1]: [
          final([
            { type: 'error', error: 'temperature is not supported when thinking is enabled' },
          ]),
        ],
      },
    });
    const result = await askAgent(c, { agent: 'agent_1', message: 'go' }, { waitMs: 1000 });
    expect(result).toEqual({
      status: 'error',
      conversation_id: 'c1',
      error: 'temperature is not supported when thinking is enabled',
      agent: { id: 'agent_1', name: 'Arrowhead' },
    });
  });

  it('keeps partial text alongside an error content part', async () => {
    const c = fakeClient({
      routes: { ...agentRoute, [START]: started },
      streams: {
        [STREAM_C1]: [final([text('Half'), { type: 'error', error: 'Model overloaded' }])],
      },
    });
    const result = await askAgent(c, { agent: 'agent_1', message: 'go' }, { waitMs: 1000 });
    expect(result).toMatchObject({ status: 'error', error: 'Model overloaded', reply: 'Half' });
  });

  it('reports a final frame with no text at all as an error, never an empty done', async () => {
    const c = fakeClient({
      routes: { ...agentRoute, [START]: started },
      streams: { [STREAM_C1]: [final([{ type: 'tool_call', tool_call: {} }])] },
    });
    const result = await askAgent(c, { agent: 'agent_1', message: 'go' }, { waitMs: 1000 });
    expect(result).toMatchObject({ status: 'error', conversation_id: 'c1' });
    expect(result.error).toMatch(/without a reply/);
    expect(result).not.toHaveProperty('reply');
  });

  it.each([
    ['a reconcile frame', [msg({ final: true, reconcile: true, reconcileReason: 'x' })]],
    ['a 404 stream', new LibreError('gone', { status: 404 })],
  ])('reads the reply from messages after %s', async (_label, script) => {
    const c = fakeClient({
      routes: {
        ...agentRoute,
        [START]: started,
        'GET /api/messages/c1': [
          { messageId: 'u1', isCreatedByUser: true, text: 'go' },
          {
            messageId: 'r1',
            isCreatedByUser: false,
            text: '',
            content: [text('Saved'), text(' reply')],
          },
        ],
      },
      streams: { [STREAM_C1]: script },
    });
    const result = await askAgent(c, { agent: 'agent_1', message: 'go' }, { waitMs: 1000 });
    expect(result).toMatchObject({ status: 'done', reply: 'Saved reply', conversation_id: 'c1' });
  });

  it('falls back to the status snapshot when the stream ends without a final frame', async () => {
    const c = fakeClient({
      routes: {
        ...agentRoute,
        [START]: started,
        'GET /api/agents/chat/status/c1': { active: true, status: 'running' },
      },
      streams: { [STREAM_C1]: [usage(1, 1)] },
    });
    const result = await askAgent(c, { agent: 'agent_1', message: 'go' }, { waitMs: 1000 });
    expect(result).toEqual({
      status: 'running',
      conversation_id: 'c1',
      usage: { inputTokens: 1, outputTokens: 1 },
      agent: { id: 'agent_1', name: 'Arrowhead' },
    });
  });
});

describe('getReply', () => {
  it('returns needs_approval for a paused conversation', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': {
          active: true,
          status: 'requires_action',
          pendingAction: stratosAction(),
        },
      },
    });
    const result = await getReply(c, { conversation_id: 'c1' });
    expect(result.status).toBe('needs_approval');
    expect(result.action.action_id).toBe('act_1');
    expect(result.action.summary).toMatch(/2 campaigns/);
  });

  it('returns running while the run is going', async () => {
    const c = fakeClient({
      routes: { 'GET /api/agents/chat/status/c1': { active: true, status: 'running' } },
    });
    await expect(getReply(c, { conversation_id: 'c1' }, QUICK)).resolves.toEqual({
      status: 'running',
      conversation_id: 'c1',
      agent: { id: 'agent_1', name: null },
    });
  });

  it('waits out the status lag: returns needs_approval once the pending action shows', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': flips(
          2,
          { active: true, status: 'running' },
          { active: true, status: 'requires_action', pendingAction: stratosAction() },
        )(),
      },
    });
    const result = await getReply(c, { conversation_id: 'c1' }, QUICK);
    expect(result.status).toBe('needs_approval');
    expect(result.action.action_id).toBe('act_1');
    expect(statusReads(c)).toBe(3);
  });

  it('reads the reply when the run finishes during the settle window', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': flips(
          1,
          { active: true, status: 'running' },
          { active: false },
        )(),
        'GET /api/messages/c1': [{ messageId: 'r1', isCreatedByUser: false, text: 'Done' }],
      },
    });
    await expect(getReply(c, { conversation_id: 'c1' }, QUICK)).resolves.toEqual({
      status: 'done',
      conversation_id: 'c1',
      reply: 'Done',
      agent: { id: 'agent_1', name: null },
    });
  });

  describe('with fake timers', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('by default re-checks a running status for about 3 s before answering running', async () => {
      const c = fakeClient({
        routes: { 'GET /api/agents/chat/status/c1': { active: true, status: 'running' } },
      });
      let settled = false;
      const promise = getReply(c, { conversation_id: 'c1' }).then((r) => {
        settled = true;
        return r;
      });
      await jest.advanceTimersByTimeAsync(2900);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(200);
      await expect(promise).resolves.toEqual({
        status: 'running',
        conversation_id: 'c1',
        agent: { id: 'agent_1', name: null },
      });
      expect(statusReads(c)).toBeGreaterThanOrEqual(6);
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('treats a 503 not-ready status as running', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': new LibreError('SERVER_NOT_READY', { status: 503 }),
      },
    });
    await expect(getReply(c, { conversation_id: 'c1' }, QUICK)).resolves.toEqual({
      status: 'running',
      conversation_id: 'c1',
      agent: { id: 'agent_1', name: null },
    });
  });

  it('reads the reply from messages when the run is over', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': { active: false },
        'GET /api/messages/c1': [
          { messageId: 'r0', isCreatedByUser: false, content: [text('Old')] },
          { messageId: 'u1', isCreatedByUser: true, text: 'q' },
          { messageId: 'r1', isCreatedByUser: false, text: 'Plain text reply' },
        ],
      },
    });
    await expect(getReply(c, { conversation_id: 'c1' })).resolves.toEqual({
      status: 'done',
      conversation_id: 'c1',
      reply: 'Plain text reply',
      agent: { id: 'agent_1', name: null },
    });
  });

  it('returns an error when the run ended in error', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': { active: false, status: 'error' },
        'GET /api/messages/c1': [{ messageId: 'u1', isCreatedByUser: true, text: 'q' }],
      },
    });
    const result = await getReply(c, { conversation_id: 'c1' });
    expect(result).toMatchObject({ status: 'error', conversation_id: 'c1' });
    expect(result.error).toMatch(/error/);
  });

  it('reports a saved reply holding an error content part as an error, with its text', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': { active: false },
        'GET /api/messages/c1': [
          { messageId: 'u1', isCreatedByUser: true, text: 'q' },
          {
            messageId: 'r1',
            isCreatedByUser: false,
            error: false,
            text: '',
            content: [
              {
                type: 'error',
                error: 'temperature is not supported when thinking is enabled',
              },
            ],
          },
        ],
      },
    });
    await expect(getReply(c, { conversation_id: 'c1' })).resolves.toEqual({
      status: 'error',
      conversation_id: 'c1',
      error: 'temperature is not supported when thinking is enabled',
      agent: { id: 'agent_1', name: null },
    });
  });

  it('reports an error content part from the reconcile path as an error', async () => {
    const c = fakeClient({
      routes: {
        ...agentRoute,
        [START]: started,
        'GET /api/messages/c1': [
          { messageId: 'u1', isCreatedByUser: true, text: 'go' },
          {
            messageId: 'r1',
            isCreatedByUser: false,
            content: [{ type: 'error', error: 'Rate limited' }],
          },
        ],
      },
      streams: { [STREAM_C1]: [msg({ final: true, reconcile: true })] },
    });
    const result = await askAgent(c, { agent: 'agent_1', message: 'go' }, { waitMs: 1000 });
    expect(result).toMatchObject({ status: 'error', error: 'Rate limited' });
  });

  it('reports a saved reply with no text and no error part as an error, like the final frame', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': { active: false },
        'GET /api/messages/c1': [
          { messageId: 'u1', isCreatedByUser: true, text: 'q' },
          {
            messageId: 'r1',
            isCreatedByUser: false,
            text: '',
            content: [{ type: 'tool_call', tool_call: {} }],
          },
        ],
      },
    });
    await expect(getReply(c, { conversation_id: 'c1' })).resolves.toEqual({
      status: 'error',
      conversation_id: 'c1',
      error: 'The agent run ended without a reply.',
      agent: { id: 'agent_1', name: null },
    });
  });

  it("names the conversation's agent when it is known", async () => {
    const c = fakeClient({
      routes: {
        ...agentRoute,
        'GET /api/agents/chat/status/c1': { active: true, status: 'running' },
        'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_1' },
      },
    });
    await expect(getReply(c, { conversation_id: 'c1' }, QUICK)).resolves.toEqual({
      status: 'running',
      conversation_id: 'c1',
      agent: { id: 'agent_1', name: 'Arrowhead' },
    });
  });

  it('a failed conversation lookup is conversation_not_found (fail closed), reading nothing', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': { active: true, status: 'running' },
        'GET /api/convos/c1': new LibreError('upstream down', { status: 502 }),
      },
    });
    await expect(getReply(c, { conversation_id: 'c1' }, QUICK)).rejects.toMatchObject({
      code: 'conversation_not_found',
      message: 'No conversation c1 that you can access.',
    });
    expect(statusReads(c)).toBe(0);
  });

  it('refuses an unknown conversation', async () => {
    const c = fakeClient({
      routes: { 'GET /api/agents/chat/status/c1': { active: false }, 'GET /api/messages/c1': [] },
    });
    await expect(getReply(c, { conversation_id: 'c1' })).rejects.toMatchObject({
      code: 'conversation_not_found',
    });
  });
});

describe('approveAction', () => {
  const twoCalls = () => {
    const a = stratosAction();
    a.payload.action_requests.push({ name: 'web_search', tool_call_id: 'tc_2', arguments: {} });
    a.payload.review_configs.push({
      action_name: 'web_search',
      tool_call_id: 'tc_2',
      allowed_decisions: ['approve', 'reject'],
    });
    return a;
  };
  const paused = (action) => ({ active: true, status: 'requires_action', pendingAction: action });

  it('declines every paused tool call with reject, then reads the continuation', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': paused(twoCalls()),
        'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_1' },
        [RESUME]: { streamId: 'c1', conversationId: 'c1', status: 'resuming' },
      },
      streams: {
        [RESUME_STREAM_C1]: [
          msg({ sync: true, resumeState: { pendingAction: null }, pendingEvents: [] }),
          usage(3, 2),
          final([text('OK, not filed.')]),
        ],
      },
    });
    const result = await approveAction(
      c,
      { conversation_id: 'c1', action_id: 'act_1', decision: 'decline' },
      { waitMs: 1000 },
    );
    expect(posted(c, RESUME)).toEqual([
      {
        conversationId: 'c1',
        actionId: 'act_1',
        endpoint: 'agents',
        agent_id: 'agent_1',
        decisions: [
          { tool_call_id: 'tc_1', decision: 'reject' },
          { tool_call_id: 'tc_2', decision: 'reject' },
        ],
      },
    ]);
    expect(result).toEqual({
      status: 'done',
      conversation_id: 'c1',
      reply: 'OK, not filed.',
      usage: { inputTokens: 3, outputTokens: 2 },
      agent: { id: 'agent_1', name: null },
    });
  });

  it('a failed agent-name lookup never hides a done approval', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/agent_1': new LibreError('upstream down', { status: 502 }),
        'GET /api/agents/chat/status/c1': paused(stratosAction()),
        'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_1' },
        [RESUME]: { status: 'resuming' },
      },
      streams: { [RESUME_STREAM_C1]: [final([text('Filed.')])] },
    });
    const result = await approveAction(
      c,
      { conversation_id: 'c1', action_id: 'act_1', decision: 'approve' },
      { waitMs: 1000 },
    );
    expect(result).toMatchObject({
      status: 'done',
      reply: 'Filed.',
      agent: { id: 'agent_1', name: null },
    });
  });

  it('approves and stops on the next pending action, ignoring the decided one in sync', async () => {
    const next = stratosAction({ actionId: 'act_2' });
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': paused(stratosAction()),
        'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_1' },
        [RESUME]: { status: 'resuming' },
      },
      streams: {
        [RESUME_STREAM_C1]: [
          msg({ sync: true, resumeState: { pendingAction: stratosAction() }, pendingEvents: [] }),
          pending(next),
          HANG,
        ],
      },
    });
    const result = await approveAction(
      c,
      { conversation_id: 'c1', action_id: 'act_1', decision: 'approve' },
      { waitMs: 1000 },
    );
    expect(posted(c, RESUME)[0].decisions).toEqual([{ tool_call_id: 'tc_1', decision: 'approve' }]);
    expect(result.status).toBe('needs_approval');
    expect(result.action.action_id).toBe('act_2');
  });

  it('replays pending events carried in the sync frame', async () => {
    const c = fakeClient({
      routes: {
        ...agentRoute,
        'GET /api/agents/chat/status/c1': paused(stratosAction()),
        'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_1' },
        [RESUME]: { status: 'resuming' },
      },
      streams: {
        [RESUME_STREAM_C1]: [
          msg({
            sync: true,
            resumeState: {},
            pendingEvents: [
              { event: 'on_token_usage', data: { input_tokens: 2, output_tokens: 1 } },
              { final: true, responseMessage: { content: [text('Filed.')] } },
            ],
          }),
          HANG,
        ],
      },
    });
    const result = await approveAction(
      c,
      { conversation_id: 'c1', action_id: 'act_1', decision: 'approve' },
      { waitMs: 1000 },
    );
    expect(result).toEqual({
      status: 'done',
      conversation_id: 'c1',
      reply: 'Filed.',
      usage: { inputTokens: 2, outputTokens: 1 },
      agent: { id: 'agent_1', name: 'Arrowhead' },
    });
  });

  it.each([
    ['no pending action', { active: false }],
    ['a different action', paused(stratosAction({ actionId: 'act_other' }))],
  ])('throws action_expired for %s and never posts resume', async (_label, status) => {
    const c = fakeClient({
      routes: { 'GET /api/agents/chat/status/c1': status, [RESUME]: { status: 'resuming' } },
    });
    const err = await approveAction(c, {
      conversation_id: 'c1',
      action_id: 'act_1',
      decision: 'approve',
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect(err).toMatchObject({
      code: 'action_expired',
      message: 'This approval expired. Ask the agent again.',
    });
    expect(statusReads(c)).toBe(1);
    expect(posted(c, RESUME)).toHaveLength(0);
  });

  it('waits out the status lag: approves once the same action shows in status', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': flips(
          2,
          { active: true, status: 'running' },
          paused(stratosAction()),
        )(),
        'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_1' },
        [RESUME]: { status: 'resuming' },
      },
      streams: { [RESUME_STREAM_C1]: [final([text('Filed.')])] },
    });
    const result = await approveAction(
      c,
      { conversation_id: 'c1', action_id: 'act_1', decision: 'approve' },
      { waitMs: 1000, ...QUICK },
    );
    expect(statusReads(c)).toBe(3);
    expect(posted(c, RESUME)).toEqual([
      expect.objectContaining({
        actionId: 'act_1',
        decisions: [{ tool_call_id: 'tc_1', decision: 'approve' }],
      }),
    ]);
    expect(result).toMatchObject({ status: 'done', reply: 'Filed.' });
  });

  describe('with fake timers', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('counts the settle time against the default 45 s wait', async () => {
      const c = fakeClient({
        routes: {
          'GET /api/agents/chat/status/c1': flips(
            2,
            { active: true, status: 'running' },
            paused(stratosAction()),
          )(),
          'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_1' },
          [RESUME]: { status: 'resuming' },
        },
        streams: { [RESUME_STREAM_C1]: [HANG] },
      });
      let settled = false;
      const promise = approveAction(c, {
        conversation_id: 'c1',
        action_id: 'act_1',
        decision: 'approve',
      }).then((r) => {
        settled = true;
        return r;
      });
      // Two 500 ms re-reads settle it; the stream then gets what is left of 45 s.
      await jest.advanceTimersByTimeAsync(44999);
      expect(statusReads(c)).toBe(3);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toMatchObject({ status: 'running', conversation_id: 'c1' });
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('a different action is action_expired at once, without waiting or posting resume', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': paused(stratosAction({ actionId: 'act_other' })),
        [RESUME]: { status: 'resuming' },
      },
    });
    await expect(
      approveAction(
        c,
        { conversation_id: 'c1', action_id: 'act_1', decision: 'approve' },
        { settleMs: 60000, settleEveryMs: 30000 },
      ),
    ).rejects.toMatchObject({ code: 'action_expired' });
    expect(statusReads(c)).toBe(1);
    expect(posted(c, RESUME)).toHaveLength(0);
  });

  it('a different action showing up after the lag is still action_expired', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': flips(
          1,
          { active: true, status: 'running' },
          paused(stratosAction({ actionId: 'act_other' })),
        )(),
        [RESUME]: { status: 'resuming' },
      },
    });
    await expect(
      approveAction(c, { conversation_id: 'c1', action_id: 'act_1', decision: 'approve' }, QUICK),
    ).rejects.toMatchObject({ code: 'action_expired' });
    expect(posted(c, RESUME)).toHaveLength(0);
  });

  it('an action that never shows is action_expired after the window', async () => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': { active: true, status: 'running' },
        [RESUME]: { status: 'resuming' },
      },
    });
    await expect(
      approveAction(c, { conversation_id: 'c1', action_id: 'act_1', decision: 'approve' }, QUICK),
    ).rejects.toMatchObject({ code: 'action_expired' });
    expect(statusReads(c)).toBe(5);
    expect(posted(c, RESUME)).toHaveLength(0);
  });

  it.each([404, 409])('maps a %i from resume to action_expired', async (status) => {
    const c = fakeClient({
      routes: {
        'GET /api/agents/chat/status/c1': paused(stratosAction()),
        'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_1' },
        [RESUME]: new LibreError('No live pending action', { status }),
      },
    });
    await expect(
      approveAction(c, { conversation_id: 'c1', action_id: 'act_1', decision: 'decline' }),
    ).rejects.toMatchObject({
      code: 'action_expired',
      message: 'This approval expired. Ask the agent again.',
    });
    expect(c.calls.some((x) => x.method === 'STREAM')).toBe(false);
  });

  it('rejects a decision other than approve or decline', async () => {
    const c = fakeClient();
    await expect(
      approveAction(c, { conversation_id: 'c1', action_id: 'act_1', decision: 'yes' }),
    ).rejects.toMatchObject({ code: 'invalid_decision' });
    expect(c.calls).toHaveLength(0);
  });
});
