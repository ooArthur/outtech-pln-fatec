const { Collection, MongoClient } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../connect', () => jest.fn().mockResolvedValue(true));

const {
  COLLECTION_NAME,
  OLD_INDEX_NAME,
  NEW_INDEX_NAME,
  NEW_INDEX_KEY,
  migrateBudgetPolicyIndex,
} = require('../migrate-budget-policy-index');

async function indexNames(db) {
  return (await db.collection(COLLECTION_NAME).listIndexes().toArray()).map((index) => index.name);
}

describe('budget policy index migration', () => {
  let mongoServer;
  let client;
  let db;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    client = await MongoClient.connect(mongoServer.getUri());
    db = client.db('budget-policy-index-migration');
  });

  afterAll(async () => {
    await client.close();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await db.dropCollection(COLLECTION_NAME).catch(() => undefined);
    await db.createCollection(COLLECTION_NAME);
    await db
      .collection(COLLECTION_NAME)
      .createIndex({ scope: 1, tenantId: 1, userId: 1 }, { name: OLD_INDEX_NAME, unique: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('defaults to dry-run without mutating indexes', async () => {
    const before = await indexNames(db);

    const result = await migrateBudgetPolicyIndex({ db });

    expect(result).toMatchObject({
      apply: false,
      collectionExists: true,
      oldIndexPresent: true,
      newIndexValid: false,
      createdNewIndex: false,
      droppedOldIndex: false,
      actions: [`create ${NEW_INDEX_NAME}`, `drop ${OLD_INDEX_NAME}`],
    });
    expect(await indexNames(db)).toEqual(before);
  });

  it('creates and verifies the new unique index before dropping the old one', async () => {
    const result = await migrateBudgetPolicyIndex({ apply: true, db });
    const indexes = await db.collection(COLLECTION_NAME).listIndexes().toArray();
    const migrated = indexes.find((index) => index.name === NEW_INDEX_NAME);

    expect(result).toMatchObject({
      apply: true,
      collectionExists: true,
      oldIndexPresent: false,
      newIndexValid: true,
      createdNewIndex: true,
      droppedOldIndex: true,
    });
    expect(migrated).toMatchObject({ key: NEW_INDEX_KEY, unique: true });
    expect(indexes.some((index) => index.name === OLD_INDEX_NAME)).toBe(false);
  });

  it('is idempotent after a successful apply', async () => {
    await migrateBudgetPolicyIndex({ apply: true, db });

    const result = await migrateBudgetPolicyIndex({ apply: true, db });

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

    const result = await migrateBudgetPolicyIndex({ apply: true, db });

    expect(result).toEqual({
      apply: true,
      collectionExists: false,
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

  it('preserves the old unique index when creating the new one fails', async () => {
    jest
      .spyOn(Collection.prototype, 'createIndex')
      .mockRejectedValueOnce(new Error('create failed'));

    await expect(migrateBudgetPolicyIndex({ apply: true, db })).rejects.toThrow('create failed');

    expect(await indexNames(db)).toEqual(expect.arrayContaining(['_id_', OLD_INDEX_NAME]));
    expect(await indexNames(db)).not.toContain(NEW_INDEX_NAME);
  });
});
