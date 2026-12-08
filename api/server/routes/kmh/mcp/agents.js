const { LibreError } = require('./libre');
const { isBlockedServer, usesBlockedServer } = require('./policy');

/**
 * KMH: agent lookup, catalogue and writes for the team MCP. Everything goes
 * through the loopback client, so Libre's own permissions decide what the
 * caller sees.
 */

const MCP_DELIMITER = '_mcp_';
const MCP_ALL = 'sys__all__sys';
const TEAM_ROLE = 'USER';
const ADMIN_ROLE = 'ADMIN';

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

/** The target agent as tool results (and so the audit) name it. */
function agentRef(agent, name = agent.name) {
  return { id: agent.id, name: name ?? null };
}

/**
 * Runs `fn` for an agent already resolved: an error it throws carries that
 * agent (unless it names one already), so the audit row keeps it.
 */
async function forAgent(agent, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Error && !err.agent) {
      err.agent = agentRef(agent);
    }
    throw err;
  }
}

const SERVER_NOT_ALLOWED =
  "Commslayer belongs to the E-commerce department and can't be used through the team MCP.";

/** Marks a refusal the block caused, so the audit row can say so (no text). */
function blockedError(err) {
  err.blocked = true;
  return err;
}

const serverNotAllowed = () =>
  blockedError(new ToolError('server_not_allowed', SERVER_NOT_ALLOWED));

/**
 * The ids among `agents` that use a blocked MCP server (see policy.js): the
 * client's DB-backed lookup (a viewer's agent read carries no tools), plus
 * any agent whose tools, when shown, name one. No lookup means fail closed.
 * @param {{ blockedAgentIds?: (ids: string[]) => Promise<Set<string>> }} client
 * @param {Array<{ id?: string, tools?: string[] }>} agents
 */
async function blockedAmong(client, agents) {
  if (typeof client?.blockedAgentIds !== 'function') {
    throw new Error('KMH MCP: the client has no blocked-agent lookup; refusing to continue.');
  }
  const ids = agents.map((a) => a?.id).filter((id) => typeof id === 'string' && id);
  const blocked = new Set(ids.length > 0 ? await client.blockedAgentIds(ids) : []);
  for (const a of agents) {
    if (a?.id && usesBlockedServer(a.tools)) {
      blocked.add(a.id);
    }
  }
  return blocked;
}

/** True when the agent with this id uses (or reaches) a blocked MCP server. */
async function isAgentBlocked(client, id) {
  return (await blockedAmong(client, [{ id }])).has(id);
}

/** True when any of these agent ids is blocked. */
async function anyAgentBlocked(client, ids) {
  return (
    (
      await blockedAmong(
        client,
        ids.map((id) => ({ id })),
      )
    ).size > 0
  );
}

/**
 * The skill ids among `ids` whose allowed tools touch a blocked server (the
 * client's DB-backed lookup). No lookup means fail closed.
 */
async function blockedSkillsAmong(client, ids) {
  if (typeof client?.blockedSkillIds !== 'function') {
    throw new Error('KMH MCP: the client has no blocked-skill lookup; refusing to continue.');
  }
  const wanted = ids.map(String).filter(Boolean);
  return new Set(wanted.length > 0 ? await client.blockedSkillIds(wanted) : []);
}

/** Every agent's not-found answer; a blocked agent gets exactly the same one. */
const notFoundById = (id) =>
  new ToolError('agent_not_found', `No agent with id ${id} that you can access.`);

/** create/update may never add a blocked server: refuse the whole call before any write. */
function refuseBlockedServers(...lists) {
  if (lists.some((list) => (list ?? []).some(isBlockedServer))) {
    throw serverNotAllowed();
  }
}

/** create/update may never add a skill whose allowed tools reach a blocked server. */
async function refuseBlockedSkills(client, catalogue, ...lists) {
  const ids = lists.flatMap((list) => (list ?? []).map((n) => catalogue.byName.get(n)));
  if ((await blockedSkillsAmong(client, ids.filter(Boolean))).size > 0) {
    throw serverNotAllowed();
  }
}

/**
 * A full agent read made after the lookup: if its tools show a blocked
 * server after all (the lookup missed it), it is not found.
 */
function assertToolsAllowed(read, found) {
  if (usesBlockedServer(read?.tools)) {
    throw blockedError(notFoundById(found.id));
  }
}

function ownerOf(agent) {
  return agent.owner_contact?.name ?? agent.author ?? 'unknown owner';
}

