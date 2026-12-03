const { MongoClient, ObjectId } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { refreshChatRetention } = require('../chatRetention');

const DAY = 24 * 60 * 60 * 1000;
const HOURS_30D = 720;
const ALL = { retentionMode: 'all', temporaryChatRetention: HOURS_30D };
const NOW = new Date('2026-12-03T12:00:00Z');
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
  await db.dropDatabase();
});

const uid = new ObjectId();
const user = String(uid);

async function seed({ id = 'c1', created = -29, updated = -1, expires, temporary = false } = {}) {
  const expiredAt = expires ?? at(created + 30);
  await db.collection('conversations').insertOne({
    conversationId: id,
    user,
    createdAt: at(created),
    updatedAt: at(updated),
    expiredAt,
    isTemporary: temporary,
    files: ['file-a'],
  });
  await db.collection('messages').insertMany([
    { messageId: `${id}-m1`, conversationId: id, user, expiredAt },
    { messageId: `${id}-m2`, conversationId: id, user, expiredAt },
  ]);
  await db.collection('files').insertMany([
    { file_id: 'file-a', user: uid, expiredAt },
    { file_id: `${id}-file-b`, user: uid, conversationId: id, expiredAt },
  ]);
  return expiredAt;
}

const deadline = async (coll, filter) => (await db.collection(coll).findOne(filter)).expiredAt;

describe('refreshChatRetention', () => {
  it('moves a chat used yesterday to 30 days after that use, with its messages and files', async () => {
    await seed({ created: -29, updated: -1 });
    const moved = await refreshChatRetention({ db, interfaceConfig: ALL, now: NOW });
    expect(moved).toBe(1);
    const want = at(29);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(want);
    const msgs = await db.collection('messages').find({ conversationId: 'c1' }).toArray();
    expect(msgs.map((m) => m.expiredAt)).toEqual([want, want]);
    expect(await deadline('files', { file_id: 'file-a' })).toEqual(want);
    expect(await deadline('files', { file_id: 'c1-file-b' })).toEqual(want);
  });

  it('leaves a chat nobody has touched since it was created', async () => {
    const original = await seed({ created: -10, updated: -10 });
    expect(await refreshChatRetention({ db, interfaceConfig: ALL, now: NOW })).toBe(0);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(original);
  });

  it('never moves a deadline earlier', async () => {
    const far = at(300);
    await seed({ created: -29, updated: -1, expires: far });
    expect(await refreshChatRetention({ db, interfaceConfig: ALL, now: NOW })).toBe(0);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(far);
    expect(await deadline('messages', { messageId: 'c1-m1' })).toEqual(far);
  });

  it('keeps the fixed deadline of a temporary chat', async () => {
    const original = await seed({ created: -29, updated: -1, temporary: true });
    expect(await refreshChatRetention({ db, interfaceConfig: ALL, now: NOW })).toBe(0);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(original);
  });

  it('rescues a recently used chat whose old deadline just passed', async () => {
    await seed({ created: -30, updated: -2, expires: at(-0.001) });
    expect(await refreshChatRetention({ db, interfaceConfig: ALL, now: NOW })).toBe(1);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(at(28));
  });

  it("does not touch another chat's messages or another user's files", async () => {
    await seed({ id: 'c1', created: -29, updated: -1 });
    const other = await seed({ id: 'c2', created: -10, updated: -10 });
    await db
      .collection('files')
      .insertOne({ file_id: 'file-a', user: new ObjectId(), expiredAt: other });
    await refreshChatRetention({ db, interfaceConfig: ALL, now: NOW });
    expect(await deadline('messages', { messageId: 'c2-m1' })).toEqual(other);
    expect(await deadline('files', { file_id: 'c2-file-b' })).toEqual(other);
    const foreign = await db.collection('files').findOne({ file_id: 'file-a', user: { $ne: uid } });
    expect(foreign.expiredAt).toEqual(other);
  });

  it('does nothing unless retentionMode is all', async () => {
    const original = await seed({ created: -29, updated: -1 });
    const off = { retentionMode: 'temporary', temporaryChatRetention: HOURS_30D };
    expect(await refreshChatRetention({ db, interfaceConfig: off, now: NOW })).toBe(0);
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(original);
  });

  it('uses generalChatRetention when it is set', async () => {
    await seed({ created: -29, updated: -1 });
    const cfg = { ...ALL, generalChatRetention: 24 * 90 };
    await refreshChatRetention({ db, interfaceConfig: cfg, now: NOW });
    expect(await deadline('conversations', { conversationId: 'c1' })).toEqual(at(89));
  });
});
