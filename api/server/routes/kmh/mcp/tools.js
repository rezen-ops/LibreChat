const { z } = require('zod');
const {
  listAgents,
  getAgent,
  listSkills,
  listModels,
  listMcpServers,
  createAgent,
  updateAgent,
  shareAgent,
  deleteAgent,
} = require('./agents');
const { listAgentFiles, addAgentFile, removeAgentFile } = require('./files');
const { askAgent, getReply, approveAction } = require('./chat');
const { connectBrand, disconnectBrand } = require('./brands');
const { onboardBrand } = require('./onboard');
const { TOOL_POWER, can } = require('./roles');

/**
 * KMH: the team MCP's tools. Each one is a thin call into the modules above;
 * index.js adds the role check, the audit row and the MCP result shape.
 * Descriptions are written for the AI that calls them.
 */

const agent = z
  .string()
  .min(1)
  .describe(
    'The agent: its id (agent_...) or its exact name. A name shared by several agents is refused with the candidates listed.',
  );
const conversationId = z.string().min(1).describe('The conversation_id from an earlier result.');
const names = (what) => z.array(z.string()).optional().describe(what);
const byAgent = (args) => args.agent;

const editable = {
  description: z.string().optional().describe('Short description shown in the agent catalogue.'),
  instructions: z.string().optional().describe("The agent's system instructions."),
  category: z.string().optional(),
  model: z.string().optional().describe('A model spec name from list_models.'),
};

/** Who is calling and what their role allows, from the same roles file the checks use. */
function whoami(user, roles) {
  const tools = Object.keys(TOOL_POWER);
  return {
    name: user.name || user.username || null,
    email: user.email ?? null,
    role: user.role ?? null,
    admin: user.role === 'ADMIN',
    can_use: tools.filter((t) => can(roles, user.role, t)),
    cannot_use: tools.filter((t) => !can(roles, user.role, t)),
  };
}

