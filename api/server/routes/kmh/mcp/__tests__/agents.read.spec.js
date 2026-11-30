const { LibreError } = require('../libre');
const {
  ToolError,
  resolveAgent,
  listAgents,
  getAgent,
  listSkills,
  listModels,
  listMcpServers,
} = require('../agents');

/** Hand-written fake: routes maps "METHOD path" to a value or a function. */
function fakeClient(routes, lists = {}) {
  const calls = [];
  return {
    // KMH: no agent uses a blocked MCP server here (blocked.spec.js covers that).
    blockedAgentIds: jest.fn(async () => new Set()),
    blockedSkillIds: jest.fn(async () => new Set()),
    calls,
    json: jest.fn(async (method, path, opts) => {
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
  };
}

const arrowhead = (over = {}) => ({
  id: 'agent_1',
  _id: 'mongo1',
  name: 'Arrowhead',
  description: 'desc',
  category: 'general',
  isEditable: true,
  owner_contact: { name: 'Stan' },
  ...over,
});

describe('resolveAgent', () => {
  it('fetches an agent_ ref directly and never lists', async () => {
    const c = fakeClient({ 'GET /api/agents/agent_abc': arrowhead({ id: 'agent_abc' }) });
    const a = await resolveAgent(c, 'agent_abc');
    expect(a.id).toBe('agent_abc');
    expect(c.calls).toEqual(['GET /api/agents/agent_abc']);
  });

  it('turns a 404 on a direct id into agent_not_found', async () => {
    const c = fakeClient({});
    await expect(resolveAgent(c, 'agent_zzz')).rejects.toMatchObject({ code: 'agent_not_found' });
  });

  it('matches a name exactly, case-insensitively', async () => {
    const c = fakeClient(
      {},
      { '/api/agents': [arrowhead(), arrowhead({ id: 'agent_2', name: 'Arrowhead Two' })] },
    );
    const a = await resolveAgent(c, 'arrowhead');
    expect(a.id).toBe('agent_1');
  });

  it('throws agent_ambiguous listing every candidate id, name and owner', async () => {
    const c = fakeClient(
      {},
      {
        '/api/agents': [arrowhead(), arrowhead({ id: 'agent_2', owner_contact: { name: 'Pat' } })],
      },
    );
    const err = await resolveAgent(c, 'Arrowhead').catch((e) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect(err.code).toBe('agent_ambiguous');
    expect(err.message).toContain('agent_1');
    expect(err.message).toContain('agent_2');
    expect(err.message).toContain('Stan');
    expect(err.message).toContain('Pat');
  });

  it('throws agent_not_found for an unknown name', async () => {
    const c = fakeClient({}, { '/api/agents': [arrowhead()] });
    await expect(resolveAgent(c, 'nope')).rejects.toMatchObject({ code: 'agent_not_found' });
  });
});

describe('listAgents', () => {
  const lists = {
    '/api/agents': [
      arrowhead(),
      arrowhead({
        id: 'agent_2',
        name: 'Sales',
        description: 'pipeline',
        category: 'sales',
        isEditable: false,
      }),
    ],
  };
  it('maps fields and canEdit', async () => {
    const out = await listAgents(fakeClient({}, lists), {});
    expect(out).toEqual([
      { id: 'agent_1', name: 'Arrowhead', description: 'desc', category: 'general', canEdit: true },
      { id: 'agent_2', name: 'Sales', description: 'pipeline', category: 'sales', canEdit: false },
    ]);
  });
  it('filters by search (name or description) and category', async () => {
    expect((await listAgents(fakeClient({}, lists), { search: 'PIPE' })).map((a) => a.id)).toEqual([
      'agent_2',
    ]);
    expect(
      (await listAgents(fakeClient({}, lists), { category: 'general' })).map((a) => a.id),
    ).toEqual(['agent_1']);
  });
});

describe('getAgent', () => {
  const expanded = {
    id: 'agent_1',
    _id: 'mongo1',
    name: 'Arrowhead',
    description: 'desc',
    category: 'general',
    instructions: 'be nice',
    model: 'claude',
    provider: 'anthropic',
    model_parameters: { temperature: 0.2 },
    skills: ['sk1'],
    tools: ['sys__all__sys_mcp_klaviyo-arrowhead', 'list_x_mcp_klaviyo-arrowhead', 'file_search'],
    tool_resources: { file_search: { file_ids: ['f1'] } },
  };
  const base = () => ({
    'GET /api/agents/agent_1': arrowhead(),
    'GET /api/agents/agent_1/expanded': expanded,
    'GET /api/files/agent/agent_1': [{ file_id: 'f1', filename: 'brief.pdf' }],
    'GET /api/permissions/agent/mongo1': { principals: [{ type: 'role', id: 'USER' }] },
  });
  const skillLists = { '/api/skills': [{ _id: 'sk1', name: 'kmh-brand-voice', description: 'd' }] };

  it('maps skill ids to names, derives mcp servers, files and shared', async () => {
    const out = await getAgent(fakeClient(base(), skillLists), 'agent_1');
    expect(out).toEqual({
      id: 'agent_1',
      name: 'Arrowhead',
      description: 'desc',
      category: 'general',
      instructions: 'be nice',
      model: 'claude',
      provider: 'anthropic',
      model_parameters: { temperature: 0.2 },
      skills: ['kmh-brand-voice'],
      mcp_servers: ['klaviyo-arrowhead'],
      files: [{ file_id: 'f1', filename: 'brief.pdf' }],
      shared: true,
    });
  });

  it('reports shared false when no USER role principal', async () => {
    const r = base();
    r['GET /api/permissions/agent/mongo1'] = { principals: [{ type: 'user', id: 'u1' }] };
    expect((await getAgent(fakeClient(r), 'agent_1')).shared).toBe(false);
  });

  it('reports shared null (unknown) when the caller cannot read the sharing (403)', async () => {
    const r = base();
    r['GET /api/permissions/agent/mongo1'] = new LibreError('Forbidden', { status: 403 });
    expect((await getAgent(fakeClient(r), 'agent_1')).shared).toBeNull();
  });

  it('falls back to the capabilities summary with limited:true on 403', async () => {
    const r = base();
    r['GET /api/agents/agent_1/expanded'] = new LibreError('forbidden', { status: 403 });
    r['GET /api/agents/agent_1/capabilities'] = { id: 'agent_1', model: 'claude', skills: ['s'] };
    const out = await getAgent(fakeClient(r), 'agent_1');
    expect(out).toEqual({
      id: 'agent_1',
      name: 'Arrowhead',
      model: 'claude',
      skills: ['s'],
      limited: true,
    });
  });

  it('names the agent in the limited summary when found by name', async () => {
    const r = base();
    r['GET /api/agents/agent_1/expanded'] = new LibreError('forbidden', { status: 403 });
    r['GET /api/agents/agent_1/capabilities'] = { model: 'claude' };
    const c = fakeClient(r, { '/api/agents': [arrowhead()] });
    const out = await getAgent(c, 'arrowhead');
    expect(out).toMatchObject({ id: 'agent_1', name: 'Arrowhead', limited: true });
  });

  it('rethrows non-403 errors', async () => {
    const r = base();
    r['GET /api/agents/agent_1/expanded'] = new LibreError('boom', { status: 500 });
    await expect(getAgent(fakeClient(r), 'agent_1')).rejects.toMatchObject({ status: 500 });
  });
});

describe('catalogues', () => {
  it('listSkills', async () => {
    const c = fakeClient(
      {},
      { '/api/skills': [{ _id: 'a', name: 'n', description: 'd', extra: 1 }] },
    );
    expect(await listSkills(c)).toEqual([{ name: 'n', description: 'd' }]);
    expect(c.listAll).toHaveBeenCalledWith('/api/skills', 'skills');
  });
  it('listModels', async () => {
    const c = fakeClient({
      'GET /api/config': {
        modelSpecs: {
          list: [
            { name: 'a', label: 'A', default: true, preset: { endpoint: 'e', model: 'm1' } },
            { name: 'b', label: 'B', preset: { endpoint: 'e', model: 'm2' } },
          ],
        },
      },
    });
    expect(await listModels(c)).toEqual([
      { name: 'a', label: 'A', model: 'm1', default: true },
      { name: 'b', label: 'B', model: 'm2', default: false },
    ]);
  });
  it('listModels tolerates no modelSpecs', async () => {
    expect(await listModels(fakeClient({ 'GET /api/config': {} }))).toEqual([]);
  });
  it('listMcpServers', async () => {
    const c = fakeClient({
      'GET /api/mcp/tools': {
        servers: { s1: { name: 's1', tools: [] }, s2: { name: 's2', title: 'Two' } },
      },
    });
    expect(await listMcpServers(c)).toEqual([
      { name: 's1', title: 's1' },
      { name: 's2', title: 'Two' },
    ]);
  });
  it('listMcpServers waits longer than the default for the cold MCP catalogue', async () => {
    const c = fakeClient({ 'GET /api/mcp/tools': { servers: {} } });
    await listMcpServers(c);
    expect(c.json).toHaveBeenCalledWith('GET', '/api/mcp/tools', { timeoutMs: 120000 });
  });
});
