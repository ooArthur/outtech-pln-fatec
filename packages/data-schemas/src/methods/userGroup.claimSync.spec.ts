import mongoose, { Types } from 'mongoose';
import { SystemRoles } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type * as t from '~/types';
import { runAsSystem } from '~/config/tenantContext';
import { createUserGroupMethods } from './userGroup';
import groupSchema from '~/schema/group';
import userSchema from '~/schema/user';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;
let Group: mongoose.Model<t.IGroup>;
let User: mongoose.Model<t.IUser>;
let methods: ReturnType<typeof createUserGroupMethods>;

const PREFIX = 'acme-tenante-';

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  Group = mongoose.models.Group || mongoose.model<t.IGroup>('Group', groupSchema);
  User = mongoose.models.User || mongoose.model<t.IUser>('User', userSchema);
  methods = createUserGroupMethods(mongoose);
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await Group.deleteMany({});
  await User.deleteMany({});
});

const makeUser = (overrides: Partial<t.IUser> = {}) =>
  User.create({
    name: 'Test User',
    email: `user-${new Types.ObjectId()}@test.com`,
    password: 'password123',
    provider: 'openid',
    role: SystemRoles.USER,
    ...overrides,
  });

const makeGroup = (name: string, overrides: Partial<t.IGroup> = {}) =>
  Group.create({ name, source: 'local', memberIds: [], ...overrides });

const members = async (name: string, tenantId?: string) =>
  (await Group.findOne({ name, ...(tenantId ? { tenantId } : {}) }).lean())?.memberIds ?? [];

