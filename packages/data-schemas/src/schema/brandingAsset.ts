import { Schema } from 'mongoose';
import type { IBrandingAsset } from '~/models/brandingAsset';

const brandingAssetSchema: Schema<IBrandingAsset> = new Schema<IBrandingAsset>(
  {
    key: { type: String, required: true, unique: true, index: true },
    contentType: { type: String, required: true },
    data: { type: Buffer, required: true },
  },
  { timestamps: true },
);

export default brandingAssetSchema;
