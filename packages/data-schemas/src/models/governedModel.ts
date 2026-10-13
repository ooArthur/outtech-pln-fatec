import type { Model } from 'mongoose';
import governedModelSchema from '~/schema/governedModel';
import type { IGovernedModel } from '~/types/governedModel';

export function createGovernedModelModel(
  mongoose: typeof import('mongoose'),
): Model<IGovernedModel> {
  return (
    mongoose.models.GovernedModel ||
    mongoose.model<IGovernedModel>('GovernedModel', governedModelSchema)
  );
}