describe('syncUserClaimGroups', () => {
  it('adds the user to existing managed groups listed in the claim', async () => {
    const user = await makeUser();
    await makeGroup(`${PREFIX}text-models-basic`);
    await makeGroup(`${PREFIX}kb-rh`);

    const result = await methods.syncUserClaimGroups(
      user._id,
      [`${PREFIX}text-models-basic`],
      PREFIX,
    );

    expect(result).toEqual({ added: 1, removed: 0 });
    expect(await members(`${PREFIX}text-models-basic`)).toEqual([user._id.toString()]);
    expect(await members(`${PREFIX}kb-rh`)).toEqual([]);
  });

  it('never creates a group named in the claim', async () => {
    const user = await makeUser();

    await methods.syncUserClaimGroups(user._id, [`${PREFIX}kb-inexistente`], PREFIX);

    expect(await Group.countDocuments({})).toBe(0);
  });

  it('removes the user from managed groups the claim no longer carries', async () => {
    const user = await makeUser();
    const id = user._id.toString();
    await makeGroup(`${PREFIX}kb-auditoria`, { memberIds: [id] });
    await makeGroup(`${PREFIX}kb-fiscal`, { memberIds: [id] });

    const result = await methods.syncUserClaimGroups(user._id, [`${PREFIX}kb-fiscal`], PREFIX);

    expect(result).toEqual({ added: 0, removed: 1 });
    expect(await members(`${PREFIX}kb-auditoria`)).toEqual([]);
    expect(await members(`${PREFIX}kb-fiscal`)).toEqual([id]);
  });

  it('leaves groups outside the prefix and non-local groups untouched', async () => {
    const user = await makeUser();
    const id = user._id.toString();
    await makeGroup('equipe-ti', { memberIds: [id] });
    await makeGroup('equipe-rh');
    await makeGroup(`${PREFIX}via-scim`, {
      source: 'scim',
      idOnTheSource: 'scim-1',
      memberIds: [id],
    });

    await methods.syncUserClaimGroups(user._id, ['equipe-rh', `${PREFIX}via-scim`], PREFIX);

    expect(await members('equipe-ti')).toEqual([id]);
    expect(await members('equipe-rh')).toEqual([]);
    expect(await members(`${PREFIX}via-scim`)).toEqual([id]);
  });

  it('is idempotent and ignores non-string claim values', async () => {
    const user = await makeUser();
    await makeGroup(`${PREFIX}text-models-basic`);
    const claim = [`${PREFIX}text-models-basic`, 42, null, { name: `${PREFIX}x` }];

    await methods.syncUserClaimGroups(user._id, claim, PREFIX);
    const second = await methods.syncUserClaimGroups(user._id, claim, PREFIX);

    expect(second).toEqual({ added: 0, removed: 0 });
    expect(await members(`${PREFIX}text-models-basic`)).toEqual([user._id.toString()]);
  });

  it('does nothing when the managed prefix is empty (feature off)', async () => {
    const user = await makeUser();
    const id = user._id.toString();
    await makeGroup('qualquer', { memberIds: [id] });

    const result = await methods.syncUserClaimGroups(user._id, ['qualquer'], '');

    expect(result).toEqual({ added: 0, removed: 0 });
    expect(await members('qualquer')).toEqual([id]);
  });

  describe('with an exact list of managed groups', () => {
    const MANAGED = [`${PREFIX}text-models-basic`, `${PREFIX}kb-auditoria`];

    it('syncs only the listed groups and leaves same-prefix groups outside the list alone', async () => {
      const user = await makeUser();
      const id = user._id.toString();
      await makeGroup(`${PREFIX}text-models-basic`);
      await makeGroup(`${PREFIX}kb-auditoria`, { memberIds: [id] });
      await makeGroup(`${PREFIX}text-models-intermediate-local`, { memberIds: [id] });
      await makeGroup(`${PREFIX}feat-beta-testers`);

      const result = await methods.syncUserClaimGroups(
        user._id,
        [`${PREFIX}text-models-basic`, `${PREFIX}feat-beta-testers`],
        MANAGED,
      );

      expect(result).toEqual({ added: 1, removed: 1 });
      expect(await members(`${PREFIX}text-models-basic`)).toEqual([id]);
      expect(await members(`${PREFIX}kb-auditoria`)).toEqual([]);
      // manual groups with the same prefix: neither removed nor added
      expect(await members(`${PREFIX}text-models-intermediate-local`)).toEqual([id]);
      expect(await members(`${PREFIX}feat-beta-testers`)).toEqual([]);
    });

    it('does nothing for an empty list', async () => {
      const user = await makeUser();
      const id = user._id.toString();
      await makeGroup(`${PREFIX}kb-auditoria`, { memberIds: [id] });

      const result = await methods.syncUserClaimGroups(user._id, [], []);

      expect(result).toEqual({ added: 0, removed: 0 });
      expect(await members(`${PREFIX}kb-auditoria`)).toEqual([id]);
    });

    it('revokes every listed group when the claim is an empty list', async () => {
      const user = await makeUser();
      const id = user._id.toString();
      await makeGroup(`${PREFIX}text-models-basic`, { memberIds: [id] });
      await makeGroup(`${PREFIX}kb-auditoria`, { memberIds: [id] });

      const result = await methods.syncUserClaimGroups(user._id, [], MANAGED);

      expect(result).toEqual({ added: 0, removed: 2 });
    });

    it('never creates a group and keeps non-local groups untouched', async () => {
      const user = await makeUser();
      const id = user._id.toString();
      await makeGroup(`${PREFIX}kb-auditoria`, {
        source: 'scim',
        idOnTheSource: 'scim-9',
        memberIds: [id],
      });

      await methods.syncUserClaimGroups(user._id, [`${PREFIX}text-models-basic`], MANAGED);

      expect(await Group.countDocuments({ name: `${PREFIX}text-models-basic` })).toBe(0);
      expect(await members(`${PREFIX}kb-auditoria`)).toEqual([id]);
    });
  });

  it('matches the prefix literally, not as a regular expression', async () => {
    const user = await makeUser();
    await makeGroup('aXb-grupo');

    await methods.syncUserClaimGroups(user._id, ['a.b-grupo'], 'a.b-');

    expect(await members('aXb-grupo')).toEqual([]);
  });

  it('only touches groups of the same tenant as the user', async () => {
    const tenantless = await makeUser();
    const tenanted = await makeUser({ tenantId: 'empresa-b' } as Partial<t.IUser>);
    await makeGroup(`${PREFIX}kb-rh`);
    await makeGroup(`${PREFIX}kb-rh`, { tenantId: 'empresa-b' } as Partial<t.IGroup>);

    await methods.syncUserClaimGroups(tenantless._id, [`${PREFIX}kb-rh`], PREFIX);
    await methods.syncUserClaimGroups(tenanted._id, [`${PREFIX}kb-rh`], PREFIX);

    const all = await Group.find({ name: `${PREFIX}kb-rh` }).lean();
    const plain = all.find((g) => !g.tenantId);
    const other = all.find((g) => g.tenantId === 'empresa-b');
    expect(plain?.memberIds).toEqual([tenantless._id.toString()]);
    expect(other?.memberIds).toEqual([tenanted._id.toString()]);
  });

  it('uses idOnTheSource as the member id when the user has one', async () => {
    const user = await makeUser({ idOnTheSource: 'oid-123' } as Partial<t.IUser>);
    await makeGroup(`${PREFIX}text-models-basic`);

    await methods.syncUserClaimGroups(user._id, [`${PREFIX}text-models-basic`], PREFIX);

    expect(await members(`${PREFIX}text-models-basic`)).toEqual(['oid-123']);
  });

  it('throws for an unknown user', async () => {
    await expect(
      methods.syncUserClaimGroups(new Types.ObjectId(), [`${PREFIX}x`], PREFIX),
    ).rejects.toThrow('User not found');
  });
});

