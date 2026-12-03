const { MongoClient, ObjectId } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { refreshChatRetention, refreshChatFileRetention } = require('../chatRetention');

const DAY = 24 * 60 * 60 * 1000;
const HOURS_30D = 720;
const ALL = { retentionMode: 'all', temporaryChatRetention: HOURS_30D };
const NOW = new Date();
const at = (days) => new Date(NOW.getTime() + days * DAY);

let server;
let client;
let db;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  client = await MongoClient.connect(server.getUri());
  db = client.db('kmh_retention_test');
});

afterAll(async () => {
  await client?.close();
  await server?.stop();
});

beforeEach(async () => {
  delete process.env.KMH_CHAT_FILE_RETENTION_HOURS;
  await db.dropDatabase();
});

const uid = new ObjectId();
const user = String(uid);

/**
 * A chat with two messages; message 1 carries `<id>-img` (the usual link) and
 * the conversation's own `files` lists `<id>-doc`. Agent knowledge file
 * `<id>-kb` has no deadline.
 */
async function seed({ id = 'c1', created = -29, updated = -1, expires, temporary = false } = {}) {
  const expiredAt = expires ?? at(created + 30);
  await db.collection('conversations').insertOne({
    conversationId: id,
    user,
    createdAt: at(created),
    updatedAt: at(updated),
    expiredAt,
    isTemporary: temporary,
    files: [`${id}-doc`],
  });
  await db.collection('messages').insertMany([
    {
      messageId: `${id}-m1`,
      conversationId: id,
      user,
      expiredAt,
      files: [{ file_id: `${id}-img` }],
    },
    { messageId: `${id}-m2`, conversationId: id, user, expiredAt },
  ]);
  await db.collection('files').insertMany([
    { file_id: `${id}-img`, user: uid, expiredAt },
    { file_id: `${id}-doc`, user: uid, expiredAt },
    { file_id: `${id}-kb`, user: uid, expiredAt: null },
  ]);
  return expiredAt;
}

const deadline = async (coll, filter) => (await db.collection(coll).findOne(filter)).expiredAt;

describe('refreshChatRetention', () => {
  it('moves a chat used yesterday to 30 days after that use, with its messages', async () => {
    await seed({ created: -29, updated: -1 });
    const moved = await refreshChatRetention({ db, interfaceConfig: ALL });
    expect(moved).toBe(1);
    const want = at(29);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(want);
    const msgs = await db.collection('messages').find({ conversationId: 'c1' }).toArray();
    expect(msgs.map((m) => m.expiredAt)).toEqual([want, want]);
  });

  it('leaves a chat nobody has touched since it was created', async () => {
    const original = await seed({ created: -10, updated: -10 });
    expect(await refreshChatRetention({ db, interfaceConfig: ALL })).toBe(0);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(original);
  });

  it('never moves a deadline earlier', async () => {
    const far = at(300);
    await seed({ created: -29, updated: -1, expires: far });
    expect(await refreshChatRetention({ db, interfaceConfig: ALL })).toBe(0);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(far);
    expect(await deadline('messages', { messageId: 'c1-m1' })).toEqual(far);
  });

  it('keeps the fixed deadline of a temporary chat', async () => {
    const original = await seed({ created: -29, updated: -1, temporary: true });
    expect(await refreshChatRetention({ db, interfaceConfig: ALL })).toBe(0);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(original);
  });

  it('rescues a recently used chat whose old deadline just passed', async () => {
    await seed({ created: -30, updated: -2, expires: at(-0.001) });
    expect(await refreshChatRetention({ db, interfaceConfig: ALL })).toBe(1);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(at(28));
  });

  it("does not touch another chat's messages", async () => {
    await seed({ id: 'c1', created: -29, updated: -1 });
    const other = await seed({ id: 'c2', created: -10, updated: -10 });
    await refreshChatRetention({ db, interfaceConfig: ALL });
    expect(await deadline('messages', { messageId: 'c2-m1' })).toEqual(other);
  });

  it('does nothing unless retentionMode is all', async () => {
    const original = await seed({ created: -29, updated: -1 });
    const off = { retentionMode: 'temporary', temporaryChatRetention: HOURS_30D };
    expect(await refreshChatRetention({ db, interfaceConfig: off })).toBe(0);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(original);
  });

  it('uses generalChatRetention when it is set', async () => {
    await seed({ created: -29, updated: -1 });
    const cfg = { ...ALL, generalChatRetention: 24 * 90 };
    await refreshChatRetention({ db, interfaceConfig: cfg });
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(at(89));
  });
});

