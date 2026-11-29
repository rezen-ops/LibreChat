/**
 * KMH: the remote chat routes run agents without the KMH tool-approval guards.
 * Block them; the team MCP (/mcp) is the supported way in.
 */
function blockRemoteChat(req, res, next) {
  if (req.method !== 'POST') {
    return next();
  }
  // Express routing is case-insensitive and ignores trailing slashes; match the same way.
  if (/^\/v1\/(chat\/completions|responses)(\/|$)/i.test(req.path)) {
    return res.status(403).json({
      error: {
        code: 'remote_chat_disabled',
        message: 'Disabled on KMH: use the team MCP (/mcp).',
      },
    });
  }
  return next();
}

module.exports = blockRemoteChat;
