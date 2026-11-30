const {
  BLOCKED_MCP_SERVERS,
  isBlockedServer,
  usesBlockedServer,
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

describe('createBlockedAgentIds', () => {
  const rows = [
    { id: 'agent_vn', tools: ['sys__all__sys_mcp_commslayer'] },
    { id: 'agent_ok', tools: ['sys__all__sys_mcp_notion'] },
    { id: 'agent_bare' },
  ];

  it('returns the ids whose tools use a blocked server, from one query', async () => {
    const find = jest.fn(async () => rows);
    const blockedAgentIds = createBlockedAgentIds(find);
    const out = await blockedAgentIds(['agent_vn', 'agent_ok', 'agent_bare', 'agent_vn']);
    expect(out).toEqual(new Set(['agent_vn']));
    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith(['agent_vn', 'agent_ok', 'agent_bare']);
  });

  it('never queries for no ids', async () => {
    const find = jest.fn(async () => rows);
    const out = await createBlockedAgentIds(find)([undefined, '', null]);
    expect(out).toEqual(new Set());
    expect(find).not.toHaveBeenCalled();
  });

  it('ignores rows it did not ask about', async () => {
    const find = jest.fn(async () => rows);
    const out = await createBlockedAgentIds(find)(['agent_ok']);
    expect(out).toEqual(new Set());
  });

  it('fails closed: a failed query rejects', async () => {
    const find = jest.fn(async () => {
      throw new Error('db down');
    });
    await expect(createBlockedAgentIds(find)(['agent_vn'])).rejects.toThrow('db down');
  });
});
