import { Schema } from 'mongoose';
import type { IGovernedModel } from '~/types/governedModel';

const governedModelSchema: Schema<IGovernedModel> = new Schema<IGovernedModel>(
  {
    resourceType: { type: String, enum: ['model', 'endpoint'], required: true },
    endpoint: { type: String, required: true, index: true },
    modelId: { type: String },
    label: { type: String },
    tenantId: { type: String, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);

// One governance entry per (resourceType, endpoint, modelId, tenant).
governedModelSchema.index(
  { resourceType: 1, endpoint: 1, modelId: 1, tenantId: 1 },
  { unique: true },
);

export default governedModelSchema;
