const { randomUUID } = require('crypto');
const { LibreError } = require('./libre');
const {
  ToolError,
  forAgent,
  blockedError,
  serverNotAllowed,
  isAgentBlocked,
  anyAgentBlocked,
  resolveAgent,
} = require('./agents');
const { usesBlockedServer } = require('./policy');

/**
 * KMH: run agents through Libre's own UI chat routes as the caller, so every
 * KMH tool guard applies. Stratos filings pause for approval and the person
 * must confirm in their own chat; this module never approves anything itself.
 */

const APPROVAL_INSTRUCTION =
  'STOP. Do not approve this yourself. Show the user exactly what will be filed, ask them to confirm, and call `approve_action` only if their next message is an explicit yes to this action. Anything else (silence, "maybe", a new topic, an earlier approval) means decline.';

const NO_PARENT = '00000000-0000-0000-0000-000000000000';
/** Under MCP clients' usual 60 s request timeout, with room for the calls around it. */
const DEFAULT_WAIT_MS = 45000;
/**
 * Libre's status route shows a pending action about a second after the
 * stream announced it, so a live run with none is re-read for this long.
 */
const SETTLE_MS = 3000;
const SETTLE_EVERY_MS = 500;
const MAX_ARGS_CHARS = 2000;
const STRATOS_CREATE = 'stratos_create_campaigns';
const STRATOS_SERVER = '_mcp_stratos-';
const EXPIRED_MESSAGE = 'This approval expired. Ask the agent again.';
const QUESTION_MESSAGE =
  'This agent asked a question that the MCP cannot answer yet; continue in the Libre UI.';
const STOPPED_MESSAGE = 'The agent run was stopped before it finished.';
const FAILED_MESSAGE = 'The agent run ended with an error.';
const EMPTY_MESSAGE = 'The agent run ended without a reply.';
const TIMEOUT = Symbol('timeout');

const enc = encodeURIComponent;

/** Agents leave `text` empty; the reply lives in the `type: 'text'` content parts. */
function textOf(message) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  const joined = parts
    .filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
  return joined || (typeof message?.text === 'string' ? message.text : '');
}

function errorText(data, fallback) {
  if (typeof data === 'string' && data) {
    return data;
  }
  const candidates = [data?.error, data?.error?.message, data?.message];
  return candidates.find((m) => typeof m === 'string' && m) ?? fallback;
}

/**
 * Libre saves a failed run as `type: 'error'` content parts and leaves the
 * message's own `error` flag false. Their joined text, or null when none.
 */
function errorPartText(message) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  const texts = parts
    .filter((p) => p?.type === 'error')
    .map((p) => errorText(p.error, FAILED_MESSAGE));
  return texts.length > 0 ? texts.join('\n') : null;
}

