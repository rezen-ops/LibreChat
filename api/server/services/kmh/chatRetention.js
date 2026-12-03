const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { RetentionMode } = require('librechat-data-provider');

/**
 * KMH: with `interface.retentionMode: all`, upstream stamps a chat's deletion
 * date once, when the chat is created, and never moves it. A chat in daily use
 * was deleted mid-conversation 30 days after it started (Sean's BioRoot,
 * 2026-12-03). KMH wants "30 days after the last use" instead.
 *
 * This job, every few minutes, finds non-temporary chats whose deadline is
 * earlier than `updatedAt + retention` and moves it to `updatedAt + retention`.
 * It also moves the chat's messages and attached files with it, since each
 * carries its own copy of the deadline and the TTL index / file sweep act on
 * those copies, not on the conversation. Deadlines only ever move later.
 *
 * A chat whose old deadline just passed but was used within the retention
 * window is rescued too, if the TTL monitor (every 60 s) has not reached it.
 *
 * Temporary chats keep upstream's fixed deadline. Raw collections are used on
 * purpose: this is a system job, and the tenant-isolation plugin would reject
 * unscoped model queries.
 */

const INTERVAL_MS = 5 * 60 * 1000;
/** Skip chats already within this of their target, so idle chats are not rewritten every run. */
const SLACK_MS = 60 * 60 * 1000;
const BATCH = 200;

function retentionMs(interfaceConfig) {
  const hours = interfaceConfig?.generalChatRetention ?? interfaceConfig?.temporaryChatRetention;
  return typeof hours === 'number' && hours > 0 ? hours * 60 * 60 * 1000 : null;
}

/**
 * One pass. Returns how many chats had their deadline moved.
 * @param {{ db: import("mongodb").Db, interfaceConfig?: object }} params
 */
async function refreshChatRetention({ db, interfaceConfig }) {
  if (interfaceConfig?.retentionMode !== RetentionMode.ALL) {
    return 0;
  }
  const ttl = retentionMs(interfaceConfig);
  if (ttl == null) {
    return 0;
  }

  const conversations = db.collection('conversations');
  const messages = db.collection('messages');
  const files = db.collection('files');

  const stale = await conversations
    .find(
      {
        isTemporary: { $ne: true },
        expiredAt: { $ne: null },
        updatedAt: { $ne: null },
        $expr: { $lt: ['$expiredAt', { $add: ['$updatedAt', ttl - SLACK_MS] }] },
      },
      { projection: { _id: 1, conversationId: 1, user: 1, updatedAt: 1, files: 1 } },
    )
    .limit(BATCH)
    .toArray();

  let moved = 0;
  for (const convo of stale) {
    const deadline = new Date(new Date(convo.updatedAt).getTime() + ttl);
    const later = { expiredAt: { $ne: null, $lt: deadline } };
    const scope = { conversationId: convo.conversationId, user: convo.user };
    await messages.updateMany({ ...scope, ...later }, { $set: { expiredAt: deadline } });
    const fileIds = (convo.files ?? []).filter((id) => typeof id === 'string');
    await files.updateMany(
      {
        user: mongoose.isValidObjectId(convo.user)
          ? { $in: [convo.user, new mongoose.Types.ObjectId(String(convo.user))] }
          : convo.user,
        $or: [{ conversationId: convo.conversationId }, { file_id: { $in: fileIds } }],
        ...later,
      },
      { $set: { expiredAt: deadline } },
    );
    // Conversation last: if a run dies midway, the chat is picked up again next time.
    const res = await conversations.updateOne(
      { _id: convo._id, ...later },
      { $set: { expiredAt: deadline } },
    );
    moved += res.modifiedCount;
  }
  return moved;
}

/** Starts the job; returns a stop function. */
function startChatRetentionRefresh({ loadAppConfig }) {
  let running = false;
  const run = async () => {
    if (running || mongoose.connection.readyState !== 1) {
      return;
    }
    running = true;
    try {
      const appConfig = await loadAppConfig({ baseOnly: true });
      let total = 0;
      let moved;
      do {
        moved = await refreshChatRetention({
          db: mongoose.connection.db,
          interfaceConfig: appConfig?.interfaceConfig,
        });
        total += moved;
      } while (moved === BATCH);
      if (total > 0) {
        logger.info(`[kmh-chat-retention] moved ${total} chat deadline(s) to last use + retention`);
      }
    } catch (err) {
      logger.error('[kmh-chat-retention] refresh failed', err);
    } finally {
      running = false;
    }
  };
  run();
  const timer = setInterval(run, INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = { refreshChatRetention, startChatRetentionRefresh, INTERVAL_MS };
