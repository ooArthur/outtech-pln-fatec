import type { Document, Types } from 'mongoose';

export interface IScimToken extends Document {
  _id: Types.ObjectId;
  name: string;
  tokenHash: string;
  tokenPrefix: string;
  active: boolean;
  lastUsedAt?: Date;
  createdBy: Types.ObjectId;
  tenantId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}
