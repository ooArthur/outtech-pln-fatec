import type { Model } from 'mongoose';
import scimTokenSchema from '~/schema/scimToken';
import type * as t from '~/types';

export function createScimTokenModel(mongoose: typeof import('mongoose')): Model<t.IScimToken> {
  return mongoose.models.ScimToken || mongoose.model<t.IScimToken>('ScimToken', scimTokenSchema);
}
