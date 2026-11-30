/**
 * KMH: MCP servers the team MCP must never reach, for any role, admins
 * included. The MCP only DETECTS blocked agents here; it never uses this to
 * grant or reveal anything.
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
 * `blockedAgentIds(ids) -> Promise<Set<id>>`: the given agent ids whose stored
 * tools use a blocked server, from one query. `findAgents(ids)` returns rows
 * of `{ id, tools }` (e.g. the Agent model, projected to `id tools`). A failed
 * query rejects, so callers fail closed.
 * @param {(ids: string[]) => Promise<Array<{ id: string, tools?: string[] }>>} findAgents
 */
function createBlockedAgentIds(findAgents) {
  return async function blockedAgentIds(ids) {
    const wanted = [...new Set((ids ?? []).filter((id) => typeof id === 'string' && id))];
    if (wanted.length === 0) {
      return new Set();
    }
    const asked = new Set(wanted);
    const rows = (await findAgents(wanted)) ?? [];
    return new Set(
      rows.filter((r) => asked.has(r?.id) && usesBlockedServer(r.tools)).map((r) => r.id),
    );
  };
}

module.exports = { BLOCKED_MCP_SERVERS, isBlockedServer, usesBlockedServer, createBlockedAgentIds };
