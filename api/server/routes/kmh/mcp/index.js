const express = require('express');
const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  StreamableHTTPServerTransport,
} = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { PermissionTypes, Permissions } = require('librechat-data-provider');
const {
  createRequireApiKeyAuth,
  generateCheckAccess,
  getDeploymentSkillById,
  getDeploymentSkillRegistry,
} = require('@librechat/api');
const db = require('~/models');
const { loadRoles, can } = require('./roles');
const { createAudit } = require('./audit');
const { createLibreClient, LibreError } = require('./libre');
const { ToolError } = require('./agents');
const { APPROVAL_INSTRUCTION } = require('./chat');
const {
  AGENT_POLICY_FIELDS,
  SKILL_POLICY_FIELDS,
  createBlockedAgentIds,
  createBlockedSkillIds,
} = require('./policy');
const { TOOLS } = require('./tools');

/**
 * KMH: the team MCP endpoint. Stateless Streamable HTTP: every POST gets a
 * fresh server and transport. Each tool call is role-checked, run as the
 * caller through Libre's own routes, and written to the audit log.
 */

const AUDIT_COLLECTION = 'kmh_mcp_audit';
const BODY_LIMIT = '15mb';
const RUN_ERROR = 'run_error';
const AGENT_ID = /^agent_/;
/** Tools that take `shared`, which only a role with the share power may set. */
const SHARED_FIELD_TOOLS = new Set(['create_agent', 'update_agent']);

const rpcError = (code, message) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

/** `<code>: <message>` for the AI caller; unknown errors stay in the server log. */
function errorText(err) {
  if (err instanceof ToolError) {
    return `${err.code}: ${err.message}`;
  }
  if (err instanceof LibreError) {
    const code = err.code === 'libre_error' ? `libre_${err.status}` : err.code;
    return `${code}: ${err.message}`;
  }
  return 'internal_error: The MCP hit an unexpected error. Try again, or tell an admin.';
}

/**
 * Agent id/name for the audit row, from the agent the call resolved. When
 * nothing resolved, the caller's raw ref is kept: an `agent` argument shaped
 * like an id (as resolveAgent reads it) as the id, anything else as a name.
 */
function agentOf(tool, args, result) {
  const named = result?.agent ?? result?.deleted ?? (tool.name === 'get_agent' ? result : null);
  if (named?.id) {
    return { agentId: named.id, agentName: named.name ?? null };
  }
  const ref = tool.agentRef?.(args) ?? null;
  if (typeof ref === 'string' && ref === args.agent && AGENT_ID.test(ref.trim())) {
    return { agentId: ref.trim(), agentName: null };
  }
  return { agentId: null, agentName: ref };
}

/** Sizes and ids only: never message, reply or file text. */
function details(args, result) {
  const row = {};
  if (result?.usage) {
    row.usage = result.usage;
  }
  if (typeof args.message === 'string') {
    row.messageChars = args.message.length;
  }
  if (typeof result?.reply === 'string') {
    row.replyChars = result.reply.length;
  }
  const actionId = args.action_id ?? result?.action?.action_id;
  if (actionId) {
    row.actionId = actionId;
  }
  if (args.decision) {
    row.decision = args.decision;
  }
  return row;
}

function resultText(result) {
  const json = JSON.stringify(result, null, 2);
  return result?.status === 'needs_approval' ? `${APPROVAL_INSTRUCTION}\n\n${json}` : json;
}

const textResult = (text, isError) => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError: true } : {}),
});

/** `<api key name> / <User-Agent>`, looked up once per request, only when a row is written. */
function clientLabel(req) {
  let label;
  return () => {
    label ??= (async () => {
      const ua = req.get('user-agent');
      let keyName;
      try {
        keyName = (await db.getAgentApiKeyById(req.apiKeyId, req.user.id))?.name;
      } catch (err) {
        logger.warn('[kmh-mcp] API key name lookup failed', err);
      }
      return [keyName, ua].filter(Boolean).join(' / ') || 'unknown';
    })();
    return label;
  };
}

