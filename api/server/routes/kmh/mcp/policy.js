/**
 * KMH: MCP servers the team MCP must never reach, for any role, admins
 * included. The MCP only DETECTS blocked agents and skills here; it never
 * uses this to grant or reveal anything. Every lookup that fails rejects, so
 * callers fail closed.
 */

/**
 * Commslayer is the E-commerce department's support desk. Only the E-commerce
 * group uses it, in the Libre UI (through the VigorNatura agents); it is never
 * used through the team MCP. Libre itself is unchanged: this list only
 * changes what the MCP shows and does.
 */
const BLOCKED_MCP_SERVERS = ['commslayer'];

const MCP_DELIMITER = '_mcp_';
const BLOCKED = new Set(BLOCKED_MCP_SERVERS.map((s) => s.toLowerCase()));

/** How far, and how wide, the linked-agent walk goes; past that, fail closed. */
const MAX_LINK_DEPTH = 5;
const MAX_LINKED_AGENTS = 200;

/** The Agent fields the walk reads: tools, everything that links agents, skill config. */
const AGENT_POLICY_FIELDS =
  'id tools mcpServerNames edges agent_ids subagents skills skills_enabled skills_scope';
/** The Skill fields that carry its allowed tools. */
const SKILL_POLICY_FIELDS = '_id allowedTools frontmatter alwaysApply';

const isId = (id) => typeof id === 'string' && id.length > 0;
function asList(v) {
  if (Array.isArray(v)) {
    return v;
  }
  return v == null ? [] : [v];
}

/** A server name or title ("commslayer", "Commslayer") that is blocked. */
function isBlockedServer(name) {
  return typeof name === 'string' && BLOCKED.has(name.trim().toLowerCase());
}

/** True when any tool key's server (the tail after the LAST `_mcp_`) is blocked. */
function usesBlockedServer(tools) {
  if (!Array.isArray(tools)) {
    return false;
  }
  return tools.some((key) => {
    if (typeof key !== 'string') {
      return false;
    }
    const i = key.lastIndexOf(MCP_DELIMITER);
    return i !== -1 && isBlockedServer(key.slice(i + MCP_DELIMITER.length));
  });
}

/**
 * Every agent id an agent links to, in any way Libre may run it: handoff
 * edges (from/to, a string or a list), legacy `agent_ids`, and subagents
 * (`agent_ids`, and each graph's members, edges, entry and result agents).
 */
function linkedAgentIds(agent) {
  const out = [];
  const edgeEnds = (edges) => {
    for (const e of asList(edges)) {
      out.push(...asList(e?.from), ...asList(e?.to));
    }
  };
  edgeEnds(agent?.edges);
  out.push(...asList(agent?.agent_ids));
  const sub = agent?.subagents;
  if (sub && typeof sub === 'object') {
    out.push(...asList(sub.agent_ids));
    for (const g of asList(sub.graphs)) {
      out.push(...asList(g?.agent_ids), g?.entry_agent_id, g?.result_agent_id);
      edgeEnds(g?.edges);
    }
  }
  return [...new Set(out.filter(isId))];
}

/** A skill's allowed tools: the column, and the frontmatter it is derived from. */
function skillToolsOf(skill) {
  const fm = skill?.frontmatter?.['allowed-tools'];
  return [...asList(skill?.allowedTools), ...asList(fm)].filter((t) => typeof t === 'string');
}

const skillUsesBlockedServer = (skill) => usesBlockedServer(skillToolsOf(skill));

/** Libre's resolveAgentSkillsScope: none unless enabled; unset scope is selected/all by skills. */
function skillScopeOf(agent) {
  if (agent?.skills_enabled !== true) {
    return 'none';
  }
  if (agent.skills_scope) {
    return agent.skills_scope;
  }
  return asList(agent.skills).length > 0 ? 'selected' : 'all';
}

/**
 * `blockedSkillIds(ids) -> Promise<Set<id>>`: the given skill ids whose
 * allowed tools touch a blocked server, from one query.
 * @param {(ids: string[]) => Promise<Array<object>>} findSkills rows with SKILL_POLICY_FIELDS
 */