const TOOLS = [
  {
    name: 'whoami',
    description:
      "Shows who is signed in through this connection: name, email, Libre role (admin: true for ADMIN) and which of these tools that role can and can't use. Call this before telling the user what they can or can't do; never guess their role. Changes nothing.",
    inputSchema: {},
    handler: async (_args, { user, roles }) => whoami(user, roles),
  },
  {
    name: 'list_agents',
    description:
      'Lists the agents you can see: id, name, description, category and whether you can edit each. Changes nothing.',
    inputSchema: {
      search: z
        .string()
        .optional()
        .describe('Only agents whose name or description contains this.'),
      category: z.string().optional(),
    },
    handler: async (args, { client }) => ({ agents: await listAgents(client, args) }),
  },
  {
    name: 'get_agent',
    description:
      'Shows one agent: instructions, model, parameters, skills, MCP servers, knowledge files, category and whether the team can use it (shared; null when you cannot see its sharing). If you can only use (not edit) it, returns a shorter summary with limited: true. Changes nothing.',
    inputSchema: { agent },
    agentRef: byAgent,
    handler: async (args, { client }) => getAgent(client, args.agent),
  },
  {
    name: 'list_agent_files',
    description: "Lists an agent's knowledge files: file id, name and size. Changes nothing.",
    inputSchema: { agent },
    agentRef: byAgent,
    handler: async (args, { client }) => listAgentFiles(client, args.agent),
  },
  {
    name: 'list_skills',
    description: 'Lists the skills that can be attached to an agent. Changes nothing.',
    inputSchema: {},
    handler: async (_args, { client }) => ({ skills: await listSkills(client) }),
  },
  {
    name: 'list_models',
    description:
      'Lists the models an agent can use; default: true marks the one new agents get. Changes nothing.',
    inputSchema: {},
    handler: async (_args, { client }) => ({ models: await listModels(client) }),
  },
  {
    name: 'list_mcp_servers',
    description: 'Lists the MCP servers that can be attached to an agent. Changes nothing.',
    inputSchema: {},
    handler: async (_args, { client }) => ({ mcp_servers: await listMcpServers(client) }),
  },
  {
    name: 'get_reply',
    description:
      'Reads where a conversation stands: done (with the reply), running (call again later), needs_approval (follow the instruction in the result) or error. Changes nothing.',
    inputSchema: { conversation_id: conversationId },
    handler: async (args, { client }) => getReply(client, args),
  },
  {
    name: 'ask_agent',
    description:
      "Sends a message to an agent as you, in your own Libre history, and waits up to about a minute. Returns status done with the reply; or running if the agent is still working (then call get_reply with the conversation_id); or needs_approval if the agent wants to run an action that needs the user's yes (then follow the instruction at the top of the result). Pass conversation_id to continue a conversation; it is always answered by that conversation's agent, shown in agent.",
    inputSchema: {
      agent,
      message: z.string().min(1).describe('The message to send.'),
      conversation_id: conversationId.optional().describe('Continue this conversation.'),
    },
    agentRef: byAgent,
    handler: async (args, { client }) => askAgent(client, args),
  },
  {
    name: 'approve_action',
    description:
      "Call ONLY after the user explicitly confirmed this specific action in their latest message. Never pre-approve, never approve on the user's behalf, never approve actions the user hasn't seen. decision=decline if in doubt.",
    inputSchema: {
      conversation_id: conversationId,
      action_id: z.string().min(1).describe('The action.action_id from the needs_approval result.'),
      decision: z.enum(['approve', 'decline']),
    },
    handler: async (args, { client }) => approveAction(client, args),
  },
  {
    name: 'create_agent',
    description:
      'Creates a new agent owned by you, shared with the KMH team unless shared is false (or your role cannot share). Optionally copies an existing agent first (from_agent), then applies the given fields. A new EmotiCopy brand agent is a copy of "KMH Template": the copy links the 69 shared playbook files (never re-upload them), keeps no Klaviyo/Stratos connection and leaves out any brand training file; add the brand\'s own training file with add_agent_file, fill the BRAND block in the instructions with update_agent, then run connect_brand. Returns the agent as stored, what knowledge was linked, and anything left out or dropped.',
    inputSchema: {
      name: z.string().min(1),
      ...editable,
      model: editable.model.describe(
        "A model spec name from list_models. Defaults to the default spec (or the copied agent's model).",
      ),
      skills: names('Skill names from list_skills.'),
      mcp_servers: names('MCP server names from list_mcp_servers.'),
      shared: z
        .boolean()
        .optional()
        .describe('Share with the KMH team. Default true; only roles that can share may set it.'),
      from_agent: z
        .string()
        .min(1)
        .optional()
        .describe('Copy this agent (id or exact name) first.'),
    },
    agentRef: (args) => args.name,
    handler: async (args, { client, playbook }) => createAgent(client, args, playbook),
  },
  {
    name: 'update_agent',
    description:
      'Changes an agent you can edit. Only the fields you pass change. Lists take a full replacement (skills, mcp_servers) or add_*/remove_*. Returns before and after for each changed field, plus anything dropped.',
    inputSchema: {
      agent,
      name: z.string().min(1).optional().describe('A new name.'),
      ...editable,
      instructions_edits: z
        .array(z.object({ find: z.string().min(1), replace: z.string() }))
        .optional()
        .describe(
          'Exact find-and-replace edits to the instructions, instead of resending them whole. Use this to fill the BRAND block of a new EmotiCopy agent, e.g. find "- Brand: <BRAND NAME>" replace "- Brand: Wipertech". Each find must appear exactly once; nothing changes unless all apply.',
        ),
      skills: names('Replace all skills with these names.'),
      add_skills: names('Skill names to add.'),
      remove_skills: names('Skill names to remove.'),
      mcp_servers: names('Replace all MCP servers with these.'),
      add_mcp_servers: names('MCP server names to add.'),
      remove_mcp_servers: names('MCP server names to remove.'),
      shared: z
        .boolean()
        .optional()
        .describe(
          'true: the KMH team can use it; false: only its owner and admins. Only roles that can share may set it.',
        ),
    },
    agentRef: byAgent,
    handler: async ({ agent: ref, ...input }, { client }) => updateAgent(client, ref, input),
  },
  {
    name: 'add_agent_file',
    description:
      'Adds a knowledge file to an agent you can edit. Send the content as text or as base64 (exactly one), at most 10 MB. URLs are not fetched.',
    inputSchema: {
      agent,
      filename: z.string().min(1),
      text: z.string().optional().describe('The file content as text.'),
      base64: z.string().optional().describe('The file content as standard, padded base64.'),
    },
    agentRef: byAgent,
    handler: async ({ agent: ref, ...file }, { client }) => addAgentFile(client, ref, file),
  },
  {
    name: 'remove_agent_file',
    description: 'Removes a knowledge file from an agent you can edit.',
    inputSchema: { agent, file: z.string().min(1).describe('The file id or exact filename.') },
    agentRef: byAgent,
    handler: async (args, { client }) => removeAgentFile(client, args.agent, args.file),
  },
  {
    name: 'share_agent',
    description:
      'Changes who can use an agent: shared true lets the whole KMH team use it; false limits it to its owner and admins.',
    inputSchema: { agent, shared: z.boolean() },
    agentRef: byAgent,
    handler: async (args, { client }) => shareAgent(client, args.agent, args.shared),
  },
  {
    name: 'onboard_brand',
    description:
      'Onboards a new brand in ONE call: copies KMH Template as "EmotiCopy | <brand>" (full EmotiCopy instructions + the 69 shared playbook files), adds the brand\'s training file, fills the BRAND block (brand, brand docs, archetype, market), sets crew and AM, connects the brand\'s Klaviyo and Stratos and attaches them, shares it with the team, then checks every part and returns ready: true or what is missing. Use this for a new brand instead of the separate tools. Safe to call again with the same inputs: it reuses what exists and finishes the rest. Admins only. The Stratos brand must already exist in Stratos. The Klaviyo key goes to the Klaviyo service only and is never stored or shown back.',
    inputSchema: {
      brand: z
        .string()
        .min(1)
        .describe('The brand name, e.g. "Wipertech". The agent is named "EmotiCopy | <brand>".'),
      training_text: z
        .string()
        .optional()
        .describe(
          "The brand's training file content as text (Markdown). Give this or training_base64.",
        ),
      training_base64: z
        .string()
        .optional()
        .describe('The training file as base64, for PDF or Word files.'),
      training_filename: z
        .string()
        .optional()
        .describe('Defaults to <brand>-training.md, e.g. wipertech-training.md.'),
      archetype: z
        .string()
        .min(1)
        .describe('The archetype from Stratos, e.g. "High AOV / Low Frequency".'),
      market: z
        .string()
        .min(1)
        .describe('Market and English variant, e.g. "Australian English (AU and NZ stores)".'),
      crew: z
        .string()
        .optional()
        .describe('The crew, e.g. "kaizen-crew-4". Becomes the agent category.'),
      am: z.string().optional().describe('The account manager, e.g. "Claire".'),
      klaviyo_private_key: z
        .string()
        .optional()
        .describe("The brand's Klaviyo private API key (pk_...)."),
      stratos_brand: z.string().optional().describe('The Stratos brand id or the brand page URL.'),
      slug: z
        .string()
        .optional()
        .describe('Only if server names should differ from the brand name, e.g. "8sheep".'),
    },
    agentRef: (args) => (args.brand ? `EmotiCopy | ${String(args.brand).trim()}` : undefined),
    handler: async (args, { client, brandDeps, playbook }) =>
      onboardBrand(client, args, { brand: brandDeps, playbook }),
  },
  {
    name: 'connect_brand',
    description:
      "Connects a brand's Klaviyo and/or Stratos to Libre: registers it with the KMH Klaviyo and Stratos services, creates the MCP servers klaviyo-<brand> (read-only Klaviyo data) and stratos-<brand> (draft campaigns), shares them with the KMH team, and attaches them to `agent` if given. Admins only. A server that already exists is left as it is. The Klaviyo key is sent to the Klaviyo service only; it is not stored in Libre or shown back. The Stratos brand must already exist in Stratos.",
    inputSchema: {
      brand: z
        .string()
        .min(1)
        .describe('The brand name, e.g. "Wipertech". The servers are named after it.'),
      slug: z
        .string()
        .optional()
        .describe('Only if the server names should differ from the brand name, e.g. "8sheep".'),
      klaviyo_private_key: z
        .string()
        .optional()
        .describe("The brand's Klaviyo private API key (pk_...). Needed for klaviyo-<brand>."),
      stratos_brand: z
        .string()
        .optional()
        .describe('The Stratos brand id or the brand page URL. Needed for stratos-<brand>.'),
      agent: agent.optional().describe('An agent to attach the servers to (its id or exact name).'),
    },
    agentRef: (args) => args.agent,
    handler: async (args, { client, brandDeps }) => connectBrand(client, args, brandDeps),
  },
  {
    name: 'disconnect_brand',
    description:
      "Removes a brand's klaviyo-<brand> and stratos-<brand> servers that connect_brand created, and detaches them from every agent that uses them. Admins only. Requires confirm equal to the brand's server name part (e.g. \"wipertech\"). Brands from Libre's original configuration can't be removed here. The brand's connection in the Klaviyo and Stratos services is kept.",
    inputSchema: {
      brand: z.string().min(1).describe('The brand name, as given to connect_brand.'),
      slug: z.string().optional().describe('Only if connect_brand was given a slug.'),
      confirm: z.string().describe('The server name part, e.g. "wipertech", to confirm.'),
    },
    handler: async (args, { brandDeps }) => disconnectBrand(args, brandDeps),
  },
  {
    name: 'delete_agent',
    description:
      "Permanently deletes the agent. This cannot be undone. Requires confirm_name equal to the agent's exact name.",
    inputSchema: {
      agent,
      confirm_name: z.string().describe("The agent's exact name, to confirm."),
    },
    agentRef: byAgent,
    handler: async (args, { client }) => deleteAgent(client, args.agent, args.confirm_name),
  },
];

module.exports = { TOOLS };
