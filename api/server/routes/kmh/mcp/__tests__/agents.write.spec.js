const { LibreError } = require('../libre');
const { createAgent, updateAgent, shareAgent, deleteAgent } = require('../agents');

/** Hand-written fake: routes maps "METHOD path" to a value or a function. */
function fakeClient(routes, lists = {}) {
  const calls = [];
  const sent = {};
  return {
    // KMH: no agent uses a blocked MCP server here (blocked.spec.js covers that).
    blockedAgentIds: jest.fn(async () => new Set()),
    blockedSkillIds: jest.fn(async () => new Set()),
    calls,
    sent,
    json: jest.fn(async (method, path, opts) => {
      const key = `${method} ${path}`;
      calls.push(key);
      if (opts?.body !== undefined) {
        sent[key] = opts.body;
      }
      const hit = routes[key];
      if (hit === undefined) {
        throw new LibreError(`no route ${key}`, { status: 404 });
      }
      return typeof hit === 'function' ? hit(opts) : hit;
    }),
    listAll: jest.fn(async (path) => {
      calls.push(`LIST ${path}`);
      return lists[path] ?? [];
    }),
  };
}

const SPECS = [
  { name: 'fast', preset: { model: 'claude-haiku', endpoint: 'anthropic' } },
  { name: 'smart', default: true, preset: { model: 'claude-opus', endpoint: 'anthropic' } },
];
const shareRoutes = {
  'GET /api/permissions/agent/roles': [
    { accessRoleId: 'agent_owner' },
    { accessRoleId: 'agent_viewer' },
  ],
  'PUT /api/permissions/agent/mongoNew': {},
  'GET /api/permissions/agent/mongoNew': { principals: [{ type: 'role', id: 'USER' }] },
};
const baseRoutes = {
  'GET /api/config': { modelSpecs: { list: SPECS } },
  'GET /api/mcp/tools': { servers: { 'klaviyo-arrowhead': {}, 'klaviyo-x': {} } },
};
const skills = [
  { _id: 'sk1', name: 'kmh-brand-voice' },
  { _id: 'sk2', name: 'other' },
];

