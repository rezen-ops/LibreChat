const {
  BLOCKED_MCP_SERVERS,
  isBlockedServer,
  usesBlockedServer,
  linkedAgentIds,
  skillToolsOf,
  createBlockedSkillIds,
  createBlockedAgentIds,
} = require('../policy');

describe('BLOCKED_MCP_SERVERS', () => {
  it('blocks Commslayer', () => {
    expect(BLOCKED_MCP_SERVERS).toContain('commslayer');
  });
});

describe('isBlockedServer', () => {
  it.each(['commslayer', 'Commslayer', 'COMMSLAYER', ' commslayer '])('blocks %p', (name) => {
    expect(isBlockedServer(name)).toBe(true);
  });

  it.each(['stratos-arrowhead', 'commslayer-2', 'notion', '', null, undefined, 42])(
    'allows %p',
    (name) => {
      expect(isBlockedServer(name)).toBe(false);
    },
  );
});

describe('usesBlockedServer', () => {
  it('finds a whole-server entry', () => {
    expect(usesBlockedServer(['web_search', 'sys__all__sys_mcp_commslayer'])).toBe(true);
  });

  it('finds a single tool of the server', () => {
    expect(usesBlockedServer(['conversations_list_mcp_commslayer'])).toBe(true);
  });

  it('reads the server after the LAST delimiter, case-insensitively', () => {
    expect(usesBlockedServer(['weird_mcp_name_mcp_Commslayer'])).toBe(true);
    expect(usesBlockedServer(['x_mcp_commslayer_mcp_notion'])).toBe(false);
  });

  it('allows other servers, plain tools and junk', () => {
    expect(usesBlockedServer(['sys__all__sys_mcp_stratos-arrowhead', 'file_search'])).toBe(false);
    expect(usesBlockedServer([])).toBe(false);
    expect(usesBlockedServer(undefined)).toBe(false);
    expect(usesBlockedServer([null, 7, {}])).toBe(false);
  });
});

const CS = 'sys__all__sys_mcp_commslayer';

/**
 * A fake Agent/Skill store: agents and skills by id; every query is recorded.
 * findAgents answers only the ids asked, like `{ id: { $in: ids } }`.
 */
function store({ agents = [], skills = [], alwaysApply = [] } = {}) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const skillById = new Map(skills.map((s) => [String(s._id), s]));
  const deps = {
    findAgents: jest.fn(async (ids) => ids.map((id) => byId.get(id)).filter(Boolean)),
    findSkills: jest.fn(async (ids) => ids.map((id) => skillById.get(id)).filter(Boolean)),
    findAlwaysApplySkills: jest.fn(async () => alwaysApply),
  };
  return { deps, blockedAgentIds: createBlockedAgentIds(deps) };
}

describe('linkedAgentIds', () => {
  it('reads edges, legacy agent_ids and subagents (ids and graphs)', () => {
    const ids = linkedAgentIds({
      edges: [
        { from: 'agent_a', to: 'agent_b' },
        { from: ['agent_c'], to: ['agent_d', 'agent_e'] },
      ],
      agent_ids: ['agent_f'],
      subagents: {
        agent_ids: ['agent_g'],
        graphs: [
          {
            agent_ids: ['agent_h'],
            entry_agent_id: 'agent_i',
            result_agent_id: 'agent_j',
            edges: [{ from: 'agent_k', to: 'agent_l' }],
          },
        ],
      },
    });
    expect(ids.sort()).toEqual(
      'abcdefghijkl'
        .split('')
        .map((c) => `agent_${c}`)
        .sort(),
    );
  });

  it('tolerates missing and junk fields', () => {
    expect(linkedAgentIds({})).toEqual([]);
    expect(linkedAgentIds(null)).toEqual([]);
    expect(linkedAgentIds({ edges: [null, { to: 7 }], subagents: 'x' })).toEqual([]);
  });
});

describe('skillToolsOf', () => {
  it('reads the column and the frontmatter (string or list)', () => {
    expect(skillToolsOf({ allowedTools: ['a'], frontmatter: { 'allowed-tools': 'b' } })).toEqual([
      'a',
      'b',
    ]);
    expect(skillToolsOf({ frontmatter: { 'allowed-tools': ['c', 1] } })).toEqual(['c']);
    expect(skillToolsOf({})).toEqual([]);
  });
});

