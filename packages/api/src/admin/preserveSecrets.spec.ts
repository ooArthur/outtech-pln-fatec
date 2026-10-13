import { preserveOpenIdProviderSecrets } from './ssoSecrets';

describe('preserveOpenIdProviderSecrets', () => {
  const existingOverrides = {
    ssoProviders: {
      openId: { clientSecret: 'v3:legacy-encrypted' },
      openIdProviders: [{ id: 'tnb', clientSecret: 'v3:tnb-encrypted' }],
    },
  };

  it('keeps a newly typed secret untouched', () => {
    const out = preserveOpenIdProviderSecrets(
      [{ id: 'tnb', clientSecret: 'new-plain' }],
      existingOverrides,
    ) as Array<{ clientSecret: string }>;
    expect(out[0].clientSecret).toBe('new-plain');
  });

  it('fills an empty secret from the existing provider with the same id', () => {
    const out = preserveOpenIdProviderSecrets(
      [{ id: 'tnb', clientSecret: '' }],
      existingOverrides,
    ) as Array<{ clientSecret: string }>;
    expect(out[0].clientSecret).toBe('v3:tnb-encrypted');
  });

  it('falls back to the legacy openId secret for the default provider', () => {
    const out = preserveOpenIdProviderSecrets(
      [{ id: 'default', isDefault: true, clientSecret: '' }],
      existingOverrides,
    ) as Array<{ clientSecret: string }>;
    expect(out[0].clientSecret).toBe('v3:legacy-encrypted');
  });

  it('leaves unknown ids with empty secret as-is and non-arrays untouched', () => {
    const out = preserveOpenIdProviderSecrets(
      [{ id: 'new-one', clientSecret: '' }],
      existingOverrides,
    ) as Array<{ clientSecret: string }>;
    expect(out[0].clientSecret).toBe('');
    expect(preserveOpenIdProviderSecrets('not-an-array', existingOverrides)).toBe('not-an-array');
  });
});