function parseArgs(args) {
  if (typeof args !== 'string') {
    return args ?? {};
  }
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

function truncatedJson(value) {
  const json = typeof value === 'string' ? value : JSON.stringify(value);
  return json.length > MAX_ARGS_CHARS ? `${json.slice(0, MAX_ARGS_CHARS)}… (truncated)` : json;
}

function stratosBrand(toolName) {
  const i = toolName.indexOf(STRATOS_SERVER);
  return i === -1 ? 'unknown brand' : toolName.slice(i + STRATOS_SERVER.length) || 'unknown brand';
}

/** Stratos schema: `campaigns[]` of `{ name, send_date, send_time? }`. */
function campaignLine(campaign) {
  const name = campaign?.name ?? campaign?.title ?? '(no name)';
  const date = campaign?.send_date ?? campaign?.date ?? campaign?.scheduled_at ?? '(no date)';
  const time = campaign?.send_time ? ` ${campaign.send_time}` : '';
  return `- ${name}, ${date}${time}`;
}

function summarizeRequest({ name = 'unknown tool', arguments: rawArgs }) {
  const args = parseArgs(rawArgs);
  if (!name.startsWith(STRATOS_CREATE)) {
    return `Run tool ${name} with arguments: ${truncatedJson(args)}`;
  }
  const brand = stratosBrand(name);
  const campaigns = args?.campaigns;
  if (!Array.isArray(campaigns)) {
    return `File to Stratos for brand "${brand}" (${name}) with arguments: ${truncatedJson(args)}`;
  }
  const count = `${campaigns.length} campaign${campaigns.length === 1 ? '' : 's'}`;
  const lines = campaigns.map(campaignLine).join('\n');
  return truncatedJson(`File ${count} to Stratos for brand "${brand}":\n${lines}`);
}

/** True when a paused action would run a tool of a blocked MCP server. */
function actionUsesBlockedServer(pendingAction) {
  const payload = pendingAction?.payload;
  const names = [
    ...(Array.isArray(payload?.action_requests) ? payload.action_requests : []).map((r) => r?.name),
    ...(Array.isArray(payload?.review_configs) ? payload.review_configs : []).map(
      (r) => r?.action_name,
    ),
  ];
  return usesBlockedServer(names);
}

/**
 * needs_approval for a tool approval; the out-of-scope question pause is an
 * error. A paused action on a blocked MCP server is refused outright.
 */
function approvalResult(conversationId, pendingAction) {
  if (actionUsesBlockedServer(pendingAction)) {
    throw serverNotAllowed();
  }
  const payload = pendingAction?.payload;
  if (payload?.type !== 'tool_approval') {
    return { status: 'error', error: QUESTION_MESSAGE, conversation_id: conversationId };
  }
  const requests = Array.isArray(payload.action_requests) ? payload.action_requests : [];
  const expires = Number.isFinite(pendingAction.expiresAt)
    ? new Date(pendingAction.expiresAt).toISOString()
    : null;
  return {
    status: 'needs_approval',
    conversation_id: conversationId,
    action: {
      action_id: pendingAction.actionId,
      summary: requests.map(summarizeRequest).join('\n\n'),
      tools: requests.map((r) => ({ name: r.name, arguments: parseArgs(r.arguments) })),
      expires_at: expires,
    },
  };
}

/** A 503 SERVER_NOT_READY means the run is still settling: report it as running. */
async function readStatus(client, conversationId) {
  try {
    return await client.json('GET', `/api/agents/chat/status/${enc(conversationId)}`);
  } catch (err) {
    if (err instanceof LibreError && err.status === 503) {
      return { active: true, status: 'running' };
    }
    throw err;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A live run that shows no pending action yet: it may be about to. */
const unsettled = (status) => Boolean(status?.active) && !status.pendingAction;

/**
 * The status, re-read while it is unsettled for up to `settleMs`, so a
 * pending action the stream already announced has time to show.
 */
async function settledStatus(client, conversationId, opts = {}) {
  const { settleMs = SETTLE_MS, settleEveryMs = SETTLE_EVERY_MS } = opts;
  let status = await readStatus(client, conversationId);
  for (let waited = 0; unsettled(status) && waited < settleMs; waited += settleEveryMs) {
    await sleep(settleEveryMs);
    status = await readStatus(client, conversationId);
  }
  return status;
}

/** Every conversation's not-found answer; a blocked agent's gets exactly the same one. */
const conversationNotFound = (conversationId) =>
  new ToolError('conversation_not_found', `No conversation ${conversationId} that you can access.`);

async function readMessages(client, conversationId) {
  const messages = await client.json('GET', `/api/messages/${enc(conversationId)}`);
  if (!Array.isArray(messages) || messages.length === 0) {
    throw conversationNotFound(conversationId);
  }
  return messages;
}

/** The finished turn's reply: the last message, unless the user wrote it. */
function replyResult(conversationId, messages) {
  const last = messages[messages.length - 1];
  if (!last || last.isCreatedByUser) {
    return {
      status: 'error',
      conversation_id: conversationId,
      error: 'No reply was saved for the last message.',
    };
  }
  const reply = textOf(last);
  const failure = errorPartText(last);
  if (failure) {
    return {
      status: 'error',
      conversation_id: conversationId,
      error: failure,
      ...(reply ? { reply } : {}),
    };
  }
  if (last.error) {
    return { status: 'error', conversation_id: conversationId, error: reply || FAILED_MESSAGE };
  }
  // Same rule as the final frame: a saved reply with no text did not answer.
  if (!reply) {
    return { status: 'error', conversation_id: conversationId, error: EMPTY_MESSAGE };
  }
  return { status: 'done', conversation_id: conversationId, reply };
}

async function replyFromMessages(client, conversationId) {
  return replyResult(conversationId, await readMessages(client, conversationId));
}

/** Agent ids a message names: its model on the agents endpoint, agent_id fields, content parts. */
function messageAgentIds(message) {
  const ids = [
    message?.model,
    message?.agent_id,
    message?.metadata?.agent_id,
    ...(Array.isArray(message?.content) ? message.content : []).flatMap((p) => [
      p?.agentId,
      p?.agent_id,
    ]),
  ];
  return ids.filter((id) => typeof id === 'string' && id.startsWith('agent_'));
}

/**
 * Every tool that takes a conversation_id comes through here before reading
 * or running it. The conversation must have a known agent (any failed or
 * empty lookup is conversation_not_found: fail closed), and neither that
 * agent nor any agent its messages came from may use a blocked MCP server
 * (policy.js); a blocked one answers exactly like a missing conversation.
 * @returns {Promise<{ agentId: string, messages: object[] }>}
 */
async function assertConversationAllowed(client, conversationId) {
  let convo;
  try {
    convo = await client.json('GET', `/api/convos/${enc(conversationId)}`);
  } catch (err) {
    if (err instanceof LibreError) {
      throw conversationNotFound(conversationId);
    }
    throw err;
  }
  const agentId = convo?.agent_id;
  if (typeof agentId !== 'string' || !agentId) {
    throw conversationNotFound(conversationId);
  }
  if (await isAgentBlocked(client, agentId)) {
    throw blockedError(conversationNotFound(conversationId));
  }
  let messages;
  try {
    messages = await client.json('GET', `/api/messages/${enc(conversationId)}`);
  } catch (err) {
    if (err instanceof LibreError) {
      throw conversationNotFound(conversationId);
    }
    throw err;
  }
  messages = Array.isArray(messages) ? messages : [];
  const others = [...new Set(messages.flatMap(messageAgentIds))].filter((id) => id !== agentId);
  if (others.length > 0 && (await anyAgentBlocked(client, others))) {
    throw blockedError(conversationNotFound(conversationId));
  }
  return { agentId, messages };
}

/**
 * Read a run's SSE stream until it is final, aborted, failed, paused on a new
 * action, or `waitMs` passes. Leaving the stream does not stop the run.
 */
async function followStream(client, path, conversationId, { waitMs, decidedActionId }) {
  const usage = { inputTokens: 0, outputTokens: 0 };
  let sawUsage = false;
  const withUsage = (result) => (sawUsage ? { ...result, usage } : result);

  async function onPayload(data) {
    if (data?.event === 'on_token_usage') {
      usage.inputTokens += Number(data.data?.input_tokens) || 0;
      usage.outputTokens += Number(data.data?.output_tokens) || 0;
      sawUsage = true;
      return null;
    }
    if (data?.event === 'on_pending_action') {
      const action = data.data;
      return action?.actionId === decidedActionId ? null : approvalResult(conversationId, action);
    }
    if (data?.sync) {
      for (const event of data.pendingEvents ?? []) {
        const result = await onPayload(event);
        if (result) {
          return result;
        }
      }
      const action = data.resumeState?.pendingAction;
      return action && action.actionId !== decidedActionId
        ? approvalResult(conversationId, action)
        : null;
    }
    if (!data?.final) {
      return null;
    }
    if (data.reconcile) {
      return replyFromMessages(client, conversationId);
    }
    const reply = textOf(data.responseMessage);
    const partial = reply ? { reply } : {};
    if (data.aborted) {
      return {
        status: 'error',
        conversation_id: conversationId,
        error: STOPPED_MESSAGE,
        ...partial,
      };
    }
    const failure = errorPartText(data.responseMessage);
    if (failure || data.error) {
      return {
        status: 'error',
        conversation_id: conversationId,
        error: failure ?? errorText(data, FAILED_MESSAGE),
        ...partial,
      };
    }
    // A finished run with no text at all did not answer: never report it as done.
    if (!reply) {
      return { status: 'error', conversation_id: conversationId, error: EMPTY_MESSAGE };
    }
    return { status: 'done', conversation_id: conversationId, reply };
  }

  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), waitMs);
  });
  const frames = client.stream(path, { signal: controller.signal })[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = frames.next();
      next.catch(() => {});
      const step = await Promise.race([next, timeout]);
      if (step === TIMEOUT) {
        return withUsage({ status: 'running', conversation_id: conversationId });
      }
      if (step.done) {
        return withUsage(await snapshot(client, { conversation_id: conversationId }));
      }
      const { event, data } = step.value;
      if (event === 'error') {
        return withUsage({
          status: 'error',
          conversation_id: conversationId,
          error: errorText(data, FAILED_MESSAGE),
        });
      }
      const result = await onPayload(data);
      if (result) {
        return withUsage(result);
      }
    }
  } catch (err) {
    // 404: the job already finished and was deleted, so the reply is saved.
    if (err instanceof LibreError && err.status === 404) {
      return withUsage(await replyFromMessages(client, conversationId));
    }
    throw err;
  } finally {
    clearTimeout(timer);
    controller.abort();
    frames.return?.().catch(() => {});
  }
}

