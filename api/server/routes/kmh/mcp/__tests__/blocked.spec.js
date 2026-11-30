const { LibreError } = require('../libre');
const {
  resolveAgent,
  listAgents,
  listSkills,
  getAgent,
  listMcpServers,
  createAgent,
  updateAgent,
  shareAgent,
  deleteAgent,
} = require('../agents');
const { listAgentFiles, addAgentFile, removeAgentFile } = require('../files');
const { askAgent, getReply, approveAction } = require('../chat');

/**
 * KMH: Commslayer (E-commerce's support desk) can never be reached through
 * the team MCP. A blocked agent is one whose tools use the commslayer server;
 * the MCP finds them with a DB lookup (faked here as `blocked`), because a
 * viewer's plain agent read carries no tools.
 */

const START = 'POST /api/agents/chat/agents';
const RESUME = 'POST /api/agents/chat/resume';
const WRITES = /^(POST|PATCH|PUT|DELETE|FORM|STREAM) /;

/**
 * routes: "METHOD path" -> value | Error | fn; lists: path -> rows;
 * blocked: agent ids, blockedSkills: skill ids the (faked) DB lookups report.
 */
function fakeClient({
  routes = {},
  lists = {},
  streams = {},
  blocked = [],
  blockedSkills = [],
} = {}) {
  const calls = [];
  const lookup = jest.fn(async (ids) => new Set(ids.filter((id) => blocked.includes(id))));
  return {
    calls,
    lookup,
    blockedAgentIds: lookup,
    blockedSkillIds: jest.fn(
      async (ids) => new Set(ids.map(String).filter((id) => blockedSkills.includes(id))),
    ),
    json: jest.fn(async (method, path, opts = {}) => {
      calls.push(`${method} ${path}`);
      const hit = routes[`${method} ${path}`];
      if (hit === undefined) {
        throw new LibreError(`no route ${method} ${path}`, { status: 404 });
      }
      if (hit instanceof Error) {
        throw hit;
      }
      return typeof hit === 'function' ? hit(opts) : hit;
    }),
    listAll: jest.fn(async (path) => {
      calls.push(`LIST ${path}`);
      return lists[path] ?? [];
    }),
    form: jest.fn(async (path) => {
      calls.push(`FORM ${path}`);
      return {};
    }),
    stream: jest.fn((path) => {
      calls.push(`STREAM ${path}`);
      return (async function* () {
        yield* streams[path] ?? [];
      })();
    }),
  };
}

const writesOf = (c) => c.calls.filter((x) => WRITES.test(x));

/** The E-commerce agent as a viewer sees it: no tools. */
const VN = { id: 'agent_vn', _id: 'mongoVN', name: 'VigorNatura Support', isEditable: true };
const OK = { id: 'agent_ok', _id: 'mongoOK', name: 'Arrowhead', isEditable: true };
/** A blocked agent that shares its name with an allowed one. */
const VN_TWIN = { id: 'agent_vn2', _id: 'mongoVN2', name: 'Arrowhead', isEditable: true };

const SPECS = [
  { name: 'smart', default: true, preset: { model: 'claude-opus', endpoint: 'anthropic' } },
];

function vnClient(extra = {}) {
  return fakeClient({
    blocked: ['agent_vn', 'agent_vn2'],
    lists: { '/api/agents': [VN, OK, VN_TWIN], '/api/skills': [] },
    routes: {
      'GET /api/agents/agent_vn': VN,
      'GET /api/agents/agent_vn/expanded': { ...VN, tools: ['sys__all__sys_mcp_commslayer'] },
      'GET /api/agents/agent_vn2': VN_TWIN,
      'GET /api/agents/agent_ok': OK,
      'GET /api/agents/agent_ok/expanded': { ...OK, tools: [] },
      'GET /api/config': { modelSpecs: { list: SPECS } },
      'GET /api/mcp/tools': {
        servers: {
          notion: { name: 'notion', title: 'Notion' },
          commslayer: { name: 'commslayer', title: 'Commslayer' },
        },
      },
      'GET /api/files/agent/agent_vn': [{ file_id: 'f1', filename: 'a.txt' }],
      ...extra,
    },
  });
}

const failure = (p) =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e) => e,
  );

const NOT_FOUND_BY_NAME =
  'No agent named "VigorNatura Support". Use list_agents to see the catalogue.';
const NOT_FOUND_BY_ID = 'No agent with id agent_vn that you can access.';

