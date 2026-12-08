const { ToolError, listMcpServers, updateAgent } = require('./agents');
const { isBlockedServer } = require('./policy');

/**
 * KMH: connect a brand's Klaviyo and Stratos MCP servers from the team MCP.
 *
 * Each brand gets the same pair the YAML fleet has (libre-kmh
 * scripts/generate-config.mjs): `klaviyo-<slug>` (read-only Klaviyo data) and
 * `stratos-<slug>` (write-capable: draft campaigns). The token for each comes
 * from that service's admin API (kmh-klaviyo-mcp / kmh-stratos-mcp, both
 * `/admin/api` with X-Admin-Key); the server is created in Libre's database as
 * the caller, then shared with the whole team (USER role) and ADMIN.
 *
 * Servers are created in-process through the registry rather than over
 * POST /api/mcp/servers: that route strips serverInstructions and timeouts,
 * and the Stratos "never file without a plain-words ask" instruction must
 * reach the agent. Who may call this is the MCP's own power check (ADMIN).
 *
 * The Klaviyo key passes through to kmh-klaviyo-mcp and is never stored here,
 * returned, or written to the audit row.
 */

const DEFAULT_KLAVIYO_URL = 'https://kmh-klaviyo-mcp-production.up.railway.app/mcp';
const DEFAULT_STRATOS_URL = 'https://kmh-stratos-mcp-production.up.railway.app/mcp';
const ADMIN_TIMEOUT_MS = 30_000;

/** Same as generate-config.mjs, so names match the YAML fleet. */
const slugify = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