function busyError(conversationId, status) {
  if (status.status === 'requires_action') {
    return new ToolError(
      'conversation_busy',
      `Conversation ${conversationId}: this conversation is still running; use get_reply to see the approval it is waiting for, and approve_action only once the user has explicitly answered it.`,
    );
  }
  return new ToolError(
    'conversation_busy',
    `Conversation ${conversationId}: this conversation is still running; use get_reply to read the reply when it is done.`,
  );
}

/** { id, name } for an agent id; the name is null when the caller can't read it. */
async function agentById(client, agentId) {
  try {
    const agent = await resolveAgent(client, agentId);
    return { id: agent.id, name: agent.name ?? null };
  } catch (err) {
    if (err instanceof ToolError) {
      return { id: agentId, name: null };
    }
    throw err;
  }
}

/** The agent that answers: on a continued conversation it is the conversation's own. */
async function answeringAgent(client, agentId, resolved) {
  if (!agentId || agentId === resolved.id) {
    return { id: resolved.id, name: resolved.name ?? null };
  }
  return agentById(client, agentId);
}

/**
 * Adds the conversation's agent to a result when it is known. It is only a
 * label: a failed lookup keeps the id alone, never failing the result.
 */
async function withAgent(client, agentId, result) {
  if (!agentId) {
    return result;
  }
  try {
    return { ...result, agent: await agentById(client, agentId) };
  } catch (err) {
    if (err instanceof LibreError) {
      return { ...result, agent: { id: agentId, name: null } };
    }
    throw err;
  }
}

