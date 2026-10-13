import crypto from 'crypto';
import type { Model, Types } from 'mongoose';
import type { IScimToken } from '~/types';

const LAST_USED_THROTTLE_MS = 60_000;

export function hashScimToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Tipo explícito: o build (isolatedDeclarations, upstream v0.8.7) não infere o retorno. */
export type ScimTokenMethods = {
  createScimToken: (data: {
    name: string;
    createdBy: string | Types.ObjectId;
    tenantId?: string;
  }) => Promise<{ token: string; record: IScimToken }>;
  findScimTokenByHash: (tokenHash: string) => Promise<IScimToken | null>;
  listScimTokens: (tenantId?: string) => Promise<IScimToken[]>;
  revokeScimToken: (id: string, tenantId?: string) => Promise<IScimToken | null>;
  touchScimTokenLastUsed: (id: string | Types.ObjectId) => Promise<void>;
};

export function createScimTokenMethods(mongoose: typeof import('mongoose')): ScimTokenMethods {
  const getModel = () => mongoose.models.ScimToken as Model<IScimToken>;

  async function createScimToken(data: {
    name: string;
    createdBy: string | Types.ObjectId;
    tenantId?: string;
  }): Promise<{ token: string; record: IScimToken }> {
    const token = `scim_${crypto.randomBytes(24).toString('hex')}`;
    const record = await getModel().create({
      name: data.name,
      tokenHash: hashScimToken(token),
      tokenPrefix: token.slice(0, 13),
      createdBy: data.createdBy,
      tenantId: data.tenantId,
    });
    return { token, record: record.toObject() as IScimToken };
  }

  async function findScimTokenByHash(tokenHash: string): Promise<IScimToken | null> {
    return await getModel().findOne({ tokenHash, active: true }).lean<IScimToken>();
  }

  async function listScimTokens(tenantId?: string): Promise<IScimToken[]> {
    const filter = tenantId ? { tenantId } : {};
    return await getModel().find(filter, '-tokenHash').sort({ createdAt: -1 }).lean<IScimToken[]>();
  }

  async function revokeScimToken(id: string, tenantId?: string): Promise<IScimToken | null> {
    const filter = { _id: id, ...(tenantId ? { tenantId } : {}) };
    return await getModel()
      .findOneAndUpdate(
        filter,
        { $set: { active: false } },
        { new: true, projection: '-tokenHash' },
      )
      .lean<IScimToken>();
  }

  async function touchScimTokenLastUsed(id: string | Types.ObjectId): Promise<void> {
    const cutoff = new Date(Date.now() - LAST_USED_THROTTLE_MS);
    await getModel().updateOne(
      { _id: id, $or: [{ lastUsedAt: { $lt: cutoff } }, { lastUsedAt: null }] },
      { $set: { lastUsedAt: new Date() } },
    );
  }

  return {
    createScimToken,
    findScimTokenByHash,
    listScimTokens,
    revokeScimToken,
    touchScimTokenLastUsed,
  };
}