describe('createBlockedSkillIds', () => {
  it('returns the skills whose allowed tools touch a blocked server, from one query', async () => {
    const find = jest.fn(async () => [
      { _id: { toString: () => 's1' }, allowedTools: ['conversations_list_mcp_commslayer'] },
      { _id: 's2', frontmatter: { 'allowed-tools': CS } },
      { _id: 's3', allowedTools: ['web_search'] },
    ]);
    const out = await createBlockedSkillIds(find)(['s1', 's2', 's3', 's1']);
    expect(out).toEqual(new Set(['s1', 's2']));
    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith(['s1', 's2', 's3']);
  });

  it('never queries for no ids, and fails closed', async () => {
    const find = jest.fn(async () => {
      throw new Error('db down');
    });
    await expect(createBlockedSkillIds(find)([])).resolves.toEqual(new Set());
    await expect(createBlockedSkillIds(find)(['s1'])).rejects.toThrow('db down');
  });
});

describe('createBlockedAgentIds', () => {
  it('blocks agents whose own tools use the server, from one query when nothing links', async () => {
    const { deps, blockedAgentIds } = store({
      agents: [
        { id: 'agent_vn', tools: [CS] },
        { id: 'agent_ok', tools: ['sys__all__sys_mcp_notion'] },
        { id: 'agent_bare' },
      ],
    });
    const out = await blockedAgentIds(['agent_vn', 'agent_ok', 'agent_bare', 'agent_vn']);
    expect(out).toEqual(new Set(['agent_vn']));
    expect(deps.findAgents).toHaveBeenCalledTimes(1);
    expect(deps.findAgents).toHaveBeenCalledWith(['agent_vn', 'agent_ok', 'agent_bare']);
  });

  it('blocks on mcpServerNames too', async () => {
    const { blockedAgentIds } = store({
      agents: [{ id: 'agent_x', mcpServerNames: ['commslayer'] }],
    });
    expect(await blockedAgentIds(['agent_x'])).toEqual(new Set(['agent_x']));
  });

  it('never queries for no ids', async () => {
    const { deps, blockedAgentIds } = store();
    expect(await blockedAgentIds([undefined, '', null])).toEqual(new Set());
    expect(deps.findAgents).not.toHaveBeenCalled();
  });

  it('only answers for the ids asked', async () => {
    const { blockedAgentIds } = store({
      agents: [{ id: 'agent_vn', tools: [CS] }, { id: 'agent_ok' }],
    });
    expect(await blockedAgentIds(['agent_ok'])).toEqual(new Set());
  });

  it('fails closed: a failed query rejects', async () => {
    const deps = {
      findAgents: jest.fn(async () => {
        throw new Error('db down');
      }),
      findSkills: jest.fn(),
      findAlwaysApplySkills: jest.fn(),
    };
    await expect(createBlockedAgentIds(deps)(['agent_vn'])).rejects.toThrow('db down');
  });

  describe('linked agents', () => {
    const VN = { id: 'agent_vn', tools: [CS] };

    it.each([
      ['a handoff edge to it', { edges: [{ from: 'agent_ok', to: 'agent_vn' }] }],
      ['a handoff edge from it', { edges: [{ from: ['agent_vn'], to: 'agent_ok' }] }],
      ['legacy agent_ids', { agent_ids: ['agent_vn'] }],
      ['subagents.agent_ids', { subagents: { enabled: true, agent_ids: ['agent_vn'] } }],
      [
        'subagents.graphs[].agent_ids',
        { subagents: { enabled: true, graphs: [{ agent_ids: ['agent_x', 'agent_vn'] }] } },
      ],
    ])('blocks an agent linking it through %s', async (_how, links) => {
      const { blockedAgentIds } = store({ agents: [{ id: 'agent_ok', ...links }, VN] });
      expect(await blockedAgentIds(['agent_ok'])).toEqual(new Set(['agent_ok']));
    });

    it('blocks through a two-hop chain', async () => {
      const { deps, blockedAgentIds } = store({
        agents: [
          { id: 'agent_a', edges: [{ from: 'agent_a', to: 'agent_b' }] },
          { id: 'agent_b', subagents: { agent_ids: ['agent_vn'] } },
          VN,
          { id: 'agent_c' },
        ],
      });
      expect(await blockedAgentIds(['agent_a', 'agent_c'])).toEqual(new Set(['agent_a']));
      expect(deps.findAgents).toHaveBeenCalledTimes(3);
    });

    it('is cycle-safe', async () => {
      const { deps, blockedAgentIds } = store({
        agents: [
          { id: 'agent_a', agent_ids: ['agent_b'] },
          { id: 'agent_b', agent_ids: ['agent_a', 'agent_c'] },
          { id: 'agent_c', edges: [{ from: 'agent_c', to: 'agent_a' }] },
        ],
      });
      expect(await blockedAgentIds(['agent_a'])).toEqual(new Set());
      expect(deps.findAgents.mock.calls.length).toBeLessThanOrEqual(3);

      const cyc = store({
        agents: [
          { id: 'agent_a', agent_ids: ['agent_b'] },
          { id: 'agent_b', agent_ids: ['agent_a', 'agent_vn'] },
          VN,
        ],
      });
      expect(await cyc.blockedAgentIds(['agent_a', 'agent_b'])).toEqual(
        new Set(['agent_a', 'agent_b']),
      );
    });

    it('a link to a missing agent is harmless', async () => {
      const { blockedAgentIds } = store({ agents: [{ id: 'agent_a', agent_ids: ['agent_gone'] }] });
      expect(await blockedAgentIds(['agent_a'])).toEqual(new Set());
    });

    it('fails closed past the depth cap', async () => {
      const chain = Array.from({ length: 8 }, (_, i) => ({
        id: `agent_${i}`,
        agent_ids: [`agent_${i + 1}`],
      }));
      const { blockedAgentIds } = store({ agents: chain });
      // agent_0's chain goes past 5 levels: agent_6 is never read, so agent_0 is blocked.
      expect(await blockedAgentIds(['agent_0'])).toEqual(new Set(['agent_0']));
      const short = store({ agents: chain.slice(0, 3).concat({ id: 'agent_3' }) });
      expect(await short.blockedAgentIds(['agent_0'])).toEqual(new Set());
    });

    it('fails closed past the width cap', async () => {
      const kids = Array.from({ length: 201 }, (_, i) => `agent_k${i}`);
      const { blockedAgentIds } = store({
        agents: [{ id: 'agent_wide', agent_ids: kids }, ...kids.map((id) => ({ id }))],
      });
      expect(await blockedAgentIds(['agent_wide'])).toEqual(new Set(['agent_wide']));
    });
  });

  describe('skills', () => {
    const BAD = { _id: 'skill_bad', allowedTools: ['conversations_list_mcp_commslayer'] };
    const GOOD = { _id: 'skill_ok', allowedTools: ['web_search'] };

    it('blocks an agent whose selected skills carry a blocked allowed tool', async () => {
      const { blockedAgentIds } = store({
        skills: [BAD, GOOD],
        agents: [
          { id: 'agent_a', skills_enabled: true, skills_scope: 'selected', skills: ['skill_bad'] },
          { id: 'agent_b', skills_enabled: true, skills: ['skill_ok'] },
          { id: 'agent_c', skills_enabled: false, skills: ['skill_bad'] },
        ],
      });
      expect(await blockedAgentIds(['agent_a', 'agent_b', 'agent_c'])).toEqual(
        new Set(['agent_a']),
      );
    });

    it('blocks a skills-scope "all" agent when an always-apply skill carries one', async () => {
      const { deps, blockedAgentIds } = store({
        alwaysApply: [GOOD, { ...BAD, alwaysApply: true }],
        agents: [
          { id: 'agent_all', skills_enabled: true, skills_scope: 'all' },
          { id: 'agent_unset', skills_enabled: true },
          { id: 'agent_none' },
        ],
      });
      expect(await blockedAgentIds(['agent_all', 'agent_unset', 'agent_none'])).toEqual(
        new Set(['agent_all', 'agent_unset']),
      );
      expect(deps.findAlwaysApplySkills).toHaveBeenCalledTimes(1);
    });

    it('never reads always-apply skills when no agent has scope "all"', async () => {
      const { deps, blockedAgentIds } = store({ agents: [{ id: 'agent_none' }] });
      await blockedAgentIds(['agent_none']);
      expect(deps.findAlwaysApplySkills).not.toHaveBeenCalled();
      expect(deps.findSkills).not.toHaveBeenCalled();
    });

    it('a linked agent with a blocked skill blocks the linking agent', async () => {
      const { blockedAgentIds } = store({
        skills: [BAD],
        agents: [
          { id: 'agent_a', agent_ids: ['agent_b'] },
          { id: 'agent_b', skills_enabled: true, skills: ['skill_bad'] },
        ],
      });
      expect(await blockedAgentIds(['agent_a'])).toEqual(new Set(['agent_a']));
    });
  });
});