describe('list_agents', () => {
  it('leaves blocked agents out', async () => {
    const c = vnClient();
    const out = await listAgents(c);
    expect(out.map((a) => a.id)).toEqual(['agent_ok']);
  });

  it('leaves them out of a matching search too', async () => {
    const c = vnClient();
    expect(await listAgents(c, { search: 'vigor' })).toEqual([]);
  });

  it('also hides an agent whose listed tools show the server, even if the DB missed it', async () => {
    const c = fakeClient({
      lists: { '/api/agents': [{ ...OK, tools: ['x_mcp_Commslayer'] }] },
    });
    expect(await listAgents(c)).toEqual([]);
  });
});

describe('agent lookup (resolveAgent)', () => {
  it('a blocked agent by name is exactly a nonexistent one', async () => {
    const c = vnClient();
    const err = await failure(resolveAgent(c, 'VigorNatura Support'));
    const missing = await failure(resolveAgent(c, 'Nobody'));
    expect(err.code).toBe('agent_not_found');
    expect(err.message).toBe(NOT_FOUND_BY_NAME);
    expect(err.message).toBe(missing.message.replace('Nobody', 'VigorNatura Support'));
  });

  it('a blocked agent by id is exactly a nonexistent one, and is never read', async () => {
    const c = vnClient();
    const err = await failure(resolveAgent(c, 'agent_vn'));
    const missing = await failure(resolveAgent(c, 'agent_none'));
    expect(err.code).toBe('agent_not_found');
    expect(err.message).toBe(NOT_FOUND_BY_ID);
    expect(err.message).toBe(missing.message.replace('agent_none', 'agent_vn'));
    expect(c.calls).not.toContain('GET /api/agents/agent_vn');
  });

  it('a blocked agent never makes a name ambiguous', async () => {
    const c = vnClient();
    const a = await resolveAgent(c, 'arrowhead');
    expect(a.id).toBe('agent_ok');
  });

  it('a name held only by blocked agents is agent_not_found, not agent_ambiguous', async () => {
    const c = fakeClient({
      blocked: ['agent_vn', 'agent_vn2'],
      lists: { '/api/agents': [VN, { ...VN_TWIN, name: VN.name }] },
    });
    const err = await failure(resolveAgent(c, VN.name));
    expect(err.code).toBe('agent_not_found');
    expect(err.message).toBe(NOT_FOUND_BY_NAME);
  });

  it('an id whose read shows the server is refused even when the DB missed it', async () => {
    const c = fakeClient({
      routes: { 'GET /api/agents/agent_vn': { ...VN, tools: ['sys__all__sys_mcp_commslayer'] } },
    });
    const err = await failure(resolveAgent(c, 'agent_vn'));
    expect(err.code).toBe('agent_not_found');
    expect(err.message).toBe(NOT_FOUND_BY_ID);
  });

  it('fails closed when the client has no blocked-agent lookup', async () => {
    const c = vnClient();
    delete c.blockedAgentIds;
    await expect(resolveAgent(c, 'agent_ok')).rejects.toThrow(/blocked-agent lookup/);
  });
});

describe.each([
  ['by name', VN.name, NOT_FOUND_BY_NAME],
  ['by id', VN.id, NOT_FOUND_BY_ID],
])('tools on a blocked agent %s', (_how, ref, text) => {
  const cases = [
    ['get_agent', (c) => getAgent(c, ref)],
    ['update_agent', (c) => updateAgent(c, ref, { description: 'x' })],
    ['share_agent', (c) => shareAgent(c, ref, true)],
    ['delete_agent', (c) => deleteAgent(c, ref, VN.name)],
    ['list_agent_files', (c) => listAgentFiles(c, ref)],
    ['add_agent_file', (c) => addAgentFile(c, ref, { filename: 'a.txt', text: 'hi' })],
    ['remove_agent_file', (c) => removeAgentFile(c, ref, 'f1')],
    ['ask_agent', (c) => askAgent(c, { agent: ref, message: 'hi' }, { waitMs: 100 })],
  ];

  it.each(cases)('%s answers agent_not_found and writes nothing', async (_name, run) => {
    const c = vnClient({ 'PATCH /api/agents/agent_vn': {}, [START]: { conversationId: 'c1' } });
    const err = await failure(run(c));
    expect(err.code).toBe('agent_not_found');
    expect(err.message).toBe(text);
    expect(writesOf(c)).toEqual([]);
    expect(c.calls).not.toContain('GET /api/agents/agent_vn/expanded');
  });
});

