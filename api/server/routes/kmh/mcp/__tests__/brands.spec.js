jest.mock('../agents', () => {
  const actual = jest.requireActual('../agents');
  return { ...actual, listMcpServers: jest.fn(), updateAgent: jest.fn() };
});

const { listMcpServers, updateAgent, ToolError } = require('../agents');
const { connectBrand, slugify } = require('../brands');

const ENV = {
  KMH_KLAVIYO_ADMIN_KEY: 'k'.repeat(40),
  KMH_STRATOS_ADMIN_KEY: 's'.repeat(40),
};
const UUID = '0b7c2f0e-1111-4222-8333-944455556666';
const KLAVIYO = 'https://kmh-klaviyo-mcp-production.up.railway.app';
const STRATOS = 'https://kmh-stratos-mcp-production.up.railway.app';

const reply = (status, data) => ({ status, json: async () => data });

/** A fetch that plays both admin APIs; `routes` overrides per "METHOD url". */
function fakeFetch(routes = {}) {
  const calls = [];
  const fn = jest.fn(async (url, init = {}) => {
    const key = `${init.method} ${url}`;
    calls.push({ key, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers });
    if (routes[key]) {
      return routes[key];
    }
    if (key === `POST ${KLAVIYO}/admin/api/clients`) {
      return reply(201, {
        id: 'kc1',
        name: 'Wipertech',
        token: 'tok_k',
        klaviyo_account: 'Wipertech Inc',
      });
    }
    if (key === `POST ${STRATOS}/admin/api/brands`) {
      return reply(200, {
        created: 1,
        results: [{ input: UUID, id: UUID, name: 'Wipertech', status: 'created' }],
      });
    }
    if (key === `GET ${STRATOS}/admin/api/brands`) {
      return reply(200, { brands: [{ id: UUID, name: 'Wipertech', token: 'tok_s' }] });
    }
    throw new Error(`unexpected ${key}`);
  });
  fn.calls = calls;
  return fn;
}

function deps(over = {}) {
  return {
    fetch: fakeFetch(),
    env: ENV,
    addServer: jest.fn(async (config) => ({
      serverName: config.title,
      config: { ...config, dbId: `db-${config.title}` },
    })),
    shareWithTeam: jest.fn(async () => {}),
    ...over,
  };
}

const client = {};

beforeEach(() => {
  jest.clearAllMocks();
  listMcpServers.mockResolvedValue([{ name: 'klaviyo-arrowhead', title: 'Arrowhead' }]);
  updateAgent.mockResolvedValue({
    agent: { id: 'agent_w', name: 'EmotiCopy | Wipertech' },
    changed: ['mcp_servers'],
  });
});

