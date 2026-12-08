const fs = require('fs');
const path = require('path');
const { load } = require('js-yaml');

/**
 * KMH: role -> power mapping for the team MCP endpoint.
 *
 * Deny by default: a role missing from the file has no powers, a tool missing
 * from TOOL_POWER is refused, and a malformed file throws (at boot).
 */

const POWERS = Object.freeze([
  'read',
  'ask',
  'create',
  'update',
  'files',
  'share',
  'delete',
  'servers',
  'act_as',
]);

/** Each MCP tool needs exactly one power. */
const TOOL_POWER = Object.freeze({
  whoami: 'read',
  list_agents: 'read',
  get_agent: 'read',
  list_agent_files: 'read',
  list_skills: 'read',
  list_models: 'read',
  list_mcp_servers: 'read',
  get_reply: 'read',
  ask_agent: 'ask',
  approve_action: 'ask',
  create_agent: 'create',
  update_agent: 'update',
  add_agent_file: 'files',
  remove_agent_file: 'files',
  share_agent: 'share',
  delete_agent: 'delete',
  onboard_brand: 'servers',
  connect_brand: 'servers',
  disconnect_brand: 'servers',
});

/** In the production image the repo root is /app. */
const DEFAULT_ROLES_FILE = path.resolve(__dirname, '../../../../../kmh/config/mcp-roles.yaml');

/** @returns {Map<string, Set<string>>} role name -> granted powers */
function parseRoles(yamlText) {
  const doc = load(yamlText);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || Object.keys(doc).length === 0) {
    throw new Error('mcp-roles: no roles defined');
  }
  const roles = new Map();
  for (const [role, powers] of Object.entries(doc)) {
    if (!Array.isArray(powers)) {
      throw new Error(`mcp-roles: ${role} must be a list of powers`);
    }
    for (const power of powers) {
      if (!POWERS.includes(power)) {
        throw new Error(`mcp-roles: ${role} has unknown power "${power}"`);
      }
    }
    roles.set(role, new Set(powers));
  }
  return roles;
}

function loadRoles(file = process.env.KMH_MCP_ROLES_FILE || DEFAULT_ROLES_FILE) {
  return parseRoles(fs.readFileSync(file, 'utf8'));
}

function can(roles, role, tool) {
  const power = TOOL_POWER[tool];
  return Boolean(power && roles.get(role)?.has(power));
}

module.exports = { POWERS, TOOL_POWER, parseRoles, loadRoles, can };