describe('create_agent', () => {
  it('from_agent of a blocked agent is agent_not_found, and nothing is created', async () => {
    const c = vnClient({ 'POST /api/agents': { id: 'agent_new' } });
    for (const ref of [VN.name, VN.id]) {
      const err = await failure(createAgent(c, { name: 'Copy', from_agent: ref }));
      expect(err.code).toBe('agent_not_found');
    }
    expect(writesOf(c)).toEqual([]);
  });

  it.each(['commslayer', 'Commslayer'])(
    'refuses mcp_servers naming %p before any write',
    async (server) => {
      const c = vnClient({ 'POST /api/agents': { id: 'agent_new' } });
      const err = await failure(createAgent(c, { name: 'Desk', mcp_servers: ['notion', server] }));
      expect(err.code).toBe('server_not_allowed');
      expect(err.message).toBe(
        "Commslayer belongs to the E-commerce department and can't be used through the team MCP.",
      );
      expect(writesOf(c)).toEqual([]);
    },
  );
});

describe('update_agent', () => {
  it.each(['mcp_servers', 'add_mcp_servers'])(
    'refuses %s naming commslayer before any write',
    async (field) => {
      const c = vnClient({ 'PATCH /api/agents/agent_ok': {} });
      const err = await failure(updateAgent(c, 'agent_ok', { [field]: ['commslayer'] }));
      expect(err.code).toBe('server_not_allowed');
      expect(err.message).toBe(
        "Commslayer belongs to the E-commerce department and can't be used through the team MCP.",
      );
      expect(writesOf(c)).toEqual([]);
    },
  );

  it('remove_mcp_servers naming commslayer is a harmless no-op', async () => {
    const c = vnClient({ 'PATCH /api/agents/agent_ok': {} });
    const out = await updateAgent(c, 'agent_ok', { remove_mcp_servers: ['commslayer'] });
    expect(out.changes).toEqual({});
    expect(out.dropped).toEqual([]);
    expect(writesOf(c)).toEqual([]);
  });
});

describe('list_mcp_servers', () => {
  it('leaves commslayer out', async () => {
    const c = vnClient();
    expect(await listMcpServers(c)).toEqual([{ name: 'notion', title: 'Notion' }]);
  });

  it('leaves it out when only its title names it', async () => {
    const c = fakeClient({
      routes: { 'GET /api/mcp/tools': { servers: { cs1: { name: 'cs1', title: 'Commslayer' } } } },
    });
    expect(await listMcpServers(c)).toEqual([]);
  });
});

describe('conversations of a blocked agent', () => {
  const convoRoutes = {
    'GET /api/agents/chat/status/c1': {
      active: true,
      status: 'requires_action',
      pendingAction: {
        actionId: 'act_1',
        payload: { type: 'tool_approval', action_requests: [{ tool_call_id: 'tc_1' }] },
      },
    },
    'GET /api/messages/c1': [{ messageId: 'r1', isCreatedByUser: false, text: 'secret' }],
    'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_vn' },
    [START]: { conversationId: 'c1', streamId: 'c1' },
    [RESUME]: {},
  };
  const NOT_FOUND = 'No conversation c1 that you can access.';
  const QUICK = { settleMs: 0, settleEveryMs: 1, waitMs: 100 };

  it('get_reply is conversation_not_found and reads nothing of it', async () => {
    const c = vnClient(convoRoutes);
    const err = await failure(getReply(c, { conversation_id: 'c1' }, QUICK));
    expect(err.code).toBe('conversation_not_found');
    expect(err.message).toBe(NOT_FOUND);
    expect(c.calls).not.toContain('GET /api/messages/c1');
    expect(writesOf(c)).toEqual([]);
  });

  it('approve_action is conversation_not_found and never resumes', async () => {
    const c = vnClient(convoRoutes);
    const err = await failure(
      approveAction(c, { conversation_id: 'c1', action_id: 'act_1', decision: 'approve' }, QUICK),
    );
    expect(err.code).toBe('conversation_not_found');
    expect(err.message).toBe(NOT_FOUND);
    expect(writesOf(c)).toEqual([]);
  });

  it('ask_agent with its conversation_id is conversation_not_found and never starts', async () => {
    const c = vnClient({
      ...convoRoutes,
      'GET /api/agents/chat/status/c1': { active: false },
    });
    const err = await failure(
      askAgent(c, { agent: 'agent_ok', message: 'hi', conversation_id: 'c1' }, QUICK),
    );
    expect(err.code).toBe('conversation_not_found');
    expect(err.message).toBe(NOT_FOUND);
    expect(writesOf(c)).toEqual([]);
  });

  it('a conversation of an allowed agent still works', async () => {
    const c = vnClient({
      ...convoRoutes,
      'GET /api/agents/chat/status/c1': { active: false },
      'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_ok' },
      'GET /api/messages/c1': [{ messageId: 'r1', isCreatedByUser: false, text: 'fine' }],
    });
    await expect(getReply(c, { conversation_id: 'c1' }, QUICK)).resolves.toMatchObject({
      status: 'done',
      reply: 'fine',
      agent: { id: 'agent_ok' },
    });
  });
});

