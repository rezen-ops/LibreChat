const fs = require('fs');
const path = require('path');
const { parseRoles, loadRoles, can, POWERS, TOOL_POWER } = require('../roles');

const shipped = path.resolve(__dirname, '../../../../../../kmh/config/mcp-roles.yaml');

describe('KMH MCP roles', () => {
  const roles = parseRoles(fs.readFileSync(shipped, 'utf8'));

  it('ships ADMIN with 8 powers including delete and servers, USER with 6 and neither', () => {
    expect(roles.get('ADMIN').size).toBe(8);
    expect(roles.get('ADMIN').has('delete')).toBe(true);
    expect(roles.get('ADMIN').has('servers')).toBe(true);
    expect(roles.get('USER').has('servers')).toBe(false);
    expect(roles.get('USER').size).toBe(6);
    expect(roles.get('USER').has('delete')).toBe(false);
  });

  it('loadRoles reads the shipped file by default', () => {
    expect(loadRoles().get('ADMIN').size).toBe(8);
  });

  it('denies by default', () => {
    expect(can(roles, 'USER', 'delete_agent')).toBe(false);
    expect(can(roles, 'ADMIN', 'delete_agent')).toBe(true);
    expect(can(roles, 'ECOMMERCE', 'list_agents')).toBe(false);
    expect(can(roles, 'USER', 'no_such_tool')).toBe(false);
  });

  it('every tool maps to a known power', () => {
    for (const power of Object.values(TOOL_POWER)) {
      expect(POWERS).toContain(power);
    }
  });

  it('rejects malformed files', () => {
    expect(() => parseRoles('USER: [read, fly]')).toThrow(/unknown power "fly"/);
    expect(() => parseRoles('USER: read')).toThrow(/must be a list/);
    expect(() => parseRoles('')).toThrow(/no roles/);
  });
});
