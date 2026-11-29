const { LibreError } = require('./libre');

/**
 * KMH: agent lookup and catalogue for the team MCP. Read half only; the write
 * tools live in the same file. Everything goes through the loopback client, so
 * Libre's own permissions decide what the caller sees.
 */

const MCP_DELIMITER = '_mcp_';

class ToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

/** `<tool>_mcp_<server>`: the server is the tail after the last delimiter. */
function mcpServerOf(toolKey) {
  const i = toolKey.lastIndexOf(MCP_DELIMITER);
  return i === -1 ? null : toolKey.slice(i + MCP_DELIMITER.length) || null;
}

function ownerOf(agent) {
  return agent.owner_contact?.name ?? agent.author ?? 'unknown owner';
}

async function resolveAgent(client, ref) {
  const wanted = String(ref ?? '').trim();
  if (/^agent_/.test(wanted)) {
    try {
      return await client.json('GET', `/api/agents/${encodeURIComponent(wanted)}`);
    } catch (err) {
      if (err instanceof LibreError && (err.status === 404 || err.status === 403)) {
        throw new ToolError('agent_not_found', `No agent with id ${wanted} that you can access.`);
      }
      throw err;
    }
  }
  const lower = wanted.toLowerCase();
  const all = await client.listAll('/api/agents', 'data');
  const matches = all.filter((a) => typeof a.name === 'string' && a.name.toLowerCase() === lower);
  if (matches.length === 0) {
    throw new ToolError(
      'agent_not_found',
      `No agent named "${wanted}". Use list_agents to see the catalogue.`,
    );
  }
  if (matches.length > 1) {
    const lines = matches.map((a) => `- ${a.name} (id: ${a.id}, owner: ${ownerOf(a)})`);
    throw new ToolError(
      'agent_ambiguous',
      `More than one agent is named "${wanted}". Retry with one of these ids:\n${lines.join('\n')}`,
    );
  }
  return matches[0];
}

async function listAgents(client, { search, category } = {}) {
  const needle = search ? String(search).toLowerCase() : null;
  const all = await client.listAll('/api/agents', 'data');
  return all
    .filter((a) => !category || a.category === category)
    .filter(
      (a) =>
        !needle ||
        (a.name ?? '').toLowerCase().includes(needle) ||
        (a.description ?? '').toLowerCase().includes(needle),
    )
    .map((a) => ({
      id: a.id,
      name: a.name,
      description: a.description ?? '',
      category: a.category ?? '',
      canEdit: a.isEditable === true,
    }));
}

async function listSkills(client) {
  const skills = await client.listAll('/api/skills', 'skills');
  return skills.map((s) => ({ name: s.name, description: s.description ?? '' }));
}

async function listModels(client) {
  const config = await client.json('GET', '/api/config');
  return (config?.modelSpecs?.list ?? []).map((s) => ({
    name: s.name,
    label: s.label ?? s.name,
    model: s.preset?.model ?? '',
    default: s.default === true,
  }));
}

async function listMcpServers(client) {
  const res = await client.json('GET', '/api/mcp/tools');
  return Object.entries(res?.servers ?? {}).map(([key, s]) => ({
    name: s?.name ?? key,
    title: s?.title ?? s?.name ?? key,
  }));
}

/** Team sharing is a USER-role principal on the agent's ACL. */
async function isShared(client, mongoId) {
  try {
    const res = await client.json('GET', `/api/permissions/agent/${mongoId}`);
    const principals = res?.principals ?? res?.permissions ?? [];
    return principals.some((p) => p.type === 'role' && String(p.id ?? p.principalId) === 'USER');
  } catch (err) {
    if (err instanceof LibreError && (err.status === 403 || err.status === 404)) {
      return false;
    }
    throw err;
  }
}

async function getAgent(client, ref) {
  const found = await resolveAgent(client, ref);
  const path = `/api/agents/${encodeURIComponent(found.id)}`;
  let agent;
  try {
    agent = await client.json('GET', `${path}/expanded`);
  } catch (err) {
    if (err instanceof LibreError && err.status === 403) {
      const summary = await client.json('GET', `${path}/capabilities`);
      return { ...summary, limited: true };
    }
    throw err;
  }

  const tools = Array.isArray(agent.tools) ? agent.tools : [];
  const mcpServers = [...new Set(tools.map(mcpServerOf).filter(Boolean))];

  const skillIds = Array.isArray(agent.skills) ? agent.skills : [];
  let skills = [];
  if (skillIds.length > 0) {
    const catalogue = await client.listAll('/api/skills', 'skills');
    const names = new Map(catalogue.map((s) => [String(s._id), s.name]));
    skills = skillIds.map((id) => names.get(String(id))).filter(Boolean);
  }

  const fileIds = agent.tool_resources?.file_search?.file_ids ?? [];
  let files = [];
  if (fileIds.length > 0) {
    const rows = await client.json('GET', `/api/files/agent/${encodeURIComponent(agent.id)}`);
    const names = new Map((Array.isArray(rows) ? rows : []).map((f) => [f.file_id, f.filename]));
    files = fileIds.map((file_id) => ({ file_id, filename: names.get(file_id) ?? file_id }));
  }

  return {
    id: agent.id,
    name: agent.name,
    description: agent.description ?? '',
    category: agent.category ?? '',
    instructions: agent.instructions ?? '',
    model: agent.model,
    provider: agent.provider,
    model_parameters: agent.model_parameters ?? {},
    skills,
    mcp_servers: mcpServers,
    files,
    shared: await isShared(client, agent._id),
  };
}

module.exports = {
  ToolError,
  resolveAgent,
  listAgents,
  getAgent,
  listSkills,
  listModels,
  listMcpServers,
};