/**
 * connect_brand's Libre side (brands.js): create a DB MCP server as the caller,
 * the way POST /api/mcp/servers does but keeping serverInstructions and
 * timeouts, then grant the team and admins view. Required lazily: these pull
 * in the MCP registry, which only exists once the app has booted.
 */
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The agent new EmotiCopy brand agents are copied from; its files are the shared playbook. */
const TEMPLATE_NAME = 'KMH Template';

/**
 * create_agent's copy (agents.js): link the source's shared playbook files to
 * the new agent. Libre's own agent routes drop links to files the caller did
 * not upload, and the playbook was uploaded once by an admin, so a team member
 * copying an agent got none of it and re-uploaded 69 files. Only files that
 * are also on KMH Template are linked, so a copy can never pick up another
 * brand's training file or anything else outside the shared set.
 */
function playbookDeps(req) {
  return {
    linkPlaybook: async ({ agentId, sourceFileIds }) => {
      const Agent = mongoose.models.Agent;
      const File = mongoose.models.File;
      const template = await Agent.findOne({ name: TEMPLATE_NAME }, 'tool_resources').lean();
      const playbook = new Set(template?.tool_resources?.file_search?.file_ids ?? []);
      const link = sourceFileIds.filter((id) => playbook.has(id));
      const leftOutIds = sourceFileIds.filter((id) => !playbook.has(id));
      const leftOut = leftOutIds.length
        ? (await File.find({ file_id: { $in: leftOutIds } }, 'filename').lean()).map(
            (f) => f.filename,
          )
        : [];
      if (link.length > 0) {
        const agent = await Agent.findOne({ id: agentId }, 'tool_resources tools').lean();
        const current = agent?.tool_resources?.file_search?.file_ids ?? [];
        await db.updateAgent(
          { id: agentId },
          {
            tool_resources: {
              ...(agent?.tool_resources ?? {}),
              file_search: {
                ...(agent?.tool_resources?.file_search ?? {}),
                file_ids: [...new Set([...current, ...link])],
              },
            },
            tools: [...new Set([...(agent?.tools ?? []), 'file_search'])],
          },
          { updatingUserId: req.user.id },
        );
      }
      return {
        linked_files: link.length,
        ...(leftOut.length ? { left_out_files: leftOut } : {}),
      };
    },
  };
}

function brandDeps(req) {
  return {
    fetch: globalThis.fetch,
    env: process.env,
    addServer: async (config) => {
      const { randomUUID } = require('crypto');
      const { MCPConnection, normalizeServerName } = require('@librechat/api');
      const { resolveMcpConfigNames } = require('~/server/services/MCP');
      const { getMCPServersRegistry } = require('~/config');
      const names = await resolveMcpConfigNames(req);
      const reserved = [...new Set([...names, ...names.map(normalizeServerName)])];
      const placeholder = `temp_server_${randomUUID()}`;
      try {
        return await getMCPServersRegistry().addServer(
          placeholder,
          config,
          'DB',
          req.user.id,
          reserved,
        );
      } finally {
        MCPConnection.clearCooldown(placeholder);
      }
    },
    findServer: async (name) => {
      const { getMCPServersRegistry } = require('~/config');
      const config = await getMCPServersRegistry().getServerConfig(name, req.user.id);
      return config ? { dbId: config.dbId ?? null } : null;
    },
    detachFromAgents: async (name) => {
      const Agent = mongoose.models.Agent;
      const suffix = `_mcp_${name}`;
      const all = await Agent.find(
        { tools: { $regex: `${escapeRegex(suffix)}$` } },
        'id name tools',
      ).lean();
      const names = [];
      for (const agent of all) {
        const tools = (agent.tools ?? []).filter((t) => !t.endsWith(suffix));
        if (tools.length !== (agent.tools ?? []).length) {
          await db.updateAgent({ id: agent.id }, { tools }, { updatingUserId: req.user.id });
          names.push(agent.name);
        }
      }
      return names;
    },
    removeServer: async (name) => {
      const { getMCPServersRegistry } = require('~/config');
      const { invalidateCachedTools } = require('~/server/services/Config');
      await invalidateCachedTools({ userId: req.user.id, serverName: name });
      await getMCPServersRegistry().removeServer(name, 'DB', req.user.id);
    },
    shareWithTeam: async (dbId) => {
      const { grantPermission } = require('~/server/services/PermissionService');
      const { PrincipalType, ResourceType, AccessRoleIds } = require('librechat-data-provider');
      for (const role of ['USER', 'ADMIN']) {
        await grantPermission({
          principalType: PrincipalType.ROLE,
          principalId: role,
          resourceType: ResourceType.MCPSERVER,
          resourceId: dbId,
          accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
          grantedBy: req.user.id,
        });
      }
    },
  };
}

