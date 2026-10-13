const { MongoClient } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../connect', () => jest.fn().mockResolvedValue(true));

const { COLLECTION_NAME, migrateShareIncludeFiles } = require('../migrate-share-include-files');

describe('shared link includeFiles → snapshotFiles migration', () => {
  let mongoServer;
  let client;
  let db;
  let links;

  const byId = async (shareId) => links.findOne({ shareId });

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    client = await MongoClient.connect(mongoServer.getUri());
    db = client.db('share-include-files-migration');
    links = db.collection(COLLECTION_NAME);
  });

  afterAll(async () => {
    await client.close();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await links.deleteMany({});
    await links.insertMany([
      { shareId: 'on', tenantId: 'tA', isPublic: true, includeFiles: true },
      { shareId: 'off', tenantId: 'tA', isPublic: true, includeFiles: false },
      /* Created before our option existed: no files (our promise). */
      { shareId: 'legacy', tenantId: 'tB', isPublic: true },
      /* Created by v0.8.7: never touched. */
      { shareId: 'new-on', tenantId: 'tA', snapshotFiles: true, fileSnapshots: [] },
      { shareId: 'new-off', tenantId: 'tB', snapshotFiles: false },
    ]);
  });

  it('--dry-run only counts', async () => {
    const before = await links.find({}).sort({ shareId: 1 }).toArray();

    const result = await migrateShareIncludeFiles({ db, dryRun: true });

    expect(result).toEqual({
      dryRun: true,
      toOn: 1,
      toOff: 2,
      turnedOn: 0,
      turnedOff: 0,
      remaining: 3,
    });
    expect(await links.find({}).sort({ shareId: 1 }).toArray()).toEqual(before);
  });

  it('maps includeFiles=true to on and everything else without the field to off', async () => {
    const result = await migrateShareIncludeFiles({ db });

    expect(result).toMatchObject({ turnedOn: 1, turnedOff: 2, remaining: 0 });
    expect(await byId('on')).toMatchObject({ snapshotFiles: true, tenantId: 'tA' });
    expect(await byId('off')).toMatchObject({ snapshotFiles: false });
    expect(await byId('legacy')).toMatchObject({ snapshotFiles: false, tenantId: 'tB' });
    for (const id of ['on', 'off', 'legacy']) {
      const doc = await byId(id);
      expect(doc).not.toHaveProperty('includeFiles');
      /* Upstream rebuilds the snapshot on first read (owner's files only). */
      expect(doc).not.toHaveProperty('fileSnapshots');
      /* The ACL migration still sees the legacy marker. */
      expect(doc.isPublic).toBe(true);
    }
  });

  it('never touches links that already have snapshotFiles and is idempotent', async () => {
    await migrateShareIncludeFiles({ db });
    const afterFirst = await links.find({}).sort({ shareId: 1 }).toArray();

    const second = await migrateShareIncludeFiles({ db });

    expect(second).toMatchObject({ toOn: 0, toOff: 0, turnedOn: 0, turnedOff: 0, remaining: 0 });
    expect(await links.find({}).sort({ shareId: 1 }).toArray()).toEqual(afterFirst);
    expect(await byId('new-on')).toEqual(
      expect.objectContaining({ snapshotFiles: true, fileSnapshots: [] }),
    );
    expect(await byId('new-off')).toEqual(expect.objectContaining({ snapshotFiles: false }));
  });
});