describe('connectBrand', () => {
  it('creates and shares klaviyo-<brand> and stratos-<brand>, with the fleet instructions', async () => {
    const d = deps();
    const out = await connectBrand(
      client,
      {
        brand: 'Wipertech',
        klaviyo_private_key: 'pk_live',
        stratos_brand: `https://stratos/brands/${UUID}/planning`,
      },
      d,
    );
    expect(out).toMatchObject({
      brand: 'Wipertech',
      slug: 'wipertech',
      klaviyo: { server: 'klaviyo-wipertech', status: 'created', klaviyo_account: 'Wipertech Inc' },
      stratos: { server: 'stratos-wipertech', status: 'created', stratos_brand: 'Wipertech' },
    });
    const [k, s] = d.addServer.mock.calls.map((c) => c[0]);
    expect(k).toMatchObject({
      title: 'klaviyo-wipertech',
      url: `${KLAVIYO}/mcp`,
      headers: { Authorization: 'Bearer tok_k' },
      timeout: 60000,
      startup: false,
      chatMenu: false,
    });
    expect(k.serverInstructions).toMatch(/locked to Wipertech[\s\S]*Read-only/);
    expect(s).toMatchObject({
      title: 'stratos-wipertech',
      url: `${STRATOS}/mcp`,
      headers: { Authorization: 'Bearer tok_s' },
    });
    expect(s.serverInstructions).toMatch(/NEVER call stratos_create_campaigns/);
    expect(d.shareWithTeam.mock.calls).toEqual([
      ['db-klaviyo-wipertech'],
      ['db-stratos-wipertech'],
    ]);
    const kc = d.fetch.calls.find((c) => c.key === `POST ${KLAVIYO}/admin/api/clients`);
    expect(kc.body).toEqual({ name: 'Wipertech', api_key: 'pk_live' });
    expect(kc.headers['X-Admin-Key']).toBe(ENV.KMH_KLAVIYO_ADMIN_KEY);
    expect(JSON.stringify(out)).not.toMatch(/pk_live|tok_/);
  });

  it('attaches the servers to the agent when asked', async () => {
    const out = await connectBrand(
      client,
      { brand: 'Wipertech', klaviyo_private_key: 'pk_live', agent: 'EmotiCopy | Wipertech' },
      deps(),
    );
    expect(updateAgent).toHaveBeenCalledWith(client, 'EmotiCopy | Wipertech', {
      add_mcp_servers: ['klaviyo-wipertech'],
    });
    expect(out.agent).toMatchObject({ agent: { id: 'agent_w' } });
  });

  it('leaves a server that already exists, without calling the service', async () => {
    listMcpServers.mockResolvedValue([{ name: 'klaviyo-wipertech' }]);
    const d = deps();
    const out = await connectBrand(
      client,
      { brand: 'Wipertech', klaviyo_private_key: 'pk_live' },
      d,
    );
    expect(out.klaviyo).toEqual({ server: 'klaviyo-wipertech', status: 'already_existed' });
    expect(d.fetch).not.toHaveBeenCalled();
    expect(d.addServer).not.toHaveBeenCalled();
  });

  it('reuses a Klaviyo client registered earlier under the same name', async () => {
    const d = deps({
      fetch: fakeFetch({
        [`POST ${KLAVIYO}/admin/api/clients`]: reply(409, { error: 'exists', id: 'kc0' }),
        [`GET ${KLAVIYO}/admin/api/clients`]: reply(200, {
          clients: [{ id: 'kc0', token: 'tok_old' }],
        }),
      }),
    });
    const out = await connectBrand(
      client,
      { brand: 'Wipertech', klaviyo_private_key: 'pk_live' },
      d,
    );
    expect(d.addServer.mock.calls[0][0].headers.Authorization).toBe('Bearer tok_old');
    expect(out.klaviyo.note).toMatch(/already had this brand/);
  });

  it("passes Klaviyo's refusal through and creates nothing", async () => {
    const d = deps({
      fetch: fakeFetch({
        [`POST ${KLAVIYO}/admin/api/clients`]: reply(400, {
          error: 'key_rejected',
          message: 'Klaviyo rejected this key.',
        }),
      }),
    });
    await expect(
      connectBrand(client, { brand: 'Wipertech', klaviyo_private_key: 'pk_bad' }, d),
    ).rejects.toMatchObject({
      code: 'key_rejected',
      message: 'Klaviyo rejected this key.',
    });
    expect(d.addServer).not.toHaveBeenCalled();
  });

  it('refuses a key that is not a private key, before calling anything', async () => {
    const d = deps();
    await expect(
      connectBrand(client, { brand: 'Wipertech', klaviyo_private_key: 'sk_x' }, d),
    ).rejects.toMatchObject({
      code: 'bad_klaviyo_key',
    });
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it("passes a Stratos brand that doesn't exist back as an error", async () => {
    const d = deps({
      fetch: fakeFetch({
        [`POST ${STRATOS}/admin/api/brands`]: reply(200, {
          results: [
            {
              input: 'nope',
              status: 'failed',
              code: 'not_found',
              error: 'No Stratos brand with that id.',
            },
          ],
        }),
      }),
    });
    await expect(
      connectBrand(client, { brand: 'Wipertech', stratos_brand: 'nope' }, d),
    ).rejects.toMatchObject({
      code: 'not_found',
      message: 'No Stratos brand with that id.',
    });
  });

  it('says so when the admin key is not configured', async () => {
    await expect(
      connectBrand(client, { brand: 'Wipertech', stratos_brand: UUID }, deps({ env: {} })),
    ).rejects.toMatchObject({ code: 'not_configured' });
  });

  it('refuses when Libre would have to rename the server', async () => {
    const d = deps({
      addServer: jest.fn(async () => ({
        serverName: 'klaviyo-wipertech-2',
        config: { dbId: 'x' },
      })),
    });
    await expect(
      connectBrand(client, { brand: 'Wipertech', klaviyo_private_key: 'pk_live' }, d),
    ).rejects.toMatchObject({
      code: 'name_taken',
    });
    expect(d.shareWithTeam).not.toHaveBeenCalled();
  });

  it('needs at least one of the two, and never Commslayer', async () => {
    await expect(connectBrand(client, { brand: 'Wipertech' }, deps())).rejects.toBeInstanceOf(
      ToolError,
    );
    await expect(
      connectBrand(client, { brand: 'Commslayer', klaviyo_private_key: 'pk_x' }, deps()),
    ).rejects.toMatchObject({ code: 'not_allowed' });
  });

  it('slugs like the YAML fleet', () => {
    expect(slugify('8Sheep')).toBe('8sheep');
    expect(slugify('Billion Dollar Beauty')).toBe('billion-dollar-beauty');
    expect(slugify('Collars & Co.')).toBe('collars-co');
  });
});

describe('disconnectBrand', () => {
  const { disconnectBrand } = require('../brands');
  const ddeps = (servers) => ({
    findServer: jest.fn(async (name) => servers[name] ?? null),
    detachFromAgents: jest.fn(async (name) =>
      name.startsWith('klaviyo') ? ['EmotiCopy | Wipertech'] : ['EmotiCopy | Wipertech', 'Other'],
    ),
    removeServer: jest.fn(async () => {}),
  });

  it('detaches and removes both servers once confirmed', async () => {
    const d = ddeps({ 'klaviyo-wipertech': { dbId: 'a' }, 'stratos-wipertech': { dbId: 'b' } });
    const out = await disconnectBrand({ brand: 'Wipertech', confirm: 'wipertech' }, d);
    expect(out).toEqual({
      slug: 'wipertech',
      removed: ['klaviyo-wipertech', 'stratos-wipertech'],
      detached_from: ['EmotiCopy | Wipertech', 'Other'],
      not_found: [],
    });
    expect(d.detachFromAgents.mock.invocationCallOrder[0]).toBeLessThan(
      d.removeServer.mock.invocationCallOrder[0],
    );
  });

  it('needs the exact confirm and changes nothing without it', async () => {
    const d = ddeps({ 'klaviyo-wipertech': { dbId: 'a' } });
    await expect(
      disconnectBrand({ brand: 'Wipertech', confirm: 'Wipertech' }, d),
    ).rejects.toMatchObject({ code: 'confirm_mismatch' });
    expect(d.removeServer).not.toHaveBeenCalled();
  });

  it('refuses a server from the original configuration', async () => {
    const d = ddeps({ 'klaviyo-arrowhead': { dbId: null } });
    await expect(
      disconnectBrand({ brand: 'Arrowhead', confirm: 'arrowhead' }, d),
    ).rejects.toMatchObject({ code: 'not_removable' });
    expect(d.removeServer).not.toHaveBeenCalled();
    expect(d.detachFromAgents).not.toHaveBeenCalled();
  });

  it('removes the half that exists and reports the other', async () => {
    const out = await disconnectBrand(
      { brand: 'Wipertech', confirm: 'wipertech' },
      ddeps({ 'stratos-wipertech': { dbId: 'b' } }),
    );
    expect(out.removed).toEqual(['stratos-wipertech']);
    expect(out.not_found).toEqual(['klaviyo-wipertech']);
  });

  it('says so when there is nothing to remove', async () => {
    await expect(
      disconnectBrand({ brand: 'Nope', confirm: 'nope' }, ddeps({})),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});
