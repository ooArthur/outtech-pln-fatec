// packages/data-schemas/src/schema/brandingAsset.spec.ts
import brandingAssetSchema from './brandingAsset';

describe('brandingAssetSchema', () => {
  it('defines key, contentType, data, updatedAt', () => {
    const paths = brandingAssetSchema.paths;
    expect(paths.key).toBeDefined();
    expect(paths.contentType).toBeDefined();
    expect(paths.data).toBeDefined();
    expect((paths.data as unknown as { instance: string }).instance).toBe('Buffer');
  });
  it('requires key to be unique', () => {
    expect(
      (brandingAssetSchema.paths.key as unknown as { options: { unique: boolean } }).options.unique,
    ).toBe(true);
  });
});