function buildServer({ roles, audit, ctx, label }) {
  const server = new McpServer({ name: 'kmh-libre', version: '1.0.0' });
  const { user } = ctx;

  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      async (args) => {
        const started = Date.now();
        const record = async (fields) =>
          audit.record({
            userId: user.id,
            email: user.email,
            role: user.role,
            via: ctx.via,
            client: await label(),
            tool: tool.name,
            error: null,
            ...fields,
            durationMs: Date.now() - started,
          });

        if (!can(roles, user.role, tool.name)) {
          const text = `Your role (${user.role ?? 'none'}) can't use ${tool.name}. Ask an admin.`;
          await record({
            ...agentOf(tool, args),
            ...details(args),
            outcome: 'denied',
            error: text,
          });
          return textResult(text, true);
        }

        // Sharing is the share power: without it, create/update can't set shared.
        let input = args;
        if (SHARED_FIELD_TOOLS.has(tool.name) && !can(roles, user.role, 'share_agent')) {
          if (args.shared !== undefined) {
            const text = `Your role (${user.role ?? 'none'}) can't change sharing, so ${tool.name} can't take shared. Ask an admin.`;
            await record({
              ...agentOf(tool, args),
              ...details(args),
              outcome: 'denied',
              error: text,
            });
            return textResult(text, true);
          }
          if (tool.name === 'create_agent') {
            input = { ...args, shared: false };
          }
        }

        let result;
        try {
          result = await tool.handler(input, { ...ctx, roles });
        } catch (err) {
          if (!(err instanceof ToolError) && !(err instanceof LibreError)) {
            logger.error(`[kmh-mcp] ${tool.name} failed`, err);
          }
          const text = errorText(err);
          await record({
            ...agentOf(tool, args, err.agent ? { agent: err.agent } : undefined),
            ...details(args),
            outcome: 'error',
            error: text,
            // A refusal the Commslayer block caused (policy.js): a flag, no text.
            ...(err?.blocked === true ? { blocked: true } : {}),
          });
          return textResult(text, true);
        }

        // A failed run's error can be the agent's own partial text: audit a fixed code only.
        const failed = result?.status === 'error';
        await record({
          ...agentOf(tool, args, result),
          ...details(args, result),
          outcome: failed ? 'error' : 'ok',
          ...(failed ? { error: RUN_ERROR } : {}),
        });
        return textResult(resultText(result), failed);
      },
    );
  }
  return server;
}

/**
 * Detection (never granting) straight from the database: a caller who can
 * only view an agent gets no tools over HTTP. Skills come from the Skill
 * collection plus the deployment skills Libre loads from disk. A missing
 * model or a failed query rejects, so the MCP fails closed.
 */
function skillModel() {
  const Skill = mongoose.models.Skill;
  if (!Skill) {
    throw new Error('KMH MCP: the Skill model is not registered.');
  }
  return Skill;
}

async function findSkills(ids) {
  const objectIds = ids.filter((id) => mongoose.isValidObjectId(id));
  const rows = objectIds.length
    ? await skillModel()
        .find({ _id: { $in: objectIds } }, SKILL_POLICY_FIELDS)
        .lean()
    : [];
  const fromDisk = objectIds.map((id) => getDeploymentSkillById(id)).filter(Boolean);
  return [...rows, ...fromDisk];
}