/**
 * The agent a ref names, by id or exact name. Every tool that takes an agent
 * comes through here: an agent using a blocked MCP server (policy.js) answers
 * exactly like a nonexistent one, and is left out of name matching.
 */
async function resolveAgent(client, ref) {
  const wanted = String(ref ?? '').trim();
  if (/^agent_/.test(wanted)) {
    if (await isAgentBlocked(client, wanted)) {
      throw blockedError(notFoundById(wanted));
    }
    let agent;
    try {
      agent = await client.json('GET', `/api/agents/${encodeURIComponent(wanted)}`);
    } catch (err) {
      if (err instanceof LibreError && (err.status === 404 || err.status === 403)) {
        throw notFoundById(wanted);
      }
      throw err;
    }
    if (usesBlockedServer(agent?.tools)) {
      throw blockedError(notFoundById(wanted));
    }
    return agent;
  }
  const lower = wanted.toLowerCase();
  const all = await client.listAll('/api/agents', 'data');
  const named = all.filter((a) => typeof a.name === 'string' && a.name.toLowerCase() === lower);
  const blocked = await blockedAmong(client, named);
  const matches = named.filter((a) => !blocked.has(a.id));
  if (matches.length === 0) {
    const err = new ToolError(
      'agent_not_found',
      `No agent named "${wanted}". Use list_agents to see the catalogue.`,
    );
    throw blocked.size > 0 ? blockedError(err) : err;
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

/** The catalogue, without agents that use a blocked MCP server (policy.js). */
async function listAgents(client, { search, category } = {}) {
  const needle = search ? String(search).toLowerCase() : null;
  const all = await client.listAll('/api/agents', 'data');
  const blocked = await blockedAmong(client, all);
  return all
    .filter((a) => !blocked.has(a.id))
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

/** The skill catalogue, without skills whose allowed tools reach a blocked server. */
async function listSkills(client) {
  const skills = await client.listAll('/api/skills', 'skills');
  const blocked = await blockedSkillsAmong(
    client,
    skills.map((s) => s._id).filter((id) => id != null),
  );
  return skills
    .filter((s) => !blocked.has(String(s._id)))
    .map((s) => ({ name: s.name, description: s.description ?? '' }));
}

async function modelSpecs(client) {
  const config = await client.json('GET', '/api/config');
  return config?.modelSpecs?.list ?? [];
}

async function listModels(client) {
  return (await modelSpecs(client)).map((s) => ({
    name: s.name,
    label: s.label ?? s.name,
    model: s.preset?.model ?? '',
    default: s.default === true,
  }));
}

/**
 * Libre connects to every configured MCP server on a user's first catalogue
 * read after a restart (~30 s for 124 servers), so this one call gets longer
 * than the client's default deadline.
 */
const MCP_CATALOGUE_TIMEOUT_MS = 120_000;

/** The servers an agent can get, without blocked ones (policy.js). */
async function listMcpServers(client) {
  const res = await client.json('GET', '/api/mcp/tools', { timeoutMs: MCP_CATALOGUE_TIMEOUT_MS });
  return Object.entries(res?.servers ?? {})
    .filter(([key, s]) => ![key, s?.name, s?.title].some(isBlockedServer))
    .map(([key, s]) => ({
      name: s?.name ?? key,
      title: s?.title ?? s?.name ?? key,
    }));
}

/**
 * Role name -> access role held on the agent's ACL, or null when the caller
 * can't read it (that needs SHARE, which a non-owner editor may lack).
 */
async function roleGrants(client, mongoId) {
  try {
    const res = await client.json('GET', `/api/permissions/agent/${mongoId}`);
    const principals = res?.principals ?? res?.permissions ?? [];
    return new Map(
      principals
        .filter((p) => p.type === 'role')
        .map((p) => [String(p.id ?? p.principalId), p.accessRoleId]),
    );
  } catch (err) {
    if (err instanceof LibreError && (err.status === 403 || err.status === 404)) {
      return null;
    }
    throw err;
  }
}

/** Team sharing is a USER-role principal on the agent's ACL; null means unknown. */
async function isShared(client, mongoId) {
  const grants = await roleGrants(client, mongoId);
  return grants ? grants.has(TEAM_ROLE) : null;
}

async function getAgent(client, ref) {
  const found = await resolveAgent(client, ref);
  return forAgent(found, () => readAgent(client, found));
}

async function readAgent(client, found) {
  const path = `/api/agents/${encodeURIComponent(found.id)}`;
  let agent;
  try {
    agent = await client.json('GET', `${path}/expanded`);
  } catch (err) {
    if (err instanceof LibreError && err.status === 403) {
      // The capabilities summary has no name: keep the one the lookup found.
      const summary = await client.json('GET', `${path}/capabilities`);
      assertToolsAllowed(summary, found);
      return { ...summary, ...agentRef(found), limited: true };
    }
    throw err;
  }
  assertToolsAllowed(agent, found);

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

/* ── write half ──────────────────────────────────────────────────────────── */

const agentPath = (id) => `/api/agents/${encodeURIComponent(id)}`;
const uniq = (list) => [...new Set(list)];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function skillCatalogue(client) {
  const rows = await client.listAll('/api/skills', 'skills');
  return {
    byName: new Map(rows.map((s) => [s.name, String(s._id)])),
    byId: new Map(rows.map((s) => [String(s._id), s.name])),
  };
}

async function knownServers(client) {
  return new Set((await listMcpServers(client)).map((s) => s.name));
}

/** The agent as the tools present it: names, not ids and tool keys. */
function view(raw, byId) {
  const tools = Array.isArray(raw.tools) ? raw.tools : [];
  return {
    name: raw.name,
    description: raw.description ?? '',
    instructions: raw.instructions ?? '',
    category: raw.category ?? '',
    model: raw.model,
    skills: (raw.skills ?? []).map((id) => byId.get(String(id)) ?? String(id)),
    mcp_servers: uniq(tools.map(mcpServerOf).filter(Boolean)),
  };
}

/**
 * Tools after applying a server change. A removed server drops every tool
 * ending `_mcp_<server>`; an added one gets the whole-server entry.
 */
function applyServers(tools, add, remove) {
  const kept = tools.filter((t) => !remove.some((s) => t.endsWith(`${MCP_DELIMITER}${s}`)));
  return uniq([...kept, ...add.map((s) => `${MCP_ALL}${MCP_DELIMITER}${s}`)]);
}

/** Resolve requested names to ids, sorting out the ones that do not exist. */
function resolveSkills(names, catalogue, dropped) {
  const ids = [];
  for (const name of names ?? []) {
    const id = catalogue.byName.get(name);
    if (id) {
      ids.push(id);
    } else {
      dropped.push(`skill:${name}`);
    }
  }
  return ids;
}

function resolveServers(names, known, dropped) {
  return (names ?? []).filter((name) => {
    if (known.has(name)) {
      return true;
    }
    dropped.push(`mcp_server:${name}`);
    return false;
  });
}

/** Provider comes from the model spec; no model means the default spec. */
async function resolveModel(client, wanted) {
  const specs = await modelSpecs(client);
  const spec = wanted
    ? specs.find((s) => s.name === wanted || s.preset?.model === wanted)
    : specs.find((s) => s.default === true);
  if (!spec?.preset?.model || !spec.preset.endpoint) {
    const options = specs.map((s) => s.name).join(', ');
    throw new ToolError(
      'unknown_model',
      wanted
        ? `No model "${wanted}". Use list_models; options: ${options}.`
        : 'No default model is configured. Pass a model; use list_models.',
    );
  }
  return { model: spec.preset.model, provider: spec.preset.endpoint };
}

/** Anything asked for that the stored agent does not have was silently rejected. */
function missing({ skillIds, tools, after, byId }) {
  const gotTools = after.tools ?? [];
  const gotSkills = (after.skills ?? []).map(String);
  return [
    ...skillIds.filter((id) => !gotSkills.includes(id)).map((id) => `skill:${byId.get(id) ?? id}`),
    ...tools
      .filter((t) => t.startsWith(`${MCP_ALL}${MCP_DELIMITER}`) && !gotTools.includes(t))
      .map((t) => `mcp_server:${mcpServerOf(t)}`),
  ];
}

async function expanded(client, id) {
  return client.json('GET', `${agentPath(id)}/expanded`);
}

async function mongoIdOf(client, agent) {
  const id = agent._id ?? (await client.json('GET', agentPath(agent.id)))._id;
  if (!id) {
    throw new ToolError('share_unavailable', `Could not find the Mongo id of ${agent.id}.`);
  }
  return id;
}

/**
 * Grant viewer only to roles that hold nothing on the agent yet, so an
 * existing editor grant is never downgraded. Unreadable grants: send it all.
 */
async function shareAgent(client, ref, shared) {
  const agent = typeof ref === 'object' ? ref : await resolveAgent(client, ref);
  return forAgent(agent, () => setShared(client, agent, shared));
}

async function setShared(client, agent, shared) {
  const mongoId = await mongoIdOf(client, agent);
  const held = await roleGrants(client, mongoId);
  const needsGrant = (role) => !held?.has(role);
  const grantTo = (shared ? [TEAM_ROLE, ADMIN_ROLE] : [ADMIN_ROLE]).filter(needsGrant);
  const revoke = !shared && (held === null || held.has(TEAM_ROLE));
  if (grantTo.length > 0 || revoke) {
    const roles = await client.json('GET', '/api/permissions/agent/roles');
    const list = Array.isArray(roles) ? roles : (roles?.roles ?? roles?.data ?? []);
    const viewer = list.find((r) => String(r.accessRoleId ?? r.id ?? '').endsWith('viewer'));
    if (!viewer) {
      throw new ToolError('share_unavailable', 'Libre has no viewer access role for agents.');
    }
    const accessRoleId = viewer.accessRoleId ?? viewer.id;
    const body = {
      updated: grantTo.map((id) => ({ type: 'role', id, accessRoleId })),
      removed: revoke ? [{ type: 'role', id: TEAM_ROLE }] : [],
    };
    await client.json('PUT', `/api/permissions/agent/${mongoId}`, { body });
  }
  return { agent: agentRef(agent), shared };
}

const COPIED_FIELDS = [
  'instructions',
  'provider',
  'model',
  'model_parameters',
  'skills',
  'skills_enabled',
  'skills_scope',
  'tools',
  'category',
  'conversation_starters',
];

/**
 * The fields to copy from `from_agent`. `/expanded` needs EDIT; a caller who
 * can only view the agent gets what the plain read already shows them, and
 * that has to be enough for a real copy.
 */
async function copySource(client, ref) {
  const found = await resolveAgent(client, ref);
  const { id } = found;
  let from;
  try {
    from = await expanded(client, id);
  } catch (err) {
    if (!(err instanceof LibreError && err.status === 403)) {
      throw err;
    }
    from = await client.json('GET', agentPath(id));
    if (!from?.instructions || !from.model || !from.provider) {
      throw new ToolError(
        'from_agent_not_editable',
        'You need edit access to copy this agent; ask its owner or an admin.',
      );
    }
  }
  assertToolsAllowed(from, found);
  const base = {};
  for (const f of COPIED_FIELDS) {
    if (from[f] !== undefined && from[f] !== null) {
      base[f] = from[f];
    }
  }
  /**
   * A copy must never inherit the source brand's Klaviyo or Stratos: a new
   * brand's agent filing drafts into another brand's Stratos planner is the
   * mistake this prevents. They are left out and reported.
   */
  const droppedConnections = [];
  if (Array.isArray(base.tools)) {
    base.tools = base.tools.filter((t) => {
      const server = mcpServerOf(t);
      if (server && BRAND_SERVER.test(server)) {
        droppedConnections.push(server);
        return false;
      }
      return true;
    });
  }
  return {
    base,
    fileIds: from.tool_resources?.file_search?.file_ids ?? [],
    droppedConnections: uniq(droppedConnections),
  };
}

/** Per-brand connections: klaviyo-<brand> (read) and stratos-<brand> (writes drafts). */
const BRAND_SERVER = /^(klaviyo|stratos)-/;

/**
 * @param {object} client
 * @param {object} input
 * @param {{ linkPlaybook?: (p: { agentId: string, sourceFileIds: string[] }) => Promise<object> }} [deps]
 *   links the source's shared playbook files to the copy server-side (Libre
 *   itself drops links to files the caller did not upload); see index.js.
 */
async function createAgent(client, input, deps = {}) {
  if (!input?.name) {
    throw new ToolError('invalid_input', 'An agent needs a name.');
  }
  refuseBlockedServers(input.mcp_servers);
  const dropped = [];
  const [catalogue, known] = await Promise.all([
    skillCatalogue(client),
    input.mcp_servers !== undefined ? knownServers(client) : null,
  ]);

  await refuseBlockedSkills(client, catalogue, input.skills);
  const source = input.from_agent ? await copySource(client, input.from_agent) : null;
  const base = source?.base ?? {};

  const payload = { ...base, name: input.name };
  for (const f of ['description', 'instructions', 'category']) {
    if (input[f] !== undefined) {
      payload[f] = input[f];
    }
  }
  if (input.model || !payload.model) {
    Object.assign(payload, await resolveModel(client, input.model));
  }
  if (input.skills !== undefined) {
    payload.skills = resolveSkills(input.skills, catalogue, dropped);
  }
  if (payload.skills?.length) {
    payload.skills_enabled = true;
    payload.skills_scope = 'selected';
  } else if (input.skills !== undefined) {
    payload.skills_enabled = false;
  }
  if (input.mcp_servers !== undefined) {
    const add = resolveServers(input.mcp_servers, known, dropped);
    payload.tools = applyServers(payload.tools ?? [], add, []);
  }
  payload.tools = payload.tools ?? [];

  const created = await client.json('POST', '/api/agents', { body: payload });
  // The agent exists now: no later failure may hide it, or a retry duplicates it.
  let knowledge;
  let knowledgeError;
  if (source && source.fileIds.length > 0) {
    if (deps.linkPlaybook) {
      try {
        knowledge = await deps.linkPlaybook({ agentId: created.id, sourceFileIds: source.fileIds });
      } catch (err) {
        knowledgeError = err.message;
      }
    } else {
      knowledgeError = 'knowledge files were not copied';
    }
  }
  let readBackError;
  try {
    const after = await expanded(client, created.id);
    dropped.push(
      ...missing({
        skillIds: input.skills !== undefined ? (payload.skills ?? []) : [],
        tools: payload.tools,
        after,
        byId: catalogue.byId,
      }),
    );
  } catch (err) {
    readBackError = err.message;
  }
  let shareError;
  try {
    await shareAgent(client, created, input.shared !== false);
  } catch (err) {
    shareError = err.message;
  }
  let agent;
  try {
    agent = await getAgent(client, created.id);
  } catch {
    agent = { id: created.id, name: payload.name };
  }
  return {
    agent,
    dropped: uniq(dropped),
    ...(knowledge && { knowledge }),
    ...(source?.droppedConnections.length && {
      left_out_connections: source.droppedConnections,
      note: "The copy does not keep the source brand's Klaviyo/Stratos. Connect this brand with connect_brand (agent: this agent).",
    }),
    ...(knowledgeError && { knowledge_error: knowledgeError }),
    ...(readBackError && { read_back_error: readBackError }),
    ...(shareError && { share_error: shareError }),
  };
}

async function updateAgent(client, ref, input = {}) {
  refuseBlockedServers(input.mcp_servers, input.add_mcp_servers);
  // Removing a blocked server is a no-op: no agent the MCP reaches has one.
  if (input.remove_mcp_servers !== undefined) {
    const remove = input.remove_mcp_servers.filter((s) => !isBlockedServer(s));
    input = { ...input, remove_mcp_servers: remove.length > 0 ? remove : undefined };
  }
  if (input.skills !== undefined || input.add_skills !== undefined) {
    await refuseBlockedSkills(client, await skillCatalogue(client), input.skills, input.add_skills);
  }
  const found = await resolveAgent(client, ref);
  return forAgent(found, () => applyUpdate(client, found, input));
}

/**
 * Exact find-and-replace on the instructions, so a long playbook (EmotiCopy's
 * is ~21k characters) can have its BRAND block filled without the caller
 * resending, and possibly mangling, the rest. Each find must occur exactly
 * once; nothing changes unless every edit applies.
 */
function editInstructions(text, edits) {
  let out = text;
  for (const { find, replace } of edits) {
    if (typeof find !== 'string' || find === '' || typeof replace !== 'string') {
      throw new ToolError(
        'invalid_input',
        'Each instructions edit needs a non-empty find and a replace.',
      );
    }
    const first = out.indexOf(find);
    if (first === -1) {
      throw new ToolError(
        'edit_not_found',
        `Not in the instructions: "${find.slice(0, 80)}". Nothing was changed.`,
      );
    }
    if (out.indexOf(find, first + 1) !== -1) {
      throw new ToolError(
        'edit_ambiguous',
        `Appears more than once in the instructions: "${find.slice(0, 80)}". Include more of the line. Nothing was changed.`,
      );
    }
    out = out.slice(0, first) + replace + out.slice(first + find.length);
  }
  return out;
}

async function applyUpdate(client, found, input) {
  const dropped = [];
  const touchesServers = ['mcp_servers', 'add_mcp_servers', 'remove_mcp_servers'].some(
    (k) => input[k] !== undefined,
  );
  const [cur, catalogue, known] = await Promise.all([
    expanded(client, found.id),
    skillCatalogue(client),
    touchesServers ? knownServers(client) : null,
  ]);
  assertToolsAllowed(cur, found);
  const before = view(cur, catalogue.byId);
  const patch = {};

  for (const f of ['name', 'description', 'instructions', 'category']) {
    if (input[f] !== undefined) {
      patch[f] = input[f];
    }
  }
  if (input.instructions_edits?.length) {
    if (input.instructions !== undefined) {
      throw new ToolError('invalid_input', 'Send instructions or instructions_edits, not both.');
    }
    patch.instructions = editInstructions(cur.instructions ?? '', input.instructions_edits);
  }
  if (input.model) {
    Object.assign(patch, await resolveModel(client, input.model));
  }

  const touchesSkills = ['skills', 'add_skills', 'remove_skills'].some(
    (k) => input[k] !== undefined,
  );
  let skillIds = [];
  if (touchesSkills) {
    const start = input.skills !== undefined ? [] : (cur.skills ?? []).map(String);
    const removeIds = resolveSkills(input.remove_skills, catalogue, dropped);
    skillIds = uniq([
      ...start,
      ...resolveSkills(input.skills, catalogue, dropped),
      ...resolveSkills(input.add_skills, catalogue, dropped),
    ]).filter((id) => !removeIds.includes(id));
    patch.skills = skillIds;
    patch.skills_enabled = skillIds.length > 0;
    if (skillIds.length) {
      patch.skills_scope = 'selected';
    }
  }

  if (touchesServers) {
    const current = before.mcp_servers;
    const replaced = input.mcp_servers !== undefined;
    const wanted = resolveServers(
      [...(input.mcp_servers ?? []), ...(input.add_mcp_servers ?? [])],
      known,
      dropped,
    );
    for (const s of input.remove_mcp_servers ?? []) {
      if (!known.has(s) && !current.includes(s)) {
        dropped.push(`mcp_server:${s}`);
      }
    }
    const remove = [
      ...(replaced ? current.filter((s) => !wanted.includes(s)) : []),
      ...(input.remove_mcp_servers ?? []),
    ];
    patch.tools = applyServers(
      cur.tools ?? [],
      wanted.filter((s) => !current.includes(s)),
      remove,
    );
  }

  // Send only what would change, so a no-op never touches the agent.
  for (const k of Object.keys(patch)) {
    if (same(patch[k], cur[k] ?? (Array.isArray(patch[k]) ? [] : undefined))) {
      delete patch[k];
    }
  }

  let after = cur;
  if (Object.keys(patch).length > 0) {
    await client.json('PATCH', agentPath(found.id), { body: patch });
    after = await expanded(client, found.id);
    dropped.push(
      ...missing({
        skillIds: patch.skills ?? [],
        tools: patch.tools ?? [],
        after,
        byId: catalogue.byId,
      }),
    );
  }

  const now = view(after, catalogue.byId);
  const changes = {};
  for (const f of Object.keys(now)) {
    if (!same(before[f], now[f])) {
      changes[f] = { before: before[f], after: now[f] };
    }
  }
  let shareError;
  if (input.shared !== undefined) {
    try {
      // Unknown (null) always tries, so Libre's own refusal surfaces as share_error.
      const was = await isShared(client, await mongoIdOf(client, cur));
      if (was !== input.shared) {
        await shareAgent(client, cur, input.shared);
        changes.shared = { before: was, after: input.shared };
      }
    } catch (err) {
      shareError = err.message;
    }
  }
  return {
    agent: agentRef(found, after.name ?? found.name),
    changes,
    dropped: uniq(dropped),
    ...(shareError && { share_error: shareError }),
  };
}

async function deleteAgent(client, ref, confirmName) {
  const agent = await resolveAgent(client, ref);
  if (confirmName !== agent.name) {
    const err = new ToolError(
      'confirm_mismatch',
      `confirm_name must equal the agent's exact name, "${agent.name}". Nothing was deleted.`,
    );
    err.agent = agentRef(agent);
    throw err;
  }
  await forAgent(agent, () => client.json('DELETE', agentPath(agent.id)));
  return { deleted: { id: agent.id, name: agent.name } };
}

module.exports = {
  MCP_CATALOGUE_TIMEOUT_MS,
  ToolError,
  SERVER_NOT_ALLOWED,
  agentRef,
  forAgent,
  blockedError,
  serverNotAllowed,
  isAgentBlocked,
  anyAgentBlocked,
  assertToolsAllowed,
  resolveAgent,
  listAgents,
  getAgent,
  listSkills,
  listModels,
  listMcpServers,
  createAgent,
  updateAgent,
  shareAgent,
  deleteAgent,
};
