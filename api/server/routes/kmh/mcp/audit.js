const { logger } = require('@librechat/data-schemas');

/** 395 days, about 13 months. */
const RETENTION_SECONDS = 34128000;

/** Privacy: message text and file contents must never reach the audit log. */
const FORBIDDEN_KEYS = ['message', 'text', 'base64'];

/**
 * @param {{ collection: import('mongodb').Collection }} deps
 */
function createAudit({ collection }) {
  async function ensureIndexes() {
    await collection.createIndex({ at: 1 }, { expireAfterSeconds: RETENTION_SECONDS });
    await collection.createIndex({ userId: 1, at: -1 });
    await collection.createIndex({ tool: 1, at: -1 });
  }

  /** Never throws: an audit failure must not break a tool call. */
  async function record(row) {
    try {
      const doc = { ...row, at: row.at ?? new Date() };
      for (const key of FORBIDDEN_KEYS) {
        delete doc[key];
      }
      await collection.insertOne(doc);
    } catch (err) {
      logger.error('[kmh-mcp] audit write failed', err);
    }
  }

  return { ensureIndexes, record };
}

module.exports = { createAudit };
