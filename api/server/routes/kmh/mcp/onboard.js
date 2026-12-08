const { ToolError, createAgent, updateAgent, getAgent, listAgents } = require('./agents');
const { addAgentFile, listAgentFiles } = require('./files');
const { connectBrand, slugify } = require('./brands');

/**
 * KMH: onboard_brand — a new brand's EmotiCopy agent in ONE call.
 *
 *   1. copy KMH Template as "EmotiCopy | <brand>" (instructions + the 69
 *      shared playbook files, linked; no Klaviyo/Stratos)
 *   2. add the brand's training file
 *   3. fill the BRAND block (brand, brand docs, archetype, market) and set the
 *      crew (category) and AM (description)
 *   4. connect_brand: klaviyo-<slug> + stratos-<slug>, attached
 *   5. read the agent back and check every part
 *
 * Re-running with the same inputs is safe and finishes what is missing: an
 * existing agent is reused, a training file already there is not added
 * twice, a filled BRAND line is left alone, an existing server is kept. So a
 * failure part-way is fixed by calling it again.
 */

const TEMPLATE = 'KMH Template';
const PLAYBOOK_FILES = 69;
const PLACEHOLDER = {
  brand: '- Brand: <BRAND NAME>',
  docs: '- Brand docs: <brand>-training.md',
  archetype:
    '- Archetype: <archetype from Stratos, e.g. High AOV / Low Frequency>. Size cadence and offer logic to it.',
  market: '- Market and spelling: <market and English variant, e.g. US English (US store)>',
};

function validate(input) {
  const brand = String(input.brand ?? '').trim();
  if (!brand) {
    throw new ToolError('bad_input', 'brand is required.');
  }
  const slug = slugify(input.slug || brand);
  if (!slug) {
    throw new ToolError('bad_input', 'brand needs at least one letter or digit.');
  }
  if ((input.training_text === undefined) === (input.training_base64 === undefined)) {
    throw new ToolError(
      'bad_input',
      "Give the brand's training file as exactly one of training_text or training_base64.",
    );
  }
  for (const f of ['archetype', 'market']) {
    if (typeof input[f] !== 'string' || !input[f].trim()) {
      throw new ToolError('bad_input', `${f} is required (it fills the agent's BRAND block).`);
    }
  }
  if (
    input.klaviyo_private_key !== undefined &&
    !String(input.klaviyo_private_key).trim().startsWith('pk_')
  ) {
    throw new ToolError(
      'bad_klaviyo_key',
      "klaviyo_private_key must be the brand's Klaviyo private API key (starts with pk_).",
    );
  }
  const filename = (input.training_filename || `${slug}-training.md`).trim();
  if (!/\.(md|txt|pdf|docx)$/i.test(filename)) {
    throw new ToolError('bad_input', 'training_filename must end in .md, .txt, .pdf or .docx.');
  }
  return { brand, slug, filename, name: `EmotiCopy | ${brand}` };
}

/** The agent's BRAND-block edits still to make (placeholders that are still there). */
function brandEdits(instructions, { brand, filename, archetype, market }) {
  const wanted = [
    [PLACEHOLDER.brand, `- Brand: ${brand}`],
    [PLACEHOLDER.docs, `- Brand docs: ${filename}`],
    [
      PLACEHOLDER.archetype,
      `- Archetype: ${archetype.trim().replace(/\.$/, '')}. Size cadence and offer logic to it.`,
    ],
    [PLACEHOLDER.market, `- Market and spelling: ${market.trim()}`],
  ];
  return wanted
    .filter(([find]) => instructions.includes(find))
    .map(([find, replace]) => ({ find, replace }));
}

async function step(steps, label, fn) {
  try {
    const detail = await fn();
    steps.push({ step: label, ok: true, ...(detail ? { detail } : {}) });
    return detail;
  } catch (err) {
    const done = steps.map((s) => s.step).join(', ') || 'nothing yet';
    const e = new ToolError(
      err.code ?? 'step_failed',
      `${label} failed: ${err.message} Done before it: ${done}. Fix the cause and call onboard_brand again with the same inputs; it continues from where it stopped.`,
    );
    e.agent = err.agent;
    throw e;
  }
}

/**
 * @param {object} client loopback client
 * @param {object} input tool arguments
 * @param {{ brand: object, playbook: object }} deps connect_brand and copy dependencies
 */
