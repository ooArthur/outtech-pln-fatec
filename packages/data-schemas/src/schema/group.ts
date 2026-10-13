import { Schema } from 'mongoose';
import type { IGroup, TenantResolutionMetadata } from '~/types';

const tenantResolutionSchema = new Schema<TenantResolutionMetadata>(
  {
    source: { type: String, required: true },
    checkedAt: { type: Date, required: true },
    previousTenantId: { type: String },
    mismatchCount: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const groupSchema: Schema<IGroup> = new Schema<IGroup>(
  {
    name: {
      type: String,
      required: true,
      index: true,
    },
    description: {
      type: String,
      required: false,
    },
    email: {
      type: String,
      required: false,
      index: true,
    },
    avatar: {
      type: String,
      required: false,
    },
    memberIds: [
      {
        type: String,
        required: false,
      },
    ],
    source: {
      type: String,
      enum: ['local', 'entra', 'scim'],
      default: 'local',
    },
    /** External ID (e.g., Entra ID) */
    idOnTheSource: {
      type: String,
      sparse: true,
      index: true,
      required: function (this: IGroup) {
        return this.source !== 'local';
      },
    },
    tenantId: {
      type: String,
      index: true,
    },
    tenantResolution: {
      type: tenantResolutionSchema,
      required: false,
      default: undefined,
    },
  },
  { timestamps: true },
);

groupSchema.index(
  { idOnTheSource: 1, source: 1, tenantId: 1 },
  {
    unique: true,
    partialFilterExpression: { idOnTheSource: { $exists: true } },
  },
);
groupSchema.index({ memberIds: 1, tenantId: 1 });

export default groupSchema;
