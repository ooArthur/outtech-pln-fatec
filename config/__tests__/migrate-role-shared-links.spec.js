const { MongoClient } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../connect', () => jest.fn().mockResolvedValue(true));

const {
  COLLECTION_NAME,
  DEFAULTS,
  migrateRoleSharedLinks,
} = require('../migrate-role-shared-links');

describe('role SHARED_LINKS backfill', () => {
  let mongoServer;
  let client;
  let db;
  let roles;

  const byKey = (name, tenantId) => roles.findOne({ name, tenantId });

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    client = await MongoClient.connect(mongoServer.getUri());
    db = client.db('role-shared-links-migration');
    roles = db.collection(COLLECTION_NAME);
  });

  afterAll(async () => {
    await client.close();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await roles.deleteMany({});
    await roles.insertMany([
      /* Backfilled at boot: untouched. */
      {
        name: 'USER',
        tenantId: null,
        permissions: { SHARED_LINKS: { CREATE: true, SHARE: true, SHARE_PUBLIC: true } },
      },
      /* Panel-created roles, two tenants, without the field. */
      { name: 'Analistas', tenantId: 'tnb', permissions: { PROMPTS: { USE: true } } },
      { name: 'Diretoria', tenantId: 'tenante', permissions: { SHARED_LINKS: null } },
      /* Tenant copy of USER, older than v0.8.7. */
      { name: 'USER', tenantId: 'tnb', permissions: {} },
      /* An admin restricted it in the panel: never undone. */
      {
        name: 'Restrito',
        tenantId: 'tnb',
        permissions: { SHARED_LINKS: { CREATE: false, SHARE: false, SHARE_PUBLIC: false } },
      },
    ]);
  });

  it('--dry-run only lists what would change', async () => {
    const before = await roles.find({}).sort({ name: 1, tenantId: 1 }).toArray();

    const result = await migrateRoleSharedLinks({ db, dryRun: true });

    expect(result).toMatchObject({ dryRun: true, toUpdate: 3, updated: 0, remaining: 3 });
    expect(result.roles).toEqual(
      expect.arrayContaining([
        { name: 'Analistas', tenantId: 'tnb' },
        { name: 'Diretoria', tenantId: 'tenante' },
        { name: 'USER', tenantId: 'tnb' },
      ]),
    );
    expect(await roles.find({}).sort({ name: 1, tenantId: 1 }).toArray()).toEqual(before);
  });

  it('fills only the roles without the permission, keeping the rest of the document', async () => {
    const result = await migrateRoleSharedLinks({ db });

    expect(result).toMatchObject({ dryRun: false, toUpdate: 3, updated: 3, remaining: 0 });
    expect(await byKey('Analistas', 'tnb')).toMatchObject({
      tenantId: 'tnb',
      permissions: { PROMPTS: { USE: true }, SHARED_LINKS: DEFAULTS },
    });
    expect((await byKey('Diretoria', 'tenante')).permissions.SHARED_LINKS).toEqual(DEFAULTS);
    expect((await byKey('USER', 'tnb')).permissions.SHARED_LINKS).toEqual(DEFAULTS);
  });

  it('never undoes a restriction and is idempotent', async () => {
    await migrateRoleSharedLinks({ db });
    const afterFirst = await roles.find({}).sort({ name: 1, tenantId: 1 }).toArray();

    const second = await migrateRoleSharedLinks({ db });

    expect(second).toMatchObject({ toUpdate: 0, updated: 0, remaining: 0 });
    expect(await roles.find({}).sort({ name: 1, tenantId: 1 }).toArray()).toEqual(afterFirst);
    expect((await byKey('Restrito', 'tnb')).permissions.SHARED_LINKS).toEqual({
      CREATE: false,
      SHARE: false,
      SHARE_PUBLIC: false,
    });
  });
});
