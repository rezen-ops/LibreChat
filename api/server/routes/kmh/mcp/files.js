const crypto = require('crypto');
const mime = require('mime');
const { LibreError } = require('./libre');
const { ToolError, agentRef, assertToolsAllowed, forAgent, resolveAgent } = require('./agents');

/**
 * KMH: an agent's knowledge files (tool_resource 'file_search'), through
 * Libre's own file routes. The upload mirrors the web UI
 * (client/src/hooks/Files/useFileHandling.ts).
 */

const MAX_BYTES = 10 * 1024 * 1024;
const TOOL_RESOURCE = 'file_search';
// Flat character-class check (a grouped repeat overflows the regex stack on big input).
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const COMMON_EXTENSIONS = 'txt, md, csv, json, html, pdf, docx, xlsx, pptx';
const OCTET_STREAM = 'application/octet-stream';

/**
 * The agent's knowledge files. Libre lists files of every tool resource, so
 * keep the file_search ones; without EDIT /expanded is 403 and the list is
 * all there is.
 */
async function knowledgeFiles(client, agent) {
  const id = encodeURIComponent(agent.id);
  const rows = await client.json('GET', `/api/files/agent/${id}`);
  const files = Array.isArray(rows) ? rows : [];
  let full;
  try {
    full = await client.json('GET', `/api/agents/${id}/expanded`);
  } catch (err) {
    if (err instanceof LibreError && err.status === 403) {
      return files;
    }
    throw err;
  }
  assertToolsAllowed(full, agent);
  const ids = new Set(full?.tool_resources?.[TOOL_RESOURCE]?.file_ids ?? []);
  return files.filter((f) => ids.has(f.file_id));
}

async function listAgentFiles(client, ref) {
  const agent = await resolveAgent(client, ref);
  const files = await forAgent(agent, () => knowledgeFiles(client, agent));
  return {
    agent: agentRef(agent),
    files: files.map(({ file_id, filename, bytes }) => ({ file_id, filename, bytes })),
  };
}

/** Strictly decode base64, checking the size from the text before allocating. */
function decodeBase64(base64) {
  if (
    typeof base64 !== 'string' ||
    base64 === '' ||
    base64.length % 4 !== 0 ||
    !BASE64.test(base64)
  ) {
    throw new ToolError('bad_base64', 'base64 is not valid base64 (standard alphabet, padded).');
  }
  const padding = base64.length - base64.replace(/=+$/, '').length;
  if ((base64.length / 4) * 3 - padding > MAX_BYTES) {
    throw tooLarge();
  }
  return Buffer.from(base64, 'base64');
}

function tooLarge() {
  return new ToolError('file_too_large', 'File is larger than the 10 MB limit.');
}

/**
 * The MIME type Libre's upload check sees (it rejects application/octet-stream).
 * Text with an unknown extension is plain text; unknown binary is refused.
 */
function mimeTypeOf(filename, isText) {
  const type = mime.getType(filename);
  if (type && type !== OCTET_STREAM) {
    return type;
  }
  if (isText) {
    return 'text/plain';
  }
  throw new ToolError(
    'unsupported_file_type',
    `Can't tell the file type of "${filename}" from its extension. Use a supported extension, such as ${COMMON_EXTENSIONS}.`,
  );
}

async function addAgentFile(client, ref, { filename, text, base64 } = {}) {
  if (typeof filename !== 'string' || !filename.trim()) {
    throw new ToolError('bad_input', 'filename is required.');
  }
  if ((text === undefined) === (base64 === undefined)) {
    throw new ToolError('bad_input', 'Provide exactly one of text or base64.');
  }
  let bytes;
  if (base64 !== undefined) {
    bytes = decodeBase64(base64);
  } else {
    if (typeof text !== 'string') {
      throw new ToolError('bad_input', 'text must be a string.');
    }
    bytes = Buffer.from(text, 'utf8');
    if (bytes.length > MAX_BYTES) {
      throw tooLarge();
    }
  }
  const type = mimeTypeOf(filename, base64 === undefined);
  const agent = await resolveAgent(client, ref);
  return forAgent(agent, () => upload(client, agent, { filename, bytes, type }));
}

async function upload(client, agent, { filename, bytes, type }) {
  const fileId = crypto.randomUUID();
  const form = new FormData();
  form.append('endpoint', 'agents');
  form.append('file_id', fileId);
  form.append('agent_id', agent.id);
  form.append('tool_resource', TOOL_RESOURCE);
  form.append('file', new Blob([bytes], { type }), encodeURIComponent(filename));
  const res = await client.form('/api/files', form);
  return {
    agent: agentRef(agent),
    file_id: res?.file_id ?? fileId,
    filename: res?.filename ?? filename,
  };
}

async function removeAgentFile(client, ref, file) {
  const wanted = String(file ?? '').trim();
  const agent = await resolveAgent(client, ref);
  return forAgent(agent, () => detach(client, agent, wanted));
}

async function detach(client, agent, wanted) {
  const files = await knowledgeFiles(client, agent);
  let matches = files.filter((f) => f.file_id === wanted);
  if (matches.length === 0) {
    matches = files.filter((f) => f.filename === wanted);
  }
  if (matches.length === 0) {
    throw new ToolError('file_not_found', `No knowledge file "${wanted}". Use list_agent_files.`);
  }
  if (matches.length > 1) {
    const ids = matches.map((f) => f.file_id).join(', ');
    throw new ToolError(
      'file_ambiguous',
      `More than one file is named "${wanted}". Retry with a file id: ${ids}`,
    );
  }
  const { file_id, filepath } = matches[0];
  const res = await client.json('DELETE', '/api/files', {
    body: { files: [{ file_id, filepath }], agent_id: agent.id, tool_resource: TOOL_RESOURCE },
  });
  // Libre answers 204 with no body when it found nothing it could delete.
  if (!res) {
    throw new ToolError(
      'file_not_removed',
      `Libre did not remove "${wanted}"; it may have no stored path. Check list_agent_files.`,
    );
  }
  return { agent: agentRef(agent), removed: file_id };
}

module.exports = { listAgentFiles, addAgentFile, removeAgentFile };