async function findAlwaysApplySkills() {
  const rows = await skillModel()
    .find(
      {
        $or: [
          { alwaysApply: true },
          { 'frontmatter.always-apply': true },
          { 'frontmatter.alwaysApply': true },
        ],
      },
      SKILL_POLICY_FIELDS,
    )
    .lean();
  const fromDisk = getDeploymentSkillRegistry()
    .list()
    .filter((s) => s.alwaysApply === true);
  return [...rows, ...fromDisk];
}

const dbBlockedSkillIds = createBlockedSkillIds(findSkills);
const dbBlockedAgentIds = createBlockedAgentIds({
  findAgents: (ids) => db.getAgents({ id: { $in: ids } }, AGENT_POLICY_FIELDS),
  findSkills,
  findAlwaysApplySkills,
});

/**
 * @param {{
 *   roles?: Map<string, Set<string>>,
 *   audit?: { record: (row: object) => Promise<void> },
 *   makeClient?: typeof createLibreClient,
 *   blockedAgentIds?: (ids: string[]) => Promise<Set<string>>,
 *   blockedSkillIds?: (ids: string[]) => Promise<Set<string>>,
 * }} [opts]
 * @returns {Promise<import('express').Router>}
 */
async function initialize({
  roles,
  audit,
  makeClient = createLibreClient,
  blockedAgentIds = dbBlockedAgentIds,
  blockedSkillIds = dbBlockedSkillIds,
} = {}) {
  roles ??= loadRoles();
  if (!audit) {
    audit = createAudit({ collection: mongoose.connection.collection(AUDIT_COLLECTION) });
    try {
      await audit.ensureIndexes();
    } catch (err) {
      logger.error('[kmh-mcp] could not create the audit indexes', err);
    }
  }

  const requireApiKey = createRequireApiKeyAuth({
    validateAgentApiKey: db.validateAgentApiKey,
    findUser: db.findUser,
    isPrincipalActive: db.isAgentTriggerPrincipalActive,
  });
  const checkRemoteAgents = generateCheckAccess({
    permissionType: PermissionTypes.REMOTE_AGENTS,
    permissions: [Permissions.USE],
    getRoleByName: db.getRoleByName,
  });

  const router = express.Router();

  // The key and the role's REMOTE_AGENTS check need only headers: both run before the body is parsed.
  router.post(
    '/',
    requireApiKey,
    checkRemoteAgents,
    express.json({ limit: BODY_LIMIT }),
    async (req, res) => {
      // The blocked-agent lookup rides on the client, so every module that
      // takes the client enforces policy.js without each tool wiring it.
      const ctx = {
        user: req.user,
        client: {
          ...makeClient({ userId: req.user.id, callerIp: req.ip }),
          blockedAgentIds,
          blockedSkillIds,
        },
        via: null,
        brandDeps: brandDeps(req),
        playbook: playbookDeps(req),
      };
      const server = buildServer({ roles, audit, ctx, label: clientLabel(req) });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        transport.close().catch((err) => logger.warn('[kmh-mcp] transport close failed', err));
        server.close().catch((err) => logger.warn('[kmh-mcp] server close failed', err));
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        logger.error('[kmh-mcp] request failed', err);
        if (!res.headersSent) {
          res.status(500).json(rpcError(-32603, 'Internal server error'));
        }
      }
    },
  );

  const notAllowed = (_req, res) =>
    res.status(405).set('Allow', 'POST').json(rpcError(-32000, 'Method not allowed.'));
  router.all('/', notAllowed);

  // Body errors (too large, bad JSON) answer here as JSON-RPC, not through the app's 500 handler.
  router.use((err, _req, res, next) => {
    if (err?.type === 'entity.too.large') {
      return res.status(413).json(rpcError(-32600, `Request body is larger than ${BODY_LIMIT}.`));
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json(rpcError(-32700, 'Parse error: the body is not valid JSON.'));
    }
    return next(err);
  });

  return router;
}

module.exports = { initialize };