/**
 * @param {{ agent: string, message: string, conversation_id?: string }} args
 * @param {{ waitMs?: number }} [opts]
 */
async function askAgent(client, { agent, message, conversation_id } = {}, opts = {}) {
  const { waitMs = DEFAULT_WAIT_MS } = opts;
  let parentMessageId = NO_PARENT;
  let agentId;
  if (conversation_id) {
    const status = await readStatus(client, conversation_id);
    const allowed = await assertConversationAllowed(client, conversation_id);
    agentId = allowed.agentId;
    if (status?.active) {
      throw busyError(conversation_id, status);
    }
    const { messages } = allowed;
    if (messages.length === 0) {
      throw conversationNotFound(conversation_id);
    }
    const lastReply = [...messages].reverse().find((m) => !m.isCreatedByUser);
    parentMessageId = (lastReply ?? messages[messages.length - 1]).messageId;
  }
  const resolved = await resolveAgent(client, agent);
  // A later error (start POST, stream) carries the answering agent for the audit.
  return forAgent(resolved, async () => {
    const answering = await answeringAgent(client, agentId, resolved);
    return forAgent(answering, () =>
      startRun(client, {
        message,
        conversation_id,
        parentMessageId,
        agentId,
        resolved,
        answering,
        waitMs,
      }),
    );
  });
}

async function startRun(
  client,
  { message, conversation_id, parentMessageId, agentId, resolved, answering, waitMs },
) {
  // Belt and braces: re-check the agent about to run right before starting it.
  const runs = agentId ?? resolved.id;
  if (await isAgentBlocked(client, runs)) {
    throw blockedError(
      conversation_id
        ? conversationNotFound(conversation_id)
        : new ToolError('agent_not_found', `No agent with id ${runs} that you can access.`),
    );
  }
  const started = await client.json('POST', '/api/agents/chat/agents', {
    body: {
      text: message,
      endpoint: 'agents',
      agent_id: agentId ?? resolved.id,
      ...(conversation_id ? { conversationId: conversation_id } : {}),
      parentMessageId,
      clientRequestId: `kmh-mcp:${randomUUID()}`,
      generationProtocolVersion: 2,
      isContinued: false,
      isRegenerate: false,
    },
  });
  const streamId = started?.streamId ?? started?.conversationId;
  const conversationId = started?.conversationId ?? streamId;
  const createdAt =
    started?.generationCreatedAt != null
      ? `generationCreatedAt=${started.generationCreatedAt}&`
      : '';
  const result = await followStream(
    client,
    `/api/agents/chat/stream/${enc(streamId)}?${createdAt}generationProtocolVersion=2`,
    conversationId,
    { waitMs },
  );
  return { ...result, agent: answering };
}