/** Libre's title rule: alphanumeric start, then letters, digits, space, hyphen, apostrophe. */
const safeName = (s) => {
  const t = String(s ?? '')
    .replace(/[^A-Za-z0-9 '-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /^[A-Za-z0-9]/.test(t) ? t : `Client ${t}`;
};

const klaviyoInstructions = (
  name,
) => `This connection is locked to ${name}. Never pass a brand name —
the token already selects the account and any brand argument is ignored.
Read-only: you cannot send, schedule, edit or delete.
Timeframes are fixed: last_7_days, last_30_days, last_90_days, last_365_days.
`;

const stratosInstructions = (
  name,
) => `This connection is locked to ${name}. Never pass a brand name —
the token already selects the brand and any brand argument is ignored.

NEVER call stratos_create_campaigns unless the person has asked for it in
that message, in plain words — "push this to Stratos", "send those three
across". Producing a calendar is NOT permission to file it: a calendar is
finished when it is written in the chat for them to read. Asking you for
a calendar, approving its content, saying it looks good, or asking you to
fix a line are all still the first step. If you are unsure whether you
were asked to push, you were not. Write the calendar and ask.

When they do ask, file only the campaigns they named. "Push it" after a
single calendar means that calendar; anything less specific, confirm which
campaigns before writing.

Reading is always allowed: call stratos_list_brands to confirm the brand
and stratos_list_campaigns for the target window before filing anything,
so you never double-book a date.

stratos_create_campaigns only creates DRAFTS for the team to review. It
cannot send, schedule, approve, edit or delete. Batch a whole month in one
call (max 100). Duplicates (same name + same send_date) are rejected, so
retrying after an error is safe. Dates are YYYY-MM-DD, times HH:MM 24h.
`;

function serviceConfig(env) {
  const klaviyoUrl = env.KMH_KLAVIYO_MCP_URL || DEFAULT_KLAVIYO_URL;
  const stratosUrl = env.KMH_STRATOS_MCP_URL || DEFAULT_STRATOS_URL;
  return {
    klaviyo: {
      mcpUrl: klaviyoUrl,
      admin: new URL(klaviyoUrl).origin,
      key: env.KMH_KLAVIYO_ADMIN_KEY,
    },
    stratos: {
      mcpUrl: stratosUrl,
      admin: new URL(stratosUrl).origin,
      key: env.KMH_STRATOS_ADMIN_KEY,
    },
  };
}

/** One admin-API call; throws a ToolError with the service's own message. */
async function adminCall(fetchImpl, service, label, method, path, body) {
  if (!service.key) {
    throw new ToolError(
      'not_configured',
      `The ${label} admin key is not set on Libre, so brands can't be connected yet. Ask Stan.`,
    );
  }
  let res;
  try {
    res = await fetchImpl(`${service.admin}/admin/api${path}`, {
      method,
      headers: { 'X-Admin-Key': service.key, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ToolError(
      'service_unreachable',
      `Couldn't reach the ${label} service: ${err.message}`,
    );
  }
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/** Klaviyo token for this brand: a new client, or the one already registered under that name. */
async function klaviyoToken(deps, service, brand, apiKey) {
  if (typeof apiKey !== 'string' || !apiKey.trim().startsWith('pk_')) {
    throw new ToolError(
      'bad_klaviyo_key',
      "klaviyo_private_key must be the brand's Klaviyo private API key (starts with pk_).",
    );
  }
  const created = await adminCall(deps.fetch, service, 'Klaviyo', 'POST', '/clients', {
    name: brand,
    api_key: apiKey.trim(),
  });
  if (created.status === 201 && created.data?.token) {
    return {
      token: created.data.token,
      account: created.data.klaviyo_account ?? null,
      reused: false,
    };
  }
  if (created.status === 409 && created.data?.id) {
    const list = await adminCall(deps.fetch, service, 'Klaviyo', 'GET', '/clients');
    const row = (list.data?.clients ?? []).find((c) => c.id === created.data.id);
    if (row?.token) {
      return { token: row.token, account: null, reused: true };
    }
  }
  throw new ToolError(
    created.data?.error || `klaviyo_${created.status}`,
    created.data?.message || `The Klaviyo service answered ${created.status}.`,
  );
}

/** Stratos token for this brand (provisioned now, or already provisioned). */
async function stratosToken(deps, service, input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new ToolError(
      'bad_stratos_brand',
      'stratos_brand must be the Stratos brand id or its page URL.',
    );
  }
  const out = await adminCall(deps.fetch, service, 'Stratos', 'POST', '/brands', {
    brand_ids: [input.trim()],
  });
  const result = out.data?.results?.[0];
  if (out.status !== 200 || !result || result.status === 'failed') {
    throw new ToolError(
      result?.code || out.data?.error || `stratos_${out.status}`,
      result?.error || out.data?.message || `The Stratos service answered ${out.status}.`,
    );
  }
  const list = await adminCall(deps.fetch, service, 'Stratos', 'GET', '/brands');
  const uuid =
    result.id ??
    (input.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) ?? [])[0];
  const row = (list.data?.brands ?? []).find((b) => b.id === uuid);
  if (!row?.token) {
    throw new ToolError(
      'stratos_token_missing',
      'Stratos provisioned the brand but returned no token.',
    );
  }
  return { token: row.token, name: row.name, reused: result.status === 'skipped' };
}

/** Creates the Libre server and shares it with the team and admins. */
async function createServer(deps, { name, config }) {
  const result = await deps.addServer(config);
  if (result.serverName !== name) {
    throw new ToolError(
      'name_taken',
      `Libre named the server "${result.serverName}" instead of "${name}" (the name is taken). Ask Stan.`,
    );
  }
  await deps.shareWithTeam(result.config?.dbId ?? result.dbId);
  return result.serverName;
}

/**
 * @param {object} client loopback client (caller's permissions)
 * @param {object} input tool arguments
 * @param {object} deps { fetch, env, addServer(config) -> {serverName, config}, shareWithTeam(dbId) }
 */
async function connectBrand(client, input, deps) {
  const brand = safeName(input.brand);
  const slug = slugify(input.slug || input.brand);
  if (!slug || !String(input.brand ?? '').trim()) {
    throw new ToolError('bad_brand', 'brand is required.');
  }
  if (isBlockedServer(slug) || isBlockedServer(`klaviyo-${slug}`)) {
    throw new ToolError('not_allowed', "That name can't be used through the team MCP.");
  }
  if (!input.klaviyo_private_key && !input.stratos_brand) {
    throw new ToolError('nothing_to_do', 'Give klaviyo_private_key, stratos_brand, or both.');
  }

  const services = serviceConfig(deps.env);
  const existing = new Set((await listMcpServers(client)).map((s) => s.name));
  const out = { brand, slug };

  if (input.klaviyo_private_key) {
    const name = `klaviyo-${slug}`;
    if (existing.has(name)) {
      out.klaviyo = { server: name, status: 'already_existed' };
    } else {
      const k = await klaviyoToken(deps, services.klaviyo, brand, input.klaviyo_private_key);
      await createServer(deps, {
        name,
        config: {
          type: 'streamable-http',
          title: name,
          description: `Live Klaviyo data for ${brand}. Read-only.`,
          url: services.klaviyo.mcpUrl,
          headers: { Authorization: `Bearer ${k.token}` },
          serverInstructions: klaviyoInstructions(brand),
          timeout: 60000,
          initTimeout: 15000,
          startup: false,
          chatMenu: false,
        },
      });
      out.klaviyo = {
        server: name,
        status: 'created',
        ...(k.account ? { klaviyo_account: k.account } : {}),
        ...(k.reused
          ? { note: 'The Klaviyo service already had this brand; reused its connection.' }
          : {}),
      };
    }
  }

  if (input.stratos_brand) {
    const name = `stratos-${slug}`;
    if (existing.has(name)) {
      out.stratos = { server: name, status: 'already_existed' };
    } else {
      const s = await stratosToken(deps, services.stratos, input.stratos_brand);
      const planner = safeName(s.name || brand);
      await createServer(deps, {
        name,
        config: {
          type: 'streamable-http',
          title: name,
          description: `Stratos campaign planner for ${planner}. Creates DRAFT campaigns only.`,
          url: services.stratos.mcpUrl,
          headers: { Authorization: `Bearer ${s.token}` },
          serverInstructions: stratosInstructions(planner),
          timeout: 60000,
          initTimeout: 15000,
          startup: false,
          chatMenu: false,
        },
      });
      out.stratos = { server: name, status: 'created', stratos_brand: planner };
    }
  }

  if (input.agent) {
    const servers = [out.klaviyo?.server, out.stratos?.server].filter(Boolean);
    out.agent = await updateAgent(client, input.agent, { add_mcp_servers: servers });
  }
  return out;
}

/**
 * Removes a brand's klaviyo-<slug> / stratos-<slug> servers that connect_brand
 * created (database servers), after detaching them from every agent. Servers
 * from librechat.yaml (the original fleet) are refused: they are config, not
 * something the MCP may delete. The brand's tokens in the Klaviyo and Stratos
 * services are left alone (other connections may share them).
 *
 * @param {object} input { brand, slug?, confirm }
 * @param {object} deps { findServer(name) -> {dbId}|null, detachFromAgents(name) -> string[], removeServer(name) }
 */
async function disconnectBrand(input, deps) {
  const slug = slugify(input.slug || input.brand);
  if (!slug) {
    throw new ToolError('bad_brand', 'brand is required.');
  }
  if (input.confirm !== slug) {
    throw new ToolError(
      'confirm_mismatch',
      `This removes klaviyo-${slug} and stratos-${slug} from Libre and from every agent using them. Repeat with confirm set to exactly "${slug}".`,
    );
  }
  const out = { slug, removed: [], detached_from: [], not_found: [] };
  for (const name of [`klaviyo-${slug}`, `stratos-${slug}`]) {
    const server = await deps.findServer(name);
    if (!server) {
      out.not_found.push(name);
      continue;
    }
    if (!server.dbId) {
      throw new ToolError(
        'not_removable',
        `${name} is part of Libre's configuration (the original brand fleet), not something connect_brand made. Ask Stan.`,
      );
    }
    const agents = await deps.detachFromAgents(name);
    await deps.removeServer(name);
    out.removed.push(name);
    out.detached_from.push(...agents.filter((a) => !out.detached_from.includes(a)));
  }
  if (out.removed.length === 0) {
    throw new ToolError('not_found', `There is no klaviyo-${slug} or stratos-${slug} to remove.`);
  }
  return out;
}

module.exports = { connectBrand, disconnectBrand, slugify, serviceConfig };
