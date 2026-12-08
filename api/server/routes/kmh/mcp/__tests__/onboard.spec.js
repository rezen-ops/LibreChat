jest.mock('../agents', () => {
  const actual = jest.requireActual('../agents');
  return {
    ...actual,
    listAgents: jest.fn(),
    createAgent: jest.fn(),
    updateAgent: jest.fn(),
    getAgent: jest.fn(),
  };
});
jest.mock('../files', () => ({ addAgentFile: jest.fn(), listAgentFiles: jest.fn() }));
jest.mock('../brands', () => {
  const actual = jest.requireActual('../brands');
  return { ...actual, connectBrand: jest.fn() };
});

const { listAgents, createAgent, updateAgent, getAgent } = require('../agents');
const { addAgentFile, listAgentFiles } = require('../files');
const { connectBrand } = require('../brands');
const { onboardBrand, brandEdits, PLACEHOLDER } = require('../onboard');

const TEMPLATE_INSTRUCTIONS = `# EmotiCopy\n${Object.values(PLACEHOLDER).join('\n')}\nplaybook`;
const playbookFiles = Array.from({ length: 69 }, (_, i) => ({
  file_id: `p${i}`,
  filename: `p${i}.md`,
}));
const client = {};
const deps = { brand: { b: 1 }, playbook: { p: 1 } };

const INPUT = {
  brand: 'Wipertech',
  training_text: '# Wipertech\nFounded 2009.',
  archetype: 'High AOV / Low Frequency',
  market: 'Australian English (AU and NZ stores)',
  crew: 'kaizen-crew-4',
  am: 'Claire',
  klaviyo_private_key: 'pk_live',
  stratos_brand: 'https://stratos/brands/abc',
};

/** A small in-memory Libre: state changes as the mocked tools are called. */
function world({
  exists = false,
  files = [],
  instructions = TEMPLATE_INSTRUCTIONS,
  servers = [],
} = {}) {
  const state = {
    exists,
    files: exists ? [...playbookFiles, ...files] : [],
    instructions,
    servers: [...servers],
    category: '',
    description: 'EmotiCopy',
  };
  listAgents.mockImplementation(async () =>
    state.exists ? [{ id: 'agent_w', name: 'EmotiCopy | Wipertech' }] : [],
  );
  createAgent.mockImplementation(async () => {
    state.exists = true;
    state.files = [...playbookFiles];
    return { agent: { id: 'agent_w' }, knowledge: { linked_files: 69 } };
  });
  listAgentFiles.mockImplementation(async () => ({ files: state.files }));
  addAgentFile.mockImplementation(async (_c, _ref, { filename }) => {
    state.files.push({ file_id: 'tr', filename });
    return { file_id: 'tr' };
  });
  getAgent.mockImplementation(async () => ({
    id: 'agent_w',
    name: 'EmotiCopy | Wipertech',
    instructions: state.instructions,
    category: state.category,
    description: state.description,
    files: state.files,
    mcp_servers: [...state.servers].sort(),
    shared: true,
  }));
  updateAgent.mockImplementation(async (_c, _ref, input) => {
    for (const { find, replace } of input.instructions_edits ?? []) {
      state.instructions = state.instructions.replace(find, replace);
    }
    if (input.category) state.category = input.category;
    if (input.description) state.description = input.description;
    return {};
  });
  connectBrand.mockImplementation(async (_c, input) => {
    const out = {};
    if (input.klaviyo_private_key) {
      out.klaviyo = {
        server: 'klaviyo-wipertech',
        status: state.servers.includes('klaviyo-wipertech') ? 'already_existed' : 'created',
      };
      if (!state.servers.includes('klaviyo-wipertech')) state.servers.push('klaviyo-wipertech');
    }
    if (input.stratos_brand) {
      out.stratos = {
        server: 'stratos-wipertech',
        status: state.servers.includes('stratos-wipertech') ? 'already_existed' : 'created',
      };
      if (!state.servers.includes('stratos-wipertech')) state.servers.push('stratos-wipertech');
    }
    return out;
  });
  return state;
}

