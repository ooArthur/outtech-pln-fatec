import type { Model } from 'mongoose';
import brandingAssetSchema from '~/schema/brandingAsset';

/** Imagem de branding guardada no banco (logo, fundo), servida por chave. */
export interface IBrandingAsset {
  key: string;
  contentType: string;
  data: Buffer;
  createdAt?: Date;
  updatedAt?: Date;
}

export function createBrandingAssetModel(
  mongoose: typeof import('mongoose'),
): Model<IBrandingAsset> {
  return (
    mongoose.models.BrandingAsset ||
    mongoose.model<IBrandingAsset>('BrandingAsset', brandingAssetSchema)
  );
}
