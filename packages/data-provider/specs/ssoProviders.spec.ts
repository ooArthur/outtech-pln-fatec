import { configSchema } from '../src/config';

const ssoSchema = configSchema.shape.ssoProviders;

const validProvider = {
  id: 'tnb',
  name: 'TNB',
  enabled: true,
  isDefault: true,
  clientId: 'cid',
  clientSecret: 'secret',
  issuer: 'https://login.microsoftonline.com/tenant/v2.0',
  emailDomains: ['tnb.com.br'],
};

describe('ssoProviders.openIdProviders', () => {
  it('accepts a valid provider list', () => {
    const result = ssoSchema.safeParse({ openIdProviders: [validProvider] });
    expect(result.success).toBe(true);
  });

  it('rejects reserved provider ids', () => {
    const result = ssoSchema.safeParse({
      openIdProviders: [{ ...validProvider, id: 'callback' }],
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid id format (uppercase/slash)', () => {
    const result = ssoSchema.safeParse({
      openIdProviders: [{ ...validProvider, id: 'TNB/prod' }],
    });
    expect(result.success).toBe(false);
  });

  it('rejects duplicate provider ids', () => {
    const result = ssoSchema.safeParse({
      openIdProviders: [validProvider, { ...validProvider, isDefault: false }],
    });
    expect(result.success).toBe(false);
  });

  it('rejects more than one isDefault', () => {
    const result = ssoSchema.safeParse({
      openIdProviders: [
        validProvider,
        { ...validProvider, id: 'tenante', emailDomains: ['tenante.com.br'] },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('rejects duplicate email domains across providers', () => {
    const result = ssoSchema.safeParse({
      openIdProviders: [
        validProvider,
        { ...validProvider, id: 'other', isDefault: false, emailDomains: ['TNB.com.br'] },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('keeps legacy openId object valid alongside the list', () => {
    const result = ssoSchema.safeParse({
      openId: { enabled: true, clientId: 'a', clientSecret: 'b', issuer: 'https://x' },
      openIdProviders: [],
    });
    expect(result.success).toBe(true);
  });
});
