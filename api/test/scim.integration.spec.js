// api/test/scim.integration.spec.js
// End-to-end integration tests for SCIM 2.0 provisioning with real mongoose + methods

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods, hashScimToken } = require('@librechat/data-schemas');
const { createScimUserService, createScimGroupService } = require('@librechat/api');

let mongod;
let db;
let users;
let groups;
let token;
let tokenHash;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  const models = createModels(mongoose);
  Object.assign(mongoose.models, models);
  db = createMethods(mongoose);

  const admin = await mongoose.models.User.create({
    email: 'admin@aihub.local',
    emailVerified: true,
    provider: 'local',
    role: 'ADMIN',
  });
  const scimTokenResult = await db.createScimToken({
    name: 'IT',
    createdBy: admin._id.toString(),
  });
  token = scimTokenResult.token;
  tokenHash = hashScimToken(token);

  // Initialize services (same as scim/services.js but without getAppConfig)
  const User = mongoose.models.User;
  const Group = mongoose.models.Group;
  const SAFE_USER_FIELDS = 'name email idOnTheSource active createdAt updatedAt';

  users = createScimUserService({
    findUsers: (query, skip, limit) =>
      User.find(query, SAFE_USER_FIELDS).skip(skip).limit(limit).lean(),
    countUsers: (query) => User.countDocuments(query),
    findUserById: async (id) =>
      mongoose.isValidObjectId(id) ? await User.findById(id, SAFE_USER_FIELDS).lean() : null,
    findOneUser: (query) => User.findOne(query, SAFE_USER_FIELDS).lean(),
    createUser: async (data) => {
      // Use the real createUser method which enforces MAX_USERS
      const userId = await db.createUser(data, null, true, false);
      return await User.findById(userId, SAFE_USER_FIELDS).lean();
    },
    updateUser: (id, data) => db.updateUser(id, data),
  });

  groups = createScimGroupService({
    findGroups: (query, skip, limit) => Group.find(query).skip(skip).limit(limit).lean(),
    countGroups: (query) => Group.countDocuments(query),
    findGroupById: async (id) =>
      mongoose.isValidObjectId(id) ? await Group.findOne({ _id: id, source: 'scim' }).lean() : null,
    createGroup: (data) => Group.create(data).then((doc) => doc.toObject()),
    updateGroup: (id, data) =>
      Group.findOneAndUpdate({ _id: id, source: 'scim' }, { $set: data }, { new: true }).lean(),
    deleteGroup: (id) => Group.findByIdAndDelete(id),
    findUsersByMemberIds: (memberIds) => {
      const objectIds = memberIds.filter((m) => mongoose.isValidObjectId(m));
      return User.find(
        { $or: [{ idOnTheSource: { $in: memberIds } }, { _id: { $in: objectIds } }] },
        SAFE_USER_FIELDS,
      ).lean();
    },
    findUserById: async (id) =>
      mongoose.isValidObjectId(id) ? await User.findById(id, SAFE_USER_FIELDS).lean() : null,
  });
}, 30000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

describe('SCIM end-to-end', () => {
  let userId;
  let groupId;

  it('authenticates token via findScimTokenByHash', async () => {
    const found = await db.findScimTokenByHash(tokenHash);
    expect(found).toBeTruthy();
    expect(found.name).toBe('IT');
    expect(found.active).toBe(true);

    const notFound = await db.findScimTokenByHash(hashScimToken('scim_bad'));
    expect(notFound).toBeNull();
  });

  it('creates a user (Entra-style payload)', async () => {
    const { status, resource } = await users.create(
      {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        externalId: 'oid-100',
        userName: 'Carlos@Empresa.com',
        displayName: 'Carlos Lima',
        active: 'True',
        emails: [{ primary: true, value: 'Carlos@Empresa.com' }],
      },
      'http://test/scim/v2',
    );
    expect(status).toBe(201);
    expect(resource.userName).toBe('carlos@empresa.com');
    userId = resource.id;
    const dbUser = await mongoose.models.User.findById(userId).lean();
    expect(dbUser.provider).toBe('openid');
    expect(dbUser.idOnTheSource).toBe('oid-100');
  });

  it('retry of the same POST is idempotent (200, same id)', async () => {
    const { status, resource } = await users.create(
      {
        externalId: 'oid-100',
        userName: 'carlos@empresa.com',
      },
      'http://test/scim/v2',
    );
    expect(status).toBe(200);
    expect(resource.id).toBe(userId);
  });

  it('filters by userName (Entra pre-create check)', async () => {
    const result = await users.list({
      filter: 'userName eq "carlos@empresa.com"',
      baseUrl: 'http://test/scim/v2',
    });
    expect(result.totalResults).toBe(1);
    expect(result.Resources[0].id).toBe(userId);
  });

  it('deactivates via PATCH, clears sessions, DELETE is equivalent', async () => {
    await mongoose.models.User.updateOne(
      { _id: userId },
      { $set: { refreshToken: [{ refreshToken: 'live-session' }] } },
    );
    const resource = await users.patch(
      userId,
      [{ op: 'Replace', path: 'active', value: 'False' }],
      'http://test/scim/v2',
    );
    expect(resource.active).toBe(false);
    const dbUser = await mongoose.models.User.findById(userId).lean();
    expect(dbUser.active).toBe(false);
    expect(dbUser.refreshToken).toEqual([]);

    await users.deactivate(userId);
    expect((await mongoose.models.User.findById(userId).lean()).active).toBe(false);
  });

  it('creates group with member, source scim, memberIds convention', async () => {
    const { status, resource } = await groups.create(
      {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
        externalId: 'ext-g-1',
        displayName: 'Vendas',
        members: [{ value: userId }],
      },
      'http://test/scim/v2',
    );
    expect(status).toBe(201);
    groupId = resource.id;
    const dbGroup = await mongoose.models.Group.findById(groupId).lean();
    expect(dbGroup.source).toBe('scim');
    expect(dbGroup.memberIds).toEqual(['oid-100']);
  });

  it('PATCH removes member via filter path', async () => {
    const resource = await groups.patch(
      groupId,
      [{ op: 'remove', path: `members[value eq "${userId}"]` }],
      'http://test/scim/v2',
    );
    expect(resource.members).toEqual([]);
    expect((await mongoose.models.Group.findById(groupId).lean()).memberIds).toEqual([]);
  });

  it('entra sync does not touch scim groups (regression)', async () => {
    await mongoose.models.Group.updateOne({ _id: groupId }, { $set: { memberIds: ['oid-100'] } });
    // syncUserEntraGroups com lista vazia removeria o user de grupos 'entra' — não de 'scim'
    await db.syncUserEntraGroups(userId, []);
    expect((await mongoose.models.Group.findById(groupId).lean()).memberIds).toEqual(['oid-100']);
  });

  it('MAX_USERS maps to SCIM 403', async () => {
    process.env.MAX_USERS = '1';
    const count = await mongoose.models.User.countDocuments();
    process.env.MAX_USERS = String(count); // já no limite
    await expect(
      users.create(
        {
          userName: 'novo@empresa.com',
          externalId: 'oid-200',
        },
        'http://test/scim/v2',
      ),
    ).rejects.toMatchObject({ status: 403 });
    delete process.env.MAX_USERS;
  });
});