describe('refreshChatFileRetention', () => {
  it('gives chat files 14 days after the last use, linked by messages or by the chat', async () => {
    await seed({ created: -29, updated: -1 });
    expect(await refreshChatFileRetention({ db, interfaceConfig: ALL })).toBe(2);
    expect(await deadline('files', { file_id: 'c1-img' })).toEqual(at(13));
    expect(await deadline('files', { file_id: 'c1-doc' })).toEqual(at(13));
  });

  it('moves files of a chat unused for 20 days into the past, so the sweep deletes them', async () => {
    await seed({ created: -25, updated: -20 });
    await refreshChatFileRetention({ db, interfaceConfig: ALL });
    expect((await deadline('files', { file_id: 'c1-img' })).getTime()).toBeLessThan(Date.now());
  });

  it('extends files again when the chat is used later', async () => {
    await seed({ created: -29, updated: -10 });
    await refreshChatFileRetention({ db, interfaceConfig: ALL });
    expect(await deadline('files', { file_id: 'c1-img' })).toEqual(at(4));
    await db
      .collection('conversations')
      .updateOne({ conversationId: 'c1' }, { $set: { updatedAt: NOW } });
    await refreshChatFileRetention({ db, interfaceConfig: ALL });
    expect(await deadline('files', { file_id: 'c1-img' })).toEqual(at(14));
  });

  it('never gives agent knowledge files a deadline', async () => {
    await seed({ created: -29, updated: -1 });
    await db
      .collection('messages')
      .updateOne({ messageId: 'c1-m2' }, { $set: { files: [{ file_id: 'c1-kb' }] } });
    await refreshChatFileRetention({ db, interfaceConfig: ALL });
    expect(await deadline('files', { file_id: 'c1-kb' })).toBeNull();
  });

  it("leaves another user's file with the same id alone", async () => {
    await seed({ created: -29, updated: -1 });
    const theirs = at(25);
    await db
      .collection('files')
      .insertOne({ file_id: 'c1-img', user: new ObjectId(), expiredAt: theirs });
    await refreshChatFileRetention({ db, interfaceConfig: ALL });
    const foreign = await db.collection('files').findOne({ file_id: 'c1-img', user: { $ne: uid } });
    expect(foreign.expiredAt).toEqual(theirs);
  });

  it('honours KMH_CHAT_FILE_RETENTION_HOURS and skips temporary chats', async () => {
    process.env.KMH_CHAT_FILE_RETENTION_HOURS = String(7 * 24);
    await seed({ id: 'c1', created: -29, updated: -1 });
    const tmp = await seed({ id: 't1', created: -2, updated: -1, temporary: true });
    await refreshChatFileRetention({ db, interfaceConfig: ALL });
    expect(await deadline('files', { file_id: 'c1-img' })).toEqual(at(6));
    expect(await deadline('files', { file_id: 't1-img' })).toEqual(tmp);
  });

  it('does nothing unless retentionMode is all', async () => {
    const original = await seed({ created: -29, updated: -1 });
    await refreshChatFileRetention({ db, interfaceConfig: { retentionMode: 'temporary' } });
    expect(await deadline('files', { file_id: 'c1-img' })).toEqual(original);
  });
});
