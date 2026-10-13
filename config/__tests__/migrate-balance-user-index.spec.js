const { Collection, MongoClient, ObjectId } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../connect', () => jest.fn().mockResolvedValue(true));

const {
  COLLECTION_NAME,
  OLD_INDEX_NAME,
  NEW_INDEX_NAME,
  NEW_INDEX_KEY,
  migrateBalanceUserIndex,
} = require('../migrate-balance-user-index');

async function indexes(db) {
  return db.collection(COLLECTION_NAME).listIndexes().toArray();
}

async function indexNames(db) {
  return (await indexes(db)).map((index) => index.name);
}

describe('balance user index migration', () => {
  let mongoServer;
  let client;
  let db;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    client = await MongoClient.connect(mongoServer.getUri());
    db = client.db('balance-user-index-migration');
  });

  afterAll(async () => {
    await client.close();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await db.dropCollection(COLLECTION_NAME).catch(() => undefined);
    await db.createCollection(COLLECTION_NAME);
    await db.collection(COLLECTION_NAME).createIndex({ user: 1 }, { name: OLD_INDEX_NAME });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('defaults to dry-run without mutating indexes', async () => {
    const before = await indexNames(db);

    const result = await migrateBalanceUserIndex({ db });

    expect(result).toMatchObject({
      apply: false,
      collectionExists: true,
      duplicateUserCount: 0,
      blocked: false,
      oldIndexPresent: true,
      newIndexValid: false,
      createdNewIndex: false,
      droppedOldIndex: false,
      actions: [`create ${NEW_INDEX_NAME}`, `drop ${OLD_INDEX_NAME}`],
    });
    expect(await indexNames(db)).toEqual(before);
  });

  it('refuses apply when duplicate user balances already exist', async () => {
    const duplicateUser = new ObjectId();
    await db.collection(COLLECTION_NAME).insertMany([
      { user: duplicateUser, tokenCredits: 1 },
      { user: duplicateUser, tokenCredits: 2 },
    ]);

    await expect(migrateBalanceUserIndex({ apply: true, db })).rejects.toThrow(
      'found 1 duplicated user keys',
    );

    expect(await indexNames(db)).toEqual(expect.arrayContaining(['_id_', OLD_INDEX_NAME]));
    expect(await indexNames(db)).not.toContain(NEW_INDEX_NAME);
  });

  it('creates and verifies the unique index before dropping the old index', async () => {
    await db.collection(COLLECTION_NAME).insertMany([
      { user: new ObjectId(), tokenCredits: 1 },
      { user: new ObjectId(), tokenCredits: 2 },
    ]);

    const result = await migrateBalanceUserIndex({ apply: true, db });
    const migrated = (await indexes(db)).find((index) => index.name === NEW_INDEX_NAME);

    expect(result).toMatchObject({
      apply: true,
      duplicateUserCount: 0,
      blocked: false,
      oldIndexPresent: false,
      newIndexValid: true,
      createdNewIndex: true,
      droppedOldIndex: true,
    });
    expect(migrated).toMatchObject({ key: NEW_INDEX_KEY, unique: true });
    expect(await indexNames(db)).not.toContain(OLD_INDEX_NAME);
  });

  it('is idempotent after a successful apply', async () => {
    await migrateBalanceUserIndex({ apply: true, db });

    const result = await migrateBalanceUserIndex({ apply: true, db });

    expect(result).toMatchObject({
      oldIndexPresent: false,
      newIndexValid: true,
      createdNewIndex: false,
      droppedOldIndex: false,
      actions: [],
    });
  });

  it('skips safely when the collection does not exist', async () => {
    await db.dropCollection(COLLECTION_NAME);

    const result = await migrateBalanceUserIndex({ apply: true, db });

    expect(result).toEqual({
      apply: true,
      collectionExists: false,
      duplicateUserCount: 0,
      blocked: false,
      oldIndexPresent: false,
      newIndexValid: false,
      createdNewIndex: false,
      droppedOldIndex: false,
      actions: [],
    });
    expect(await db.listCollections({ name: COLLECTION_NAME }, { nameOnly: true }).hasNext()).toBe(
      false,
    );
  });

  it('preserves the old index when creating the unique index fails', async () => {
    jest
      .spyOn(Collection.prototype, 'createIndex')
      .mockRejectedValueOnce(new Error('create failed'));

    await expect(migrateBalanceUserIndex({ apply: true, db })).rejects.toThrow('create failed');

    expect(await indexNames(db)).toEqual(expect.arrayContaining(['_id_', OLD_INDEX_NAME]));
    expect(await indexNames(db)).not.toContain(NEW_INDEX_NAME);
  });
});