function createBlockedSkillIds(findSkills) {
  return async function blockedSkillIds(ids) {
    const wanted = [...new Set(asList(ids).map((id) => (id == null ? '' : String(id))))].filter(
      isId,
    );
    if (wanted.length === 0) {
      return new Set();
    }
    const asked = new Set(wanted);
    const rows = (await findSkills(wanted)) ?? [];
    return new Set(
      rows
        .filter((r) => asked.has(String(r?._id)) && skillUsesBlockedServer(r))
        .map((r) => String(r._id)),
    );
  };
}

/**
 * `blockedAgentIds(ids) -> Promise<Set<id>>`: the given agent ids from which
 * ANY reachable agent (itself included, through every link in
 * linkedAgentIds) uses a blocked server: in its tools, its selected skills,
 * or, with skills scope "all", any always-apply skill. The walk is
 * cycle-safe and capped; an agent whose links go past the cap is blocked.
 * @param {{
 *   findAgents: (ids: string[]) => Promise<Array<object>>,
 *   findSkills: (ids: string[]) => Promise<Array<object>>,
 *   findAlwaysApplySkills: () => Promise<Array<object>>,
 *   maxDepth?: number,
 *   maxLinked?: number,
 * }} deps
 */
function createBlockedAgentIds({
  findAgents,
  findSkills,
  findAlwaysApplySkills,
  maxDepth = MAX_LINK_DEPTH,
  maxLinked = MAX_LINKED_AGENTS,
}) {
  const blockedSkillIds = createBlockedSkillIds(findSkills);

  return async function blockedAgentIds(ids) {
    const roots = [...new Set(asList(ids).filter(isId))];
    if (roots.length === 0) {
      return new Set();
    }

    /** id -> row (null when no such agent: Libre skips a missing agent). */
    const rows = new Map();
    /** Linked ids the walk did not read (past the depth or width cap). */
    const unresolved = new Set();
    let frontier = roots;
    let linked = 0;
    for (let depth = 0; frontier.length > 0; depth++) {
      const found = (await findAgents(frontier)) ?? [];
      const byId = new Map(found.filter((r) => isId(r?.id)).map((r) => [r.id, r]));
      for (const id of frontier) {
        rows.set(id, byId.get(id) ?? null);
      }
      const next = new Set();
      for (const id of frontier) {
        for (const link of linkedAgentIds(rows.get(id))) {
          if (!rows.has(link)) {
            next.add(link);
          }
        }
      }
      frontier = [];
      for (const id of next) {
        if (depth >= maxDepth || linked >= maxLinked) {
          unresolved.add(id);
        } else {
          frontier.push(id);
          linked++;
        }
      }
    }

    const agents = [...rows.values()].filter(Boolean);
    const selected = agents.filter((a) => skillScopeOf(a) === 'selected');
    const badSkills = await blockedSkillIds(selected.flatMap((a) => asList(a.skills)));
    let alwaysApplyBlocked = false;
    if (agents.some((a) => skillScopeOf(a) === 'all')) {
      alwaysApplyBlocked = asList(await findAlwaysApplySkills()).some(skillUsesBlockedServer);
    }

    const bad = new Set(unresolved);
    for (const a of agents) {
      const scope = skillScopeOf(a);
      if (
        usesBlockedServer(a.tools) ||
        asList(a.mcpServerNames).some(isBlockedServer) ||
        (scope === 'selected' && asList(a.skills).some((s) => badSkills.has(String(s)))) ||
        (scope === 'all' && alwaysApplyBlocked)
      ) {
        bad.add(a.id);
      }
    }

    // Everything that reaches a bad agent is bad: walk the links backwards.
    const parents = new Map();
    for (const a of agents) {
      for (const link of linkedAgentIds(a)) {
        if (!parents.has(link)) {
          parents.set(link, []);
        }
        parents.get(link).push(a.id);
      }
    }
    const queue = [...bad];
    while (queue.length > 0) {
      for (const parent of parents.get(queue.pop()) ?? []) {
        if (!bad.has(parent)) {
          bad.add(parent);
          queue.push(parent);
        }
      }
    }
    return new Set(roots.filter((id) => bad.has(id)));
  };
}

module.exports = {
  BLOCKED_MCP_SERVERS,
  AGENT_POLICY_FIELDS,
  SKILL_POLICY_FIELDS,
  MAX_LINK_DEPTH,
  MAX_LINKED_AGENTS,
  isBlockedServer,
  usesBlockedServer,
  linkedAgentIds,
  skillToolsOf,
  skillUsesBlockedServer,
  createBlockedSkillIds,
  createBlockedAgentIds,
};