/** A snapshot of where a conversation's latest run stands. */
async function snapshot(client, { conversation_id } = {}, known) {
  const status = known ?? (await readStatus(client, conversation_id));
  if (status?.active) {
    if (status.status === 'requires_action' && status.pendingAction) {
      return approvalResult(conversation_id, status.pendingAction);
    }
    return { status: 'running', conversation_id };
  }
  const messages = await readMessages(client, conversation_id);
  if (status?.status === 'error' || status?.status === 'aborted') {
    const last = messages[messages.length - 1];
    const saved = last && !last.isCreatedByUser ? last : null;
    const reply = saved ? textOf(saved) : '';
    return {
      status: 'error',
      conversation_id,
      error:
        status.status === 'aborted' ? STOPPED_MESSAGE : (errorPartText(saved) ?? FAILED_MESSAGE),
      ...(reply ? { reply } : {}),
    };
  }
  return replyResult(conversation_id, messages);
}

/**
 * The get_reply tool: the snapshot, naming the conversation's agent when
 * known. A running status is re-read briefly first, so get_reply straight
 * after needs_approval sees the approval instead of running.
 * @param {{ settleMs?: number, settleEveryMs?: number }} [opts]
 */
async function getReply(client, args = {}, opts = {}) {
  const { agentId } = await assertConversationAllowed(client, args.conversation_id);
  const status = await settledStatus(client, args.conversation_id, opts);
  const result = await snapshot(client, args, status);
  return withAgent(client, agentId, result);
}

/**
 * Pass on the person's explicit decision for a paused action. Only the caller,
 * relaying the person's own yes or no, ever reaches this. Only the exact
 * action_id is ever decided: a live run showing no action yet is re-read
 * briefly; a different action, no run, or still none is action_expired.
 * @param {{ conversation_id: string, action_id: string, decision: 'approve'|'decline' }} args
 * @param {{ waitMs?: number, settleMs?: number, settleEveryMs?: number }} [opts]
 */
async function approveAction(client, { conversation_id, action_id, decision } = {}, opts = {}) {
  const { waitMs = DEFAULT_WAIT_MS } = opts;
  const begun = Date.now();
  if (decision !== 'approve' && decision !== 'decline') {
    throw new ToolError('invalid_decision', 'decision must be "approve" or "decline".');
  }
  const { agentId } = await assertConversationAllowed(client, conversation_id);
  const status = await settledStatus(client, conversation_id, opts);
  const action = status?.active ? status.pendingAction : null;
  if (!action || action.actionId !== action_id) {
    throw new ToolError('action_expired', EXPIRED_MESSAGE);
  }
  // Neither approve nor decline is ever sent for a blocked server's tool.
  if (actionUsesBlockedServer(action)) {
    throw serverNotAllowed();
  }
  if (action.payload?.type !== 'tool_approval') {
    return approvalResult(conversation_id, action);
  }
  const { action_requests = [], review_configs = [] } = action.payload;
  const toolCallIds = [
    ...new Set([...action_requests, ...review_configs].map((r) => r?.tool_call_id).filter(Boolean)),
  ];
  const verdict = decision === 'approve' ? 'approve' : 'reject';
  try {
    await client.json('POST', '/api/agents/chat/resume', {
      body: {
        conversationId: conversation_id,
        actionId: action_id,
        endpoint: 'agents',
        agent_id: agentId,
        decisions: toolCallIds.map((id) => ({ tool_call_id: id, decision: verdict })),
      },
    });
  } catch (err) {
    if (err instanceof LibreError && (err.status === 404 || err.status === 409)) {
      throw new ToolError('action_expired', EXPIRED_MESSAGE);
    }
    throw err;
  }
  const result = await followStream(
    client,
    `/api/agents/chat/stream/${enc(conversation_id)}?resume=true&generationProtocolVersion=2`,
    conversation_id,
    // The settle window and resume POST already spent part of the caller's wait.
    { waitMs: Math.max(0, waitMs - (Date.now() - begun)), decidedActionId: action_id },
  );
  return withAgent(client, agentId, result);
}

module.exports = { askAgent, getReply, approveAction, APPROVAL_INSTRUCTION };