beforeEach(() => jest.clearAllMocks());

describe('onboardBrand', () => {
  it('onboards a new brand in one call and reports ready', async () => {
    const state = world();
    const out = await onboardBrand(client, INPUT, deps);
    expect(createAgent).toHaveBeenCalledWith(
      client,
      { name: 'EmotiCopy | Wipertech', from_agent: 'KMH Template', category: 'kaizen-crew-4' },
      deps.playbook,
    );
    expect(addAgentFile).toHaveBeenCalledWith(client, 'EmotiCopy | Wipertech', {
      filename: 'wipertech-training.md',
      text: INPUT.training_text,
    });
    expect(state.instructions).toContain('- Brand: Wipertech');
    expect(state.instructions).toContain('- Brand docs: wipertech-training.md');
    expect(state.instructions).toContain(
      '- Archetype: High AOV / Low Frequency. Size cadence and offer logic to it.',
    );
    expect(state.instructions).toContain(
      '- Market and spelling: Australian English (AU and NZ stores)',
    );
    expect(state.description).toBe('EmotiCopy for Wipertech · kaizen-crew-4 · AM Claire');
    expect(connectBrand).toHaveBeenCalledWith(
      client,
      expect.objectContaining({
        brand: 'Wipertech',
        slug: 'wipertech',
        agent: 'EmotiCopy | Wipertech',
      }),
      deps.brand,
    );
    expect(out.ready).toBe(true);
    expect(out.file_count).toBe(70);
    expect(out.mcp_servers).toEqual(['klaviyo-wipertech', 'stratos-wipertech']);
    expect(out.steps.map((s) => s.step)).toEqual([
      'copy KMH Template',
      'add training file',
      'fill BRAND block',
      'connect Klaviyo/Stratos',
    ]);
    expect(out.next).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('pk_live');
  });

  it('is safe to run twice: the second run changes nothing and is still ready', async () => {
    world();
    await onboardBrand(client, INPUT, deps);
    jest.clearAllMocks();
    const out = await onboardBrand(client, INPUT, deps);
    expect(createAgent).not.toHaveBeenCalled();
    expect(addAgentFile).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();
    expect(out.ready).toBe(true);
    expect(out.steps[0].detail).toMatch(/already exists/);
    expect(out.steps[1].detail).toMatch(/already attached/);
    expect(out.steps[2].detail).toBe('already filled');
    expect(out.steps[3].detail).toMatch(/already_existed/);
  });

  it('finishes what a failed run left: agent and file exist, block and servers missing', async () => {
    world({ exists: true, files: [{ file_id: 'tr', filename: 'wipertech-training.md' }] });
    const out = await onboardBrand(client, INPUT, deps);
    expect(createAgent).not.toHaveBeenCalled();
    expect(addAgentFile).not.toHaveBeenCalled();
    expect(updateAgent).toHaveBeenCalledWith(
      client,
      'EmotiCopy | Wipertech',
      expect.objectContaining({
        instructions_edits: expect.arrayContaining([
          expect.objectContaining({ replace: '- Brand: Wipertech' }),
        ]),
      }),
    );
    expect(out.ready).toBe(true);
  });

  it('stops at the failing step, says what was done and that re-running continues', async () => {
    world();
    addAgentFile.mockRejectedValueOnce(
      Object.assign(new Error('Unsupported file type.'), { code: 'unsupported_type' }),
    );
    await expect(onboardBrand(client, INPUT, deps)).rejects.toMatchObject({
      code: 'unsupported_type',
      message: expect.stringMatching(
        /add training file failed: Unsupported file type\. Done before it: copy KMH Template\. .*call onboard_brand again/,
      ),
    });
    expect(connectBrand).not.toHaveBeenCalled();
  });

  it('passes a Klaviyo refusal through as the failing step', async () => {
    world();
    connectBrand.mockRejectedValueOnce(
      Object.assign(new Error('Klaviyo rejected this key.'), { code: 'key_rejected' }),
    );
    await expect(onboardBrand(client, INPUT, deps)).rejects.toMatchObject({
      code: 'key_rejected',
      message: expect.stringMatching(
        /connect Klaviyo\/Stratos failed: Klaviyo rejected this key\. Done before it: copy KMH Template, add training file, fill BRAND block/,
      ),
    });
  });

  it('refuses when the playbook was not linked to the copy', async () => {
    world();
    createAgent.mockResolvedValueOnce({ agent: { id: 'agent_w' }, knowledge_error: 'db down' });
    await expect(onboardBrand(client, INPUT, deps)).rejects.toMatchObject({
      code: 'playbook_not_linked',
    });
  });

  it('without Klaviyo/Stratos it still builds the agent and says what is left', async () => {
    world();
    const noConnections = { ...INPUT, klaviyo_private_key: undefined, stratos_brand: undefined };
    const out = await onboardBrand(client, noConnections, deps);
    expect(connectBrand).not.toHaveBeenCalled();
    expect(out.ready).toBe(true);
    expect(out.checks.klaviyo_connected).toBe('not requested');
    expect(out.next).toHaveLength(2);
  });

  it('is not ready when another brand is connected to the agent', async () => {
    world({
      exists: true,
      files: [{ file_id: 'tr', filename: 'wipertech-training.md' }],
      servers: ['stratos-arrowhead'],
    });
    const out = await onboardBrand(client, INPUT, deps);
    expect(out.ready).toBe(false);
    expect(out.checks.no_other_brand_connected).toBe(false);
  });

  it('is not ready when the playbook files are missing', async () => {
    const state = world();
    createAgent.mockImplementationOnce(async () => {
      state.exists = true;
      state.files = playbookFiles.slice(0, 10);
      return { agent: { id: 'agent_w' }, knowledge: { linked_files: 10 } };
    });
    const out = await onboardBrand(client, INPUT, deps);
    expect(out.ready).toBe(false);
    expect(out.checks.playbook_and_training_files).toBe(false);
  });

  it.each([
    [{ brand: '' }, /brand is required/],
    [{ training_text: undefined }, /training_text or training_base64/],
    [{ training_base64: 'aGk=' }, /exactly one/],
    [{ archetype: '' }, /archetype is required/],
    [{ market: ' ' }, /market is required/],
    [{ training_filename: 'notes.exe' }, /must end in/],
    [{ klaviyo_private_key: 'sk_wrong' }, /starts with pk_/],
  ])('validates %j before touching anything', async (over, message) => {
    world();
    await expect(onboardBrand(client, { ...INPUT, ...over }, deps)).rejects.toMatchObject({
      message: expect.stringMatching(message),
    });
    expect(listAgents).not.toHaveBeenCalled();
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('uses a given filename and slug', async () => {
    world();
    const out = await onboardBrand(
      client,
      { ...INPUT, training_filename: 'wt.md', slug: 'wt' },
      deps,
    );
    expect(addAgentFile.mock.calls[0][2].filename).toBe('wt.md');
    expect(connectBrand.mock.calls[0][1].slug).toBe('wt');
    expect(out.checks.training_file_attached).toBe(true);
  });
});

describe('brandEdits', () => {
  it('only edits placeholders still present', () => {
    const half = TEMPLATE_INSTRUCTIONS.replace(PLACEHOLDER.brand, '- Brand: Wipertech');
    const edits = brandEdits(half, {
      brand: 'Wipertech',
      filename: 'w.md',
      archetype: 'A.',
      market: 'M',
    });
    expect(edits.map((e) => e.find)).toEqual([
      PLACEHOLDER.docs,
      PLACEHOLDER.archetype,
      PLACEHOLDER.market,
    ]);
    expect(edits[1].replace).toBe('- Archetype: A. Size cadence and offer logic to it.');
  });
});
