import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type * as t from '~/types';
import { createUserMethods } from './user';
import userSchema from '~/schema/user';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';

/** Mocking crypto for generateToken */
jest.mock('~/crypto', () => ({
  signPayload: jest.fn().mockResolvedValue('mocked-token'),
}));

let mongoServer: MongoMemoryServer;
let User: mongoose.Model<t.IUser>;
let methods: ReturnType<typeof createUserMethods>;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());

  /** The tenant-isolation plugin is what the production User model carries. */
  applyTenantIsolation(userSchema);
  User = mongoose.models.User || mongoose.model<t.IUser>('User', userSchema);
  methods = createUserMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

describe('setUserTenantId', () => {
  it('persists tenantId without an active tenant context (SSO backfill)', async () => {
    const created = await User.create({ email: 'ana@empresaa.com.br', provider: 'openid' });

    const result = await methods.setUserTenantId(created._id, 'empresa-a');

    expect(result).toBe(true);
    const reread = await User.findById(created._id).lean();
    expect(reread!.tenantId).toBe('empresa-a');
  });

  it('accepts a string user id', async () => {
    const created = await User.create({ email: 'bia@empresab.com.br', provider: 'openid' });

    await methods.setUserTenantId(created._id.toString(), 'empresa-b');

    const reread = await User.findById(created._id).lean();
    expect(reread!.tenantId).toBe('empresa-b');
  });

  it('is a no-op for an empty tenantId', async () => {
    const created = await User.create({ email: 'caio@x.com', provider: 'openid' });

    const result = await methods.setUserTenantId(created._id, '');

    expect(result).toBe(false);
    const reread = await User.findById(created._id).lean();
    expect(reread!.tenantId).toBeUndefined();
  });

  it('returns false when the user does not exist', async () => {
    const result = await methods.setUserTenantId(new mongoose.Types.ObjectId(), 'empresa-a');
    expect(result).toBe(false);
  });

  it('regression: updateUser alone cannot persist tenantId (guard strips it)', async () => {
    const created = await User.create({ email: 'dora@empresaa.com.br', provider: 'openid' });

    await methods.updateUser(created._id.toString(), { tenantId: 'empresa-a' } as Partial<t.IUser>);

    const reread = await User.findById(created._id).lean();
    expect(reread!.tenantId).toBeUndefined();
  });
});
