import { Schema } from 'mongoose';
import type { IScimToken } from '~/types';

const scimTokenSchema: Schema<IScimToken> = new Schema<IScimToken>(
  {
    name: { type: String, required: true },
    tokenHash: { type: String, required: true, unique: true, index: true },
    tokenPrefix: { type: String, required: true },
    active: { type: Boolean, default: true },
    lastUsedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

export default scimTokenSchema;
