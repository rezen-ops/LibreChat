jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));

const { logger } = require('@librechat/data-schemas');
const { createAudit } = require('../audit');

const baseRow = {
  userId: 'u1',
  email: 'a@kmh.test',
  role: 'USER',
  via: null,
  client: 'claude',
  tool: 'list_agents',
  agentId: null,
  agentName: null,
  outcome: 'ok',
  error: null,
  durationMs: 12,
};

function fakeCollection() {
  return {
    insertOne: jest.fn().mockResolvedValue({}),
    createIndex: jest.fn().mockResolvedValue('ok'),
  };
}

describe('kmh mcp audit', () => {
  beforeEach(() => jest.clearAllMocks());

  it('passes the row through and stamps `at` when missing', async () => {
    const collection = fakeCollection();
    const before = Date.now();
    await createAudit({ collection }).record(baseRow);
    const doc = collection.insertOne.mock.calls[0][0];
    expect(doc).toMatchObject(baseRow);
    expect(doc.at).toBeInstanceOf(Date);
    expect(doc.at.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('keeps an `at` that is already set', async () => {
    const collection = fakeCollection();
    const at = new Date('2026-01-01T00:00:00Z');
    await createAudit({ collection }).record({ ...baseRow, at });
    expect(collection.insertOne.mock.calls[0][0].at).toBe(at);
  });

  it('resolves and logs when insertOne rejects', async () => {
    const collection = fakeCollection();
    const err = new Error('mongo down');
    collection.insertOne.mockRejectedValue(err);
    await expect(createAudit({ collection }).record(baseRow)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith('[kmh-mcp] audit write failed', err);
  });

  it('creates the TTL and lookup indexes', async () => {
    const collection = fakeCollection();
    await createAudit({ collection }).ensureIndexes();
    expect(collection.createIndex).toHaveBeenCalledWith(
      { at: 1 },
      { expireAfterSeconds: 34128000 },
    );
    expect(collection.createIndex).toHaveBeenCalledWith({ userId: 1, at: -1 });
    expect(collection.createIndex).toHaveBeenCalledWith({ tool: 1, at: -1 });
  });

  it('lets ensureIndexes failures reject', async () => {
    const collection = fakeCollection();
    collection.createIndex.mockRejectedValue(new Error('nope'));
    await expect(createAudit({ collection }).ensureIndexes()).rejects.toThrow('nope');
  });

  it('drops message, text and base64 keys', async () => {
    const collection = fakeCollection();
    await createAudit({ collection }).record({
      ...baseRow,
      message: 'secret',
      text: 'secret',
      base64: 'AAAA',
      messageChars: 6,
    });
    const doc = collection.insertOne.mock.calls[0][0];
    expect(doc).not.toHaveProperty('message');
    expect(doc).not.toHaveProperty('text');
    expect(doc).not.toHaveProperty('base64');
    expect(doc.messageChars).toBe(6);
  });
});