/**
 * Cache de grupos por membro (v0.8.8). Quem lê é o membro, no contexto da empresa
 * dele (chave `membro:empresa`); o sync roda como sistema. Sem invalidar na chave
 * da empresa, quem saiu do grupo pelo claim seguia com o acesso dele até o TTL.
 */
describe('cache de grupos do membro', () => {
  const fakeCache = () => {
    const store = new Map<string, unknown>();
    return {
      store,
      get: jest.fn(async (key: string) => store.get(key)),
      set: jest.fn(async (key: string, value: unknown) => void store.set(key, value)),
      delete: jest.fn(async (key: string) => store.delete(key)),
    };
  };

  it('o sync invalida a chave do membro na empresa dele', async () => {
    const cache = fakeCache();
    const cached = createUserGroupMethods(mongoose, { getCache: () => cache });
    const user = await makeUser({ tenantId: 'empresa-b' } as Partial<t.IUser>);
    const id = user._id.toString();
    await makeGroup(`${PREFIX}kb-rh`, {
      tenantId: 'empresa-b',
      memberIds: [id],
    } as Partial<t.IGroup>);
    cache.store.set(`${id}:empresa-b`, ['grupo-antigo']);
    cache.store.set(id, ['grupo-antigo']);

    const result = await cached.syncUserClaimGroups(user._id, [], PREFIX);

    expect(result).toEqual({ added: 0, removed: 1 });
    expect(cache.store.has(`${id}:empresa-b`)).toBe(false);
    expect(cache.store.has(id)).toBe(false);
  });

  it('o sync não mexe no cache quando nada muda', async () => {
    const cache = fakeCache();
    const cached = createUserGroupMethods(mongoose, { getCache: () => cache });
    const user = await makeUser({ tenantId: 'empresa-b' } as Partial<t.IUser>);
    await makeGroup(`${PREFIX}kb-rh`, {
      tenantId: 'empresa-b',
      memberIds: [user._id.toString()],
    } as Partial<t.IGroup>);

    const result = await cached.syncUserClaimGroups(user._id, [`${PREFIX}kb-rh`], PREFIX);

    expect(result).toEqual({ added: 0, removed: 0 });
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it('invalidateGroupMembershipCache usa a empresa pedida mesmo rodando como sistema', async () => {
    const cache = fakeCache();
    const cached = createUserGroupMethods(mongoose, { getCache: () => cache });
    cache.store.set('membro-1:empresa-c', ['g']);
    cache.store.set('membro-1:empresa-d', ['g']);
    cache.store.set('membro-1', ['g']);

    await runAsSystem(
      async () => await cached.invalidateGroupMembershipCache(['membro-1'], 'empresa-c'),
    );

    expect(cache.store.has('membro-1:empresa-c')).toBe(false);
    expect(cache.store.has('membro-1')).toBe(false);
    expect(cache.store.has('membro-1:empresa-d')).toBe(true);
  });
});