describe('ask_agent re-checks right before the start POST', () => {
  it('refuses when the agent turned blocked after it was resolved', async () => {
    const c = vnClient({ [START]: { conversationId: 'c1', streamId: 'c1' } });
    // Allowed at lookup, blocked on every later check.
    let calls = 0;
    c.blockedAgentIds = jest.fn(async (ids) => (++calls === 1 ? new Set() : new Set(ids)));
    const err = await failure(askAgent(c, { agent: 'agent_ok', message: 'hi' }, { waitMs: 100 }));
    expect(err.code).toBe('agent_not_found');
    expect(c.blockedAgentIds.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(writesOf(c)).toEqual([]);
  });
});

/* ── security review follow-ups ───────────────────────────────────────── */

const CS_TOOL = 'conversations_send_message_mcp_commslayer';
const SKILLS = [
  { _id: 'skill_cs', name: 'CS Desk', description: 'support desk' },
  { _id: 'skill_ok', name: 'Writer', description: 'writes' },
];
const SERVER_TEXT =
  "Commslayer belongs to the E-commerce department and can't be used through the team MCP.";

function skillClient(extra = {}) {
  return fakeClient({
    blocked: ['agent_vn', 'agent_vn2'],
    blockedSkills: ['skill_cs'],
    lists: { '/api/agents': [VN, OK, VN_TWIN], '/api/skills': SKILLS },
    routes: {
      ...vnRoutes(),
      'POST /api/agents': { id: 'agent_new' },
      'PATCH /api/agents/agent_ok': {},
      ...extra,
    },
  });
}

function vnRoutes() {
  return {
    'GET /api/agents/agent_vn': VN,
    'GET /api/agents/agent_vn2': VN_TWIN,
    'GET /api/agents/agent_ok': OK,
    'GET /api/agents/agent_ok/expanded': { ...OK, tools: [] },
    'GET /api/config': { modelSpecs: { list: SPECS } },
    'GET /api/mcp/tools': { servers: { notion: { name: 'notion', title: 'Notion' } } },
  };
}

describe('skills whose allowed tools touch Commslayer', () => {
  it('list_skills leaves them out', async () => {
    const c = skillClient();
    expect(await listSkills(c)).toEqual([{ name: 'Writer', description: 'writes' }]);
    expect(c.blockedSkillIds).toHaveBeenCalledWith(['skill_cs', 'skill_ok']);
  });

  it('list_skills fails closed without a skill lookup', async () => {
    const c = skillClient();
    delete c.blockedSkillIds;
    await expect(listSkills(c)).rejects.toThrow(/blocked-skill lookup/);
  });

  it('create_agent refuses them in skills before any write', async () => {
    const c = skillClient();
    const err = await failure(createAgent(c, { name: 'Desk', skills: ['Writer', 'CS Desk'] }));
    expect(err.code).toBe('server_not_allowed');
    expect(err.message).toBe(SERVER_TEXT);
    expect(writesOf(c)).toEqual([]);
  });

  it.each(['skills', 'add_skills'])(
    'update_agent refuses them in %s before any write',
    async (f) => {
      const c = skillClient();
      const err = await failure(updateAgent(c, 'agent_ok', { [f]: ['CS Desk'] }));
      expect(err.code).toBe('server_not_allowed');
      expect(err.message).toBe(SERVER_TEXT);
      expect(writesOf(c)).toEqual([]);
    },
  );

  it('update_agent: remove_skills naming one is harmless', async () => {
    const c = skillClient({
      'GET /api/agents/agent_ok/expanded': { ...OK, tools: [], skills: [], skills_enabled: false },
    });
    const out = await updateAgent(c, 'agent_ok', { remove_skills: ['CS Desk'] });
    expect(out.changes).toEqual({});
    expect(writesOf(c)).toEqual([]);
  });

  it('an allowed skill still attaches', async () => {
    const c = skillClient({ 'GET /api/agents/agent_ok/expanded': { ...OK, tools: [] } });
    await updateAgent(c, 'agent_ok', { add_skills: ['Writer'] });
    expect(c.calls).toContain('PATCH /api/agents/agent_ok');
  });
});

describe('conversation checks fail closed', () => {
  const QUICK = { settleMs: 0, settleEveryMs: 1, waitMs: 100 };
  const NOT_FOUND = 'No conversation c1 that you can access.';
  const base = {
    'GET /api/agents/chat/status/c1': { active: false },
    'GET /api/messages/c1': [{ messageId: 'r1', isCreatedByUser: false, text: 'secret' }],
    [START]: { conversationId: 'c1', streamId: 'c1' },
    [RESUME]: {},
  };
  const lookups = [
    ['a 404', new LibreError('nope', { status: 404 })],
    ['a 502', new LibreError('upstream down', { status: 502 })],
    ['no agent_id', { conversationId: 'c1' }],
  ];
  const tools = [
    ['get_reply', (c) => getReply(c, { conversation_id: 'c1' }, QUICK)],
    [
      'approve_action',
      (c) =>
        approveAction(c, { conversation_id: 'c1', action_id: 'act_1', decision: 'approve' }, QUICK),
    ],
    [
      'ask_agent',
      (c) => askAgent(c, { agent: 'agent_ok', message: 'hi', conversation_id: 'c1' }, QUICK),
    ],
  ];

  describe.each(lookups)('the conversation lookup gives %s', (_what, convo) => {
    it.each(tools)('%s is conversation_not_found and never runs', async (_name, run) => {
      const c = vnClient({ ...base, 'GET /api/convos/c1': convo });
      const err = await failure(run(c));
      expect(err.code).toBe('conversation_not_found');
      expect(err.message).toBe(NOT_FOUND);
      expect(writesOf(c)).toEqual([]);
      expect(c.calls).not.toContain('GET /api/messages/c1');
    });
  });

  describe.each([
    ['model (agents endpoint)', { model: 'agent_vn', endpoint: 'agents' }],
    ['agent_id', { agent_id: 'agent_vn' }],
    ['metadata.agent_id', { metadata: { agent_id: 'agent_vn' } }],
    ['a content part agentId', { content: [{ type: 'text', text: 'x', agentId: 'agent_vn' }] }],
  ])('a message from a blocked agent (%s)', (_how, fields) => {
    it.each(tools)('%s is conversation_not_found and never runs', async (_name, run) => {
      const c = vnClient({
        ...base,
        'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_ok' },
        'GET /api/messages/c1': [
          { messageId: 'm1', isCreatedByUser: true, text: 'hi' },
          { messageId: 'r1', isCreatedByUser: false, text: 'secret', ...fields },
        ],
      });
      const err = await failure(run(c));
      expect(err.code).toBe('conversation_not_found');
      expect(err.message).toBe(NOT_FOUND);
      expect(writesOf(c)).toEqual([]);
    });
  });
});