async function onboardBrand(client, input, deps) {
  const { brand, slug, filename, name } = validate(input);
  const steps = [];

  const existing = (await listAgents(client, { search: brand })).find((a) => a.name === name);
  await step(steps, 'copy KMH Template', async () => {
    if (existing) {
      return `"${name}" already exists; reusing it`;
    }
    const made = await createAgent(
      client,
      { name, from_agent: TEMPLATE, ...(input.crew ? { category: input.crew } : {}) },
      deps.playbook,
    );
    if (made.knowledge_error) {
      throw new ToolError(
        'playbook_not_linked',
        `the playbook files were not linked (${made.knowledge_error}).`,
      );
    }
    return `created ${made.agent.id}, ${made.knowledge?.linked_files ?? 0} playbook files linked`;
  });

  await step(steps, 'add training file', async () => {
    const have = await listAgentFiles(client, name);
    if ((have.files ?? []).some((f) => f.filename === filename)) {
      return `${filename} already attached`;
    }
    await addAgentFile(client, name, {
      filename,
      ...(input.training_text !== undefined
        ? { text: input.training_text }
        : { base64: input.training_base64 }),
    });
    return `${filename} added`;
  });

  await step(steps, 'fill BRAND block', async () => {
    const current = await getAgent(client, name);
    const edits = brandEdits(current.instructions ?? '', {
      brand,
      filename,
      archetype: input.archetype,
      market: input.market,
    });
    const fields = {};
    if (input.crew && current.category !== input.crew) {
      fields.category = input.crew;
    }
    if (input.am) {
      const description = `EmotiCopy for ${brand}${input.crew ? ` · ${input.crew}` : ''} · AM ${input.am.trim()}`;
      if (current.description !== description) {
        fields.description = description;
      }
    }
    if (edits.length === 0 && Object.keys(fields).length === 0) {
      return 'already filled';
    }
    await updateAgent(client, name, {
      ...fields,
      ...(edits.length ? { instructions_edits: edits } : {}),
    });
    return `${edits.length} BRAND line(s)${Object.keys(fields).length ? ` + ${Object.keys(fields).join(', ')}` : ''}`;
  });

  const wantKlaviyo = Boolean(input.klaviyo_private_key);
  const wantStratos = Boolean(input.stratos_brand);
  if (wantKlaviyo || wantStratos) {
    await step(steps, 'connect Klaviyo/Stratos', async () => {
      const out = await connectBrand(
        client,
        {
          brand,
          slug,
          ...(wantKlaviyo ? { klaviyo_private_key: input.klaviyo_private_key } : {}),
          ...(wantStratos ? { stratos_brand: input.stratos_brand } : {}),
          agent: name,
        },
        deps.brand,
      );
      return [out.klaviyo, out.stratos]
        .filter(Boolean)
        .map((s) => `${s.server} ${s.status}`)
        .join(', ');
    });
  }

  const after = await getAgent(client, name);
  const files = after.files ?? [];
  const servers = after.mcp_servers ?? [];
  const brandServers = servers.filter((s) => /^(klaviyo|stratos)-/.test(s));
  const checks = {
    playbook_and_training_files: files.length >= PLAYBOOK_FILES + 1,
    training_file_attached: files.some((f) => f.filename === filename),
    brand_block_filled: !Object.values(PLACEHOLDER).some((p) =>
      (after.instructions ?? '').includes(p),
    ),
    klaviyo_connected: wantKlaviyo ? servers.includes(`klaviyo-${slug}`) : 'not requested',
    stratos_connected: wantStratos ? servers.includes(`stratos-${slug}`) : 'not requested',
    no_other_brand_connected: brandServers.every((s) => s.endsWith(`-${slug}`)),
    shared_with_team: after.shared === true,
  };
  const ready = Object.values(checks).every((v) => v === true || v === 'not requested');
  const next = [];
  if (!wantKlaviyo) {
    next.push("Klaviyo isn't connected: run onboard_brand again with klaviyo_private_key.");
  }
  if (!wantStratos) {
    next.push(
      "Stratos isn't connected: create the brand in Stratos, then run onboard_brand again with stratos_brand.",
    );
  }
  return {
    agent: { id: after.id, name: after.name },
    ready,
    file_count: files.length,
    mcp_servers: servers,
    checks,
    steps,
    ...(next.length ? { next } : {}),
  };
}

module.exports = { onboardBrand, brandEdits, PLACEHOLDER };