describe('createAgent', () => {
  const newAgent = (over = {}) => ({
    id: 'agent_new',
    _id: 'mongoNew',
    name: 'Arrowhead',
    tools: ['sys__all__sys_mcp_klaviyo-arrowhead'],
    skills: ['sk1'],
    ...over,
  });
  const routes = (over = {}) => {
    // A new agent holds no role grants until the share PUT lands.
    let principals = [];
    return {
      ...baseRoutes,
      ...shareRoutes,
      'GET /api/permissions/agent/mongoNew': () => ({ principals }),
      'PUT /api/permissions/agent/mongoNew': ({ body }) => {
        principals = body.updated;
        return {};
      },
      ...ownRoutes(over),
    };
  };
  const ownRoutes = (over) => ({
    'POST /api/agents': { id: 'agent_new', _id: 'mongoNew' },
    'GET /api/agents/agent_new': newAgent(),
    'GET /api/agents/agent_new/expanded': newAgent(),
    ...over,
  });

  it('posts skills and servers, applies the default model and shares with the team', async () => {
    const c = fakeClient(routes(), { '/api/skills': skills });
    const res = await createAgent(c, {
      name: 'Arrowhead',
      skills: ['kmh-brand-voice'],
      mcp_servers: ['klaviyo-arrowhead'],
    });
    expect(c.sent['POST /api/agents']).toMatchObject({
      name: 'Arrowhead',
      model: 'claude-opus',
      provider: 'anthropic',
      skills: ['sk1'],
      skills_enabled: true,
      skills_scope: 'selected',
      tools: ['sys__all__sys_mcp_klaviyo-arrowhead'],
    });
    expect(c.sent['PUT /api/permissions/agent/mongoNew'].updated.map((p) => p.id)).toEqual([
      'USER',
      'ADMIN',
    ]);
    expect(res.dropped).toEqual([]);
    expect(res.agent).toMatchObject({ id: 'agent_new', shared: true });
  });

  it('copies a template and lets the given fields win', async () => {
    const template = {
      id: 'agent_t',
      _id: 'mongoT',
      name: 'KMH Template',
      instructions: 'be brief',
      provider: 'openAI',
      model: 'gpt-x',
      model_parameters: { temperature: 0.2 },
      skills: ['sk2'],
      skills_enabled: true,
      skills_scope: 'selected',
      tools: ['file_search'],
      category: 'tpl',
      conversation_starters: ['hi'],
      tool_resources: { file_search: { file_ids: ['f1'] } },
    };
    const c = fakeClient(
      routes({
        'GET /api/agents/agent_t': template,
        'GET /api/agents/agent_t/expanded': template,
      }),
      { '/api/agents': [{ id: 'agent_t', name: 'KMH Template' }], '/api/skills': skills },
    );
    await createAgent(c, { name: 'Arrowhead', from_agent: 'KMH Template' });
    const body = c.sent['POST /api/agents'];
    expect(body).toMatchObject({
      name: 'Arrowhead',
      instructions: 'be brief',
      provider: 'openAI',
      model: 'gpt-x',
      model_parameters: { temperature: 0.2 },
      skills: ['sk2'],
      tools: ['file_search'],
      category: 'tpl',
      conversation_starters: ['hi'],
    });
    expect(body.tool_resources).toBeUndefined();
  });

  describe('copying a brand agent', () => {
    const live = {
      id: 'agent_a',
      _id: 'mongoA',
      name: 'EmotiCopy | Arrowhead',
      instructions: '- Brand: Arrowhead',
      provider: 'anthropic',
      model: 'claude-sonnet-5',
      tools: [
        'file_search',
        'sys__all__sys_mcp_klaviyo-arrowhead',
        'stratos_create_campaigns_mcp_stratos-arrowhead',
        'sys__all__sys_mcp_shopify-tools',
      ],
      tool_resources: { file_search: { file_ids: ['p1', 'p2', 'arrowhead-training'] } },
    };
    const clientFor = () =>
      fakeClient(
        routes({ 'GET /api/agents/agent_a': live, 'GET /api/agents/agent_a/expanded': live }),
        {
          '/api/agents': [{ id: 'agent_a', name: 'EmotiCopy | Arrowhead' }],
          '/api/skills': skills,
        },
      );

    it("never keeps the source brand's Klaviyo or Stratos, and says so", async () => {
      const c = clientFor();
      const res = await createAgent(c, { name: 'EmotiCopy | Wipertech', from_agent: 'agent_a' });
      expect(c.sent['POST /api/agents'].tools).toEqual([
        'file_search',
        'sys__all__sys_mcp_shopify-tools',
      ]);
      expect(res.left_out_connections).toEqual(['klaviyo-arrowhead', 'stratos-arrowhead']);
      expect(res.note).toMatch(/connect_brand/);
    });

    it('links the knowledge through linkPlaybook with the source file ids, after the agent exists', async () => {
      const c = clientFor();
      const linkPlaybook = jest.fn(async () => ({
        linked_files: 2,
        left_out_files: ['arrowhead-training.md'],
      }));
      const res = await createAgent(
        c,
        { name: 'EmotiCopy | Wipertech', from_agent: 'agent_a' },
        { linkPlaybook },
      );
      expect(linkPlaybook).toHaveBeenCalledWith({
        agentId: 'agent_new',
        sourceFileIds: ['p1', 'p2', 'arrowhead-training'],
      });
      expect(res.knowledge).toEqual({ linked_files: 2, left_out_files: ['arrowhead-training.md'] });
      expect(c.sent['POST /api/agents'].tool_resources).toBeUndefined();
    });

    it('keeps the agent and reports when linking fails', async () => {
      const c = clientFor();
      const res = await createAgent(
        c,
        { name: 'EmotiCopy | Wipertech', from_agent: 'agent_a' },
        {
          linkPlaybook: async () => {
            throw new Error('db down');
          },
        },
      );
      expect(res.agent.id).toBe('agent_new');
      expect(res.knowledge_error).toBe('db down');
    });
  });

  describe('from an agent the caller can only view (/expanded is 403)', () => {
    const forbidden = () => {
      throw new LibreError('Forbidden', { status: 403 });
    };
    const viewOnly = (over = {}) => ({
      _id: 'mongoT',
      id: 'agent_t',
      name: 'KMH Template',
      description: 'the template',
      conversation_starters: ['hi'],
      provider: 'anthropic',
      model: 'claude-sonnet',
      model_parameters: { temperature: 0.4 },
      ...over,
    });

    it('copies what the plain read returns when it has instructions, model and provider', async () => {
      const plain = viewOnly({
        instructions: 'be brief',
        skills: ['sk2'],
        skills_enabled: true,
        skills_scope: 'selected',
        tools: ['sys__all__sys_mcp_klaviyo-x'],
        category: 'tpl',
      });
      const c = fakeClient(
        routes({ 'GET /api/agents/agent_t': plain, 'GET /api/agents/agent_t/expanded': forbidden }),
        { '/api/agents': [{ id: 'agent_t', name: 'KMH Template' }], '/api/skills': skills },
      );
      const res = await createAgent(c, { name: 'Arrowhead', from_agent: 'KMH Template' });
      expect(c.sent['POST /api/agents']).toEqual({
        name: 'Arrowhead',
        instructions: 'be brief',
        provider: 'anthropic',
        model: 'claude-sonnet',
        model_parameters: { temperature: 0.4 },
        skills: ['sk2'],
        skills_enabled: true,
        skills_scope: 'selected',
        tools: [],
        category: 'tpl',
        conversation_starters: ['hi'],
      });
      expect(res.agent.id).toBe('agent_new');
      expect(res.left_out_connections).toEqual(['klaviyo-x']);
    });

    it('refuses with from_agent_not_editable when the plain read has no instructions', async () => {
      const c = fakeClient(
        routes({
          'GET /api/agents/agent_t': viewOnly(),
          'GET /api/agents/agent_t/expanded': forbidden,
        }),
        { '/api/agents': [{ id: 'agent_t', name: 'KMH Template' }], '/api/skills': skills },
      );
      await expect(
        createAgent(c, { name: 'Arrowhead', from_agent: 'KMH Template' }),
      ).rejects.toMatchObject({
        code: 'from_agent_not_editable',
        message: 'You need edit access to copy this agent; ask its owner or an admin.',
      });
      expect(c.calls).not.toContain('POST /api/agents');
    });

    it('refuses when the plain read lacks the model or provider', async () => {
      const c = fakeClient(
        routes({
          'GET /api/agents/agent_t': viewOnly({ instructions: 'x', provider: undefined }),
          'GET /api/agents/agent_t/expanded': forbidden,
        }),
        { '/api/skills': skills },
      );
      await expect(
        createAgent(c, { name: 'Arrowhead', from_agent: 'agent_t' }),
      ).rejects.toMatchObject({ code: 'from_agent_not_editable' });
      expect(c.calls).not.toContain('POST /api/agents');
    });
  });

  it('returns the created agent with read_back_error when the first read-back fails', async () => {
    const c = fakeClient(
      routes({
        'GET /api/agents/agent_new/expanded': () => {
          throw new LibreError('boom', { status: 500 });
        },
      }),
      { '/api/skills': skills },
    );
    const res = await createAgent(c, { name: 'Arrowhead' });
    expect(c.calls.filter((k) => k === 'POST /api/agents')).toHaveLength(1);
    expect(res.agent).toMatchObject({ id: 'agent_new', name: 'Arrowhead' });
    expect(res.read_back_error).toBe('boom');
    expect(res.dropped).toEqual([]);
  });

  it('reports unknown skills and servers as dropped and keeps them out of the payload', async () => {
    const c = fakeClient(routes(), { '/api/skills': skills });
    const res = await createAgent(c, {
      name: 'Arrowhead',
      skills: ['kmh-brand-voice', 'nope'],
      mcp_servers: ['ghost'],
    });
    const body = c.sent['POST /api/agents'];
    expect(body.skills).toEqual(['sk1']);
    expect(body.tools).toEqual([]);
    expect(res.dropped).toEqual(['skill:nope', 'mcp_server:ghost']);
  });

  it('reports what the read-back is missing', async () => {
    const c = fakeClient(
      routes({ 'GET /api/agents/agent_new/expanded': newAgent({ tools: [], skills: [] }) }),
      { '/api/skills': skills },
    );
    const res = await createAgent(c, {
      name: 'Arrowhead',
      skills: ['kmh-brand-voice'],
      mcp_servers: ['klaviyo-arrowhead'],
    });
    expect(res.dropped).toEqual(['skill:kmh-brand-voice', 'mcp_server:klaviyo-arrowhead']);
  });

  it('returns the created agent with share_error when sharing fails', async () => {
    const c = fakeClient(
      routes({
        'PUT /api/permissions/agent/mongoNew': () => {
          throw new LibreError('denied', { status: 403 });
        },
      }),
      { '/api/skills': skills },
    );
    const res = await createAgent(c, { name: 'Arrowhead' });
    expect(res.agent.id).toBe('agent_new');
    expect(res.share_error).toBe('denied');
  });

  it('finds the Mongo id when the POST response and read-back lack _id', async () => {
    const bare = { id: 'agent_new', name: 'Arrowhead' };
    const c = fakeClient(
      routes({
        'POST /api/agents': bare,
        'GET /api/agents/agent_new/expanded': bare,
      }),
      { '/api/skills': skills },
    );
    const res = await createAgent(c, { name: 'Arrowhead' });
    expect(c.calls).toContain('PUT /api/permissions/agent/mongoNew');
    expect(res.share_error).toBeUndefined();
  });

  it('still returns the created agent when the read-back fails', async () => {
    const c = fakeClient(routes(), { '/api/skills': skills });
    let n = 0;
    const base = c.json.getMockImplementation();
    c.json.mockImplementation(async (m, p, o) => {
      if (m === 'GET' && p === '/api/agents/agent_new/expanded' && ++n > 1) {
        throw new LibreError('boom', { status: 500 });
      }
      return base(m, p, o);
    });
    const res = await createAgent(c, { name: 'Arrowhead' });
    expect(res.agent).toMatchObject({ id: 'agent_new', name: 'Arrowhead' });
  });

  it('disables skills when from_agent has them and skills is []', async () => {
    const template = {
      id: 'agent_t',
      _id: 'mongoT',
      name: 'T',
      skills: ['sk2'],
      skills_enabled: true,
    };
    const c = fakeClient(
      routes({ 'GET /api/agents/agent_t': template, 'GET /api/agents/agent_t/expanded': template }),
      { '/api/skills': skills },
    );
    await createAgent(c, { name: 'Arrowhead', from_agent: 'agent_t', skills: [] });
    expect(c.sent['POST /api/agents']).toMatchObject({ skills: [], skills_enabled: false });
  });

  it('skips the MCP catalogue when no servers are asked for', async () => {
    const c = fakeClient(routes(), { '/api/skills': skills });
    await createAgent(c, { name: 'Arrowhead' });
    expect(c.calls).not.toContain('GET /api/mcp/tools');
  });

  it('honours shared:false', async () => {
    const c = fakeClient(routes(), { '/api/skills': skills });
    const res = await createAgent(c, { name: 'Arrowhead', shared: false });
    // Nothing to revoke on a new agent: only ADMIN gets its viewer grant.
    expect(c.sent['PUT /api/permissions/agent/mongoNew']).toEqual({
      updated: [{ type: 'role', id: 'ADMIN', accessRoleId: 'agent_viewer' }],
      removed: [],
    });
    expect(res.agent.shared).toBe(false);
  });
});