describe('a paused action on a blocked server is refused', () => {
  const QUICK = { settleMs: 0, settleEveryMs: 1, waitMs: 1000 };
  const action = {
    actionId: 'act_1',
    payload: {
      type: 'tool_approval',
      action_requests: [{ name: CS_TOOL, tool_call_id: 'tc_1', arguments: { body: 'hello' } }],
      review_configs: [{ action_name: CS_TOOL, tool_call_id: 'tc_1' }],
    },
  };
  const okConvo = {
    'GET /api/convos/c1': { conversationId: 'c1', agent_id: 'agent_ok' },
    'GET /api/messages/c1': [{ messageId: 'r1', isCreatedByUser: false, text: 'x' }],
  };

  it('ask_agent: server_not_allowed, and the action never reaches the caller', async () => {
    const c = vnClient({ [START]: { conversationId: 'c1', streamId: 'c1' } });
    c.stream.mockImplementation((path) => {
      c.calls.push(`STREAM ${path}`);
      return (async function* () {
        yield { event: 'message', data: { event: 'on_pending_action', data: action } };
      })();
    });
    const err = await failure(askAgent(c, { agent: 'agent_ok', message: 'hi' }, QUICK));
    expect(err.code).toBe('server_not_allowed');
    expect(err.message).toBe(SERVER_TEXT);
    expect(err.blocked).toBe(true);
  });

  it('get_reply: server_not_allowed for a pending action on the server', async () => {
    const c = vnClient({
      ...okConvo,
      'GET /api/agents/chat/status/c1': {
        active: true,
        status: 'requires_action',
        pendingAction: action,
      },
    });
    const err = await failure(getReply(c, { conversation_id: 'c1' }, QUICK));
    expect(err.code).toBe('server_not_allowed');
  });

  it('approve_action: server_not_allowed and never resumes', async () => {
    const c = vnClient({
      ...okConvo,
      'GET /api/agents/chat/status/c1': {
        active: true,
        status: 'requires_action',
        pendingAction: action,
      },
      [RESUME]: {},
    });
    const err = await failure(
      approveAction(c, { conversation_id: 'c1', action_id: 'act_1', decision: 'approve' }, QUICK),
    );
    expect(err.code).toBe('server_not_allowed');
    expect(writesOf(c)).toEqual([]);
  });

  it('a declined decision is refused too (nothing is resumed for the server)', async () => {
    const c = vnClient({
      ...okConvo,
      'GET /api/agents/chat/status/c1': {
        active: true,
        status: 'requires_action',
        pendingAction: action,
      },
      [RESUME]: {},
    });
    const err = await failure(
      approveAction(c, { conversation_id: 'c1', action_id: 'act_1', decision: 'decline' }, QUICK),
    );
    expect(err.code).toBe('server_not_allowed');
    expect(writesOf(c)).toEqual([]);
  });
});

