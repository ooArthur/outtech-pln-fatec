import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels } from '~/models';
import { createScimTokenMethods, hashScimToken } from '~/methods/scimToken';

let mongod: MongoMemoryServer;
let methods: ReturnType<typeof createScimTokenMethods>;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  createModels(mongoose);
  methods = createScimTokenMethods(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

describe('ScimToken methods', () => {
  it('creates token with scim_ prefix, stores only hash', async () => {
    const { token, record } = await methods.createScimToken({
      name: 'Entra Cliente X',
      createdBy: new mongoose.Types.ObjectId().toString(),
    });
    expect(token).toMatch(/^scim_[0-9a-f]{48}$/);
    expect(record.tokenHash).toBe(hashScimToken(token));
    expect(record.tokenPrefix).toBe(token.slice(0, 13));
    expect(record.active).toBe(true);
  });

  it('findScimTokenByHash returns active token, null for revoked', async () => {
    const { token, record } = await methods.createScimToken({
      name: 'Okta',
      createdBy: new mongoose.Types.ObjectId().toString(),
    });
    expect(await methods.findScimTokenByHash(hashScimToken(token))).not.toBeNull();
    await methods.revokeScimToken(record._id.toString());
    expect(await methods.findScimTokenByHash(hashScimToken(token))).toBeNull();
  });

  it('listScimTokens omits tokenHash', async () => {
    const list = await methods.listScimTokens();
    expect(list.length).toBeGreaterThan(0);
    expect(list[0]).not.toHaveProperty('tokenHash');
  });

  it('listScimTokens filters by tenantId when provided', async () => {
    await methods.createScimToken({
      name: 'TenantA',
      createdBy: new mongoose.Types.ObjectId().toString(),
      tenantId: 'tenantA',
    });
    await methods.createScimToken({
      name: 'TenantB',
      createdBy: new mongoose.Types.ObjectId().toString(),
      tenantId: 'tenantB',
    });
    await methods.createScimToken({
      name: 'NoTenant',
      createdBy: new mongoose.Types.ObjectId().toString(),
    });

    const tenantAList = await methods.listScimTokens('tenantA');
    expect(tenantAList.every((t) => t.tenantId === 'tenantA')).toBe(true);
    expect(tenantAList.some((t) => t.name === 'TenantA')).toBe(true);
    expect(tenantAList.some((t) => t.name === 'TenantB')).toBe(false);

    const allList = await methods.listScimTokens();
    expect(allList.length).toBeGreaterThanOrEqual(3);
  });

  it('revokeScimToken filters by tenantId when provided', async () => {
    const { record: tokenA } = await methods.createScimToken({
      name: 'TokenA',
      createdBy: new mongoose.Types.ObjectId().toString(),
      tenantId: 'tenantA',
    });
    const { record: tokenB } = await methods.createScimToken({
      name: 'TokenB',
      createdBy: new mongoose.Types.ObjectId().toString(),
      tenantId: 'tenantB',
    });

    const wrongTenant = await methods.revokeScimToken(tokenA._id.toString(), 'tenantB');
    expect(wrongTenant).toBeNull();

    const stillActive = (await mongoose.models.ScimToken.findById(tokenA._id).lean()) as {
      active?: boolean;
    } | null;
    expect(stillActive?.active).toBe(true);

    const correctTenant = await methods.revokeScimToken(tokenA._id.toString(), 'tenantA');
    expect(correctTenant?.active).toBe(false);
  });

  it('touchScimTokenLastUsed sets lastUsedAt once and throttles immediate repeat calls', async () => {
    const { record } = await methods.createScimToken({
      name: 'Throttle',
      createdBy: new mongoose.Types.ObjectId().toString(),
    });
    await methods.touchScimTokenLastUsed(record._id);
    const first = (await mongoose.models.ScimToken.findById(record._id).lean()) as {
      lastUsedAt?: Date;
    } | null;
    expect(first?.lastUsedAt).toBeInstanceOf(Date);

    await methods.touchScimTokenLastUsed(record._id);
    const second = (await mongoose.models.ScimToken.findById(record._id).lean()) as {
      lastUsedAt?: Date;
    } | null;
    expect(second?.lastUsedAt?.getTime()).toBe(first?.lastUsedAt?.getTime());
  });
});