describe('updateAgent', () => {
  const current = (over = {}) => ({
    id: 'agent_1',
    _id: 'mongo1',
    name: 'Arrowhead',
    instructions: 'x',
    tools: ['file_search', 'foo_mcp_klaviyo-arrowhead', 'sys__all__sys_mcp_klaviyo-arrowhead'],
    skills: ['sk1'],
    ...over,
  });
  const setup = (afterOver) => {
    let patched = false;
    return fakeClient(
      {
        ...baseRoutes,
        ...shareRoutes,
        'GET /api/permissions/agent/mongo1': { principals: [{ type: 'role', id: 'USER' }] },
        'PUT /api/permissions/agent/mongo1': {},
        'GET /api/agents/agent_1': current(),
        'PATCH /api/agents/agent_1': () => {
          patched = true;
          return {};
        },
        'GET /api/agents/agent_1/expanded': () =>
          patched && afterOver ? current(afterOver()) : current(),
      },
      { '/api/skills': skills },
    );
  };

  describe('instructions_edits', () => {
    const BLOCK =
      '# EmotiCopy\n- Brand: <BRAND NAME>\n- Brand docs: <brand>-training.md\nRest of a long playbook.';
    const withBlock = () =>
      fakeClient(
        {
          ...baseRoutes,
          ...shareRoutes,
          'GET /api/permissions/agent/mongo1': { principals: [{ type: 'role', id: 'USER' }] },
          'GET /api/agents/agent_1': current({ instructions: BLOCK }),
          'PATCH /api/agents/agent_1': {},
          'GET /api/agents/agent_1/expanded': () => current({ instructions: BLOCK }),
        },
        { '/api/skills': skills },
      );

    it('fills the BRAND block without resending the rest', async () => {
      const c = withBlock();
      await updateAgent(c, 'agent_1', {
        instructions_edits: [
          { find: '- Brand: <BRAND NAME>', replace: '- Brand: Wipertech' },
          {
            find: '- Brand docs: <brand>-training.md',
            replace: '- Brand docs: wipertech-training.md',
          },
        ],
      });
      expect(c.sent['PATCH /api/agents/agent_1'].instructions).toBe(
        '# EmotiCopy\n- Brand: Wipertech\n- Brand docs: wipertech-training.md\nRest of a long playbook.',
      );
    });

    it('changes nothing when one edit does not match', async () => {
      const c = withBlock();
      await expect(
        updateAgent(c, 'agent_1', {
          instructions_edits: [
            { find: '- Brand: <BRAND NAME>', replace: '- Brand: Wipertech' },
            { find: '- Archetype: nope', replace: 'x' },
          ],
        }),
      ).rejects.toMatchObject({ code: 'edit_not_found' });
      expect(c.sent['PATCH /api/agents/agent_1']).toBeUndefined();
    });

    it('refuses a find that appears twice', async () => {
      const c = withBlock();
      await expect(
        updateAgent(c, 'agent_1', { instructions_edits: [{ find: '- Brand', replace: 'x' }] }),
      ).rejects.toMatchObject({ code: 'edit_ambiguous' });
    });

    it('refuses instructions and instructions_edits together', async () => {
      await expect(
        updateAgent(withBlock(), 'agent_1', {
          instructions: 'all new',
          instructions_edits: [{ find: '- Brand: <BRAND NAME>', replace: 'x' }],
        }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
    });
  });

  it('skips the MCP catalogue when no server fields are given', async () => {
    const c = setup(() => ({ name: 'Arrowhead Co' }));
    await updateAgent(c, 'agent_1', { name: 'Arrowhead Co' });
    expect(c.calls).not.toContain('GET /api/mcp/tools');
  });

  it('appends a server to the existing tools', async () => {
    const c = setup(() => ({
      tools: [
        'file_search',
        'foo_mcp_klaviyo-arrowhead',
        'sys__all__sys_mcp_klaviyo-arrowhead',
        'sys__all__sys_mcp_klaviyo-x',
      ],
    }));
    const res = await updateAgent(c, 'agent_1', { add_mcp_servers: ['klaviyo-x'] });
    expect(c.sent['PATCH /api/agents/agent_1']).toEqual({
      tools: [
        'file_search',
        'foo_mcp_klaviyo-arrowhead',
        'sys__all__sys_mcp_klaviyo-arrowhead',
        'sys__all__sys_mcp_klaviyo-x',
      ],
    });
    expect(res.changes.mcp_servers).toEqual({
      before: ['klaviyo-arrowhead'],
      after: ['klaviyo-arrowhead', 'klaviyo-x'],
    });
    expect(res.dropped).toEqual([]);
  });

  it('removes a server and its hand-picked tools', async () => {
    const c = setup(() => ({ tools: ['file_search'] }));
    await updateAgent(c, 'agent_1', { remove_mcp_servers: ['klaviyo-arrowhead'] });
    expect(c.sent['PATCH /api/agents/agent_1']).toEqual({ tools: ['file_search'] });
  });

  it('adds and removes skills by name and sets the scope', async () => {
    const c = setup(() => ({ skills: ['sk2'] }));
    const res = await updateAgent(c, 'agent_1', {
      add_skills: ['other'],
      remove_skills: ['kmh-brand-voice'],
    });
    expect(c.sent['PATCH /api/agents/agent_1']).toEqual({
      skills: ['sk2'],
      skills_enabled: true,
      skills_scope: 'selected',
    });
    expect(res.changes.skills).toEqual({ before: ['kmh-brand-voice'], after: ['other'] });
  });

  it('sends no PATCH when nothing changes', async () => {
    const c = setup();
    const res = await updateAgent(c, 'agent_1', {
      name: 'Arrowhead',
      add_mcp_servers: ['klaviyo-arrowhead'],
    });
    expect(c.calls.some((k) => k.startsWith('PATCH'))).toBe(false);
    expect(res).toEqual({ agent: { id: 'agent_1', name: 'Arrowhead' }, changes: {}, dropped: [] });
  });

  it('reports an unknown server as dropped and a rejected one from the read-back', async () => {
    const c = setup(() => ({}));
    const res = await updateAgent(c, 'agent_1', { add_mcp_servers: ['ghost', 'klaviyo-x'] });
    expect(res.dropped).toEqual(['mcp_server:ghost', 'mcp_server:klaviyo-x']);
  });

  it('changes sharing only when it differs', async () => {
    const c = setup();
    const res = await updateAgent(c, 'agent_1', { shared: false });
    expect(res.changes.shared).toEqual({ before: true, after: false });
    expect(c.sent['PUT /api/permissions/agent/mongo1'].removed).toEqual([
      { type: 'role', id: 'USER' },
    ]);
  });

  it('keeps applied changes and reports share_error when sharing fails', async () => {
    const c = setup();
    const base = c.json.getMockImplementation();
    c.json.mockImplementation(async (m, p, o) => {
      if (m === 'PUT') {
        throw new LibreError('denied', { status: 403 });
      }
      return base(m, p, o);
    });
    const res = await updateAgent(c, 'agent_1', { name: 'Renamed', shared: false });
    expect(c.sent['PATCH /api/agents/agent_1']).toEqual({ name: 'Renamed' });
    expect(res.share_error).toBe('denied');
    expect(res.changes.shared).toBeUndefined();
  });

  describe('when the caller cannot read the sharing (an editor without SHARE)', () => {
    const unreadable = (putResult) => {
      const c = setup();
      const base = c.json.getMockImplementation();
      c.json.mockImplementation(async (m, p, o) => {
        if (m === 'GET' && p === '/api/permissions/agent/mongo1') {
          c.calls.push(`${m} ${p}`);
          throw new LibreError('Forbidden', { status: 403 });
        }
        if (m === 'PUT' && putResult instanceof Error) {
          c.calls.push(`${m} ${p}`);
          throw putResult;
        }
        return base(m, p, o);
      });
      return c;
    };

    it('still sends the share PUT and reports before as unknown', async () => {
      const c = unreadable();
      const res = await updateAgent(c, 'agent_1', { shared: true });
      expect(c.calls).toContain('PUT /api/permissions/agent/mongo1');
      expect(res.changes.shared).toEqual({ before: null, after: true });
      expect(res.share_error).toBeUndefined();
    });

    it("surfaces Libre's 403 on the PUT as share_error, never a silent no-op", async () => {
      const c = unreadable(new LibreError('Forbidden', { status: 403 }));
      const res = await updateAgent(c, 'agent_1', { shared: false });
      expect(c.calls).toContain('PUT /api/permissions/agent/mongo1');
      expect(res.share_error).toBe('Forbidden');
      expect(res.changes.shared).toBeUndefined();
    });
  });

  it('reports unknown names in remove lists as dropped', async () => {
    const c = setup();
    const res = await updateAgent(c, 'agent_1', {
      remove_skills: ['nope'],
      remove_mcp_servers: ['ghost'],
    });
    expect(res.dropped).toEqual(['skill:nope', 'mcp_server:ghost']);
  });

  it('leaves sharing alone when it already matches', async () => {
    const c = setup();
    const res = await updateAgent(c, 'agent_1', { shared: true });
    expect(res.changes).toEqual({});
    expect(c.sent['PUT /api/permissions/agent/mongo1']).toBeUndefined();
  });
});

describe('shareAgent', () => {
  const c = () =>
    fakeClient({
      ...shareRoutes,
      'GET /api/agents/agent_1': { id: 'agent_1', _id: 'mongo1' },
      'PUT /api/permissions/agent/mongo1': {},
    });

  it('un-sharing removes USER and keeps ADMIN', async () => {
    const client = c();
    expect(await shareAgent(client, 'agent_1', false)).toEqual({
      agent: { id: 'agent_1', name: null },
      shared: false,
    });
    expect(client.sent['PUT /api/permissions/agent/mongo1']).toEqual({
      updated: [{ type: 'role', id: 'ADMIN', accessRoleId: 'agent_viewer' }],
      removed: [{ type: 'role', id: 'USER' }],
    });
  });

  it('sharing grants USER and ADMIN the viewer role', async () => {
    const client = c();
    await shareAgent(client, 'agent_1', true);
    expect(client.sent['PUT /api/permissions/agent/mongo1']).toEqual({
      updated: [
        { type: 'role', id: 'USER', accessRoleId: 'agent_viewer' },
        { type: 'role', id: 'ADMIN', accessRoleId: 'agent_viewer' },
      ],
      removed: [],
    });
  });
});

describe('shareAgent keeps existing grants', () => {
  const c = (principals) =>
    fakeClient({
      ...shareRoutes,
      'GET /api/agents/agent_1': { id: 'agent_1', _id: 'mongo1', name: 'Arrowhead' },
      'GET /api/permissions/agent/mongo1': { principals },
      'PUT /api/permissions/agent/mongo1': {},
    });
  const role = (id, accessRoleId) => ({ type: 'role', id, accessRoleId });

  it('sharing does not downgrade a USER editor grant to viewer', async () => {
    const client = c([role('USER', 'agent_editor'), role('ADMIN', 'agent_viewer')]);
    const res = await shareAgent(client, 'agent_1', true);
    expect(res.shared).toBe(true);
    expect(client.calls.some((k) => k.startsWith('PUT'))).toBe(false);
  });

  it('sharing grants only the roles that hold nothing yet', async () => {
    const client = c([role('USER', 'agent_editor')]);
    await shareAgent(client, 'agent_1', true);
    expect(client.sent['PUT /api/permissions/agent/mongo1']).toEqual({
      updated: [role('ADMIN', 'agent_viewer')],
      removed: [],
    });
  });

  it('un-sharing keeps an ADMIN editor grant', async () => {
    const client = c([role('USER', 'agent_viewer'), role('ADMIN', 'agent_editor')]);
    const res = await shareAgent(client, 'agent_1', false);
    expect(res.shared).toBe(false);
    expect(client.sent['PUT /api/permissions/agent/mongo1']).toEqual({
      updated: [],
      removed: [{ type: 'role', id: 'USER' }],
    });
  });
});

describe('deleteAgent', () => {
  const c = () =>
    fakeClient(
      { 'DELETE /api/agents/agent_1': {} },
      { '/api/agents': [{ id: 'agent_1', _id: 'mongo1', name: 'Arrowhead' }] },
    );

  it('refuses a name that is not exact', async () => {
    const client = c();
    await expect(deleteAgent(client, 'Arrowhead', 'arrowhead')).rejects.toMatchObject({
      code: 'confirm_mismatch',
    });
    expect(client.calls.some((k) => k.startsWith('DELETE'))).toBe(false);
  });

  it('deletes on the exact name', async () => {
    const client = c();
    const res = await deleteAgent(client, 'Arrowhead', 'Arrowhead');
    expect(client.calls).toContain('DELETE /api/agents/agent_1');
    expect(res).toEqual({ deleted: { id: 'agent_1', name: 'Arrowhead' } });
  });
});