describe('agent reads after the lookup re-check the tools', () => {
  /** The DB lookup missed it, but the full read shows the server. */
  const sneaky = { ...OK, tools: ['sys__all__sys_mcp_commslayer'] };

  it('create_agent from_agent: agent_not_found, nothing created', async () => {
    const c = vnClient({
      'GET /api/agents/agent_ok/expanded': sneaky,
      'POST /api/agents': { id: 'agent_new' },
    });
    const err = await failure(createAgent(c, { name: 'Copy', from_agent: 'agent_ok' }));
    expect(err.code).toBe('agent_not_found');
    expect(err.blocked).toBe(true);
    expect(writesOf(c)).toEqual([]);
  });

  it('create_agent from_agent via the plain read (viewer): agent_not_found', async () => {
    const c = vnClient({
      'GET /api/agents/agent_ok/expanded': new LibreError('Forbidden', { status: 403 }),
      'GET /api/agents/agent_ok': (() => {
        let n = 0;
        // The lookup read has no tools; the copy read does.
        return () => (++n === 1 ? OK : { ...sneaky, instructions: 'i', model: 'm', provider: 'p' });
      })(),
      'POST /api/agents': { id: 'agent_new' },
    });
    const err = await failure(createAgent(c, { name: 'Copy', from_agent: 'agent_ok' }));
    expect(err.code).toBe('agent_not_found');
    expect(writesOf(c)).toEqual([]);
  });

  it('update_agent: agent_not_found, no PATCH', async () => {
    const c = vnClient({
      'GET /api/agents/agent_ok/expanded': sneaky,
      'PATCH /api/agents/agent_ok': {},
    });
    const err = await failure(updateAgent(c, 'agent_ok', { description: 'x' }));
    expect(err.code).toBe('agent_not_found');
    expect(writesOf(c)).toEqual([]);
  });

  it('get_agent: agent_not_found', async () => {
    const c = vnClient({ 'GET /api/agents/agent_ok/expanded': sneaky });
    const err = await failure(getAgent(c, 'agent_ok'));
    expect(err.code).toBe('agent_not_found');
  });

  it('list_agent_files: agent_not_found', async () => {
    const c = vnClient({
      'GET /api/agents/agent_ok/expanded': sneaky,
      'GET /api/files/agent/agent_ok': [{ file_id: 'f1', filename: 'a.txt' }],
    });
    const err = await failure(listAgentFiles(c, 'agent_ok'));
    expect(err.code).toBe('agent_not_found');
  });
});

describe('refusals caused by the block are marked blocked', () => {
  it('a blocked agent', async () => {
    const err = await failure(getAgent(vnClient(), 'agent_vn'));
    expect(err.blocked).toBe(true);
  });

  it('a truly missing agent is not', async () => {
    const err = await failure(getAgent(vnClient(), 'agent_none'));
    expect(err.blocked).toBeUndefined();
  });

  it('a blocked server', async () => {
    const err = await failure(createAgent(vnClient(), { name: 'D', mcp_servers: ['commslayer'] }));
    expect(err.blocked).toBe(true);
  });
});
