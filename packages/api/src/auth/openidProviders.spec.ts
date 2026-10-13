import { resolveOpenIdProviders, DEFAULT_OPENID_PROVIDER_ID } from './openidProviders';

const env = {
  DOMAIN_SERVER: 'https://chat.example.com',
} as NodeJS.ProcessEnv;

const provider = (over: Record<string, unknown> = {}) => ({
  id: 'tnb',
  name: 'TNB',
  enabled: true,
  isDefault: false,
  clientId: 'cid',
  clientSecret: 'secret',
  issuer: 'https://login.microsoftonline.com/t1/v2.0',
  emailDomains: ['TNB.com.br '],
  ...over,
});

describe('resolveOpenIdProviders', () => {
  it('returns [] when nothing is configured', () => {
    expect(resolveOpenIdProviders(undefined, env)).toEqual([]);
    expect(resolveOpenIdProviders({}, env)).toEqual([]);
  });

  it('normalizes a ready list entry (domains lowercased, strategy/callback derived)', () => {
    const [p] = resolveOpenIdProviders({ openIdProviders: [provider()] }, env);
    expect(p.id).toBe('tnb');
    expect(p.isDefault).toBe(true); // único pronto vira default
    expect(p.strategyName).toBe('openid');
    expect(p.callbackUrl).toBe('https://chat.example.com/oauth/openid/callback');
    expect(p.emailDomains).toEqual(['tnb.com.br']);
    expect(p.scope).toBe('openid profile email');
  });

  it('non-default providers get namespaced strategy and per-provider callback', () => {
    const list = resolveOpenIdProviders(
      {
        openIdProviders: [
          provider({ isDefault: true }),
          provider({ id: 'tenante', name: 'Tenante', emailDomains: [] }),
        ],
      },
      env,
    );
    const tenante = list.find((p) => p.id === 'tenante')!;
    expect(tenante.strategyName).toBe('openid:tenante');
    expect(tenante.callbackUrl).toBe('https://chat.example.com/oauth/openid/tenante/callback');
  });

  it('skips disabled and incomplete entries', () => {
    const list = resolveOpenIdProviders(
      {
        openIdProviders: [
          provider({ enabled: false }),
          provider({ id: 'noid', clientId: '' }),
          provider({ id: 'ok', isDefault: true }),
        ],
      },
      env,
    );
    expect(list.map((p) => p.id)).toEqual(['ok']);
  });

  it('skips entries with reserved or invalid ids', () => {
    const list = resolveOpenIdProviders(
      { openIdProviders: [provider({ id: 'callback' }), provider({ id: 'UPPER' })] },
      env,
    );
    expect(list).toEqual([]);
  });

  it('falls back to legacy db openId as the default provider when list is empty', () => {
    const [p] = resolveOpenIdProviders(
      {
        openId: {
          enabled: true,
          clientId: 'legacy-id',
          clientSecret: 'legacy-secret',
          issuer: 'https://legacy.example.com',
          buttonLabel: 'Entrar com SSO',
        },
        openIdProviders: [],
      },
      env,
    );
    expect(p.id).toBe(DEFAULT_OPENID_PROVIDER_ID);
    expect(p.isDefault).toBe(true);
    expect(p.strategyName).toBe('openid');
    expect(p.clientId).toBe('legacy-id');
  });

  it('falls back to env vars when neither list nor db legacy are enabled', () => {
    const [p] = resolveOpenIdProviders({}, {
      ...env,
      OPENID_CLIENT_ID: 'env-id',
      OPENID_CLIENT_SECRET: 'env-secret',
      OPENID_ISSUER: 'https://env.example.com',
      OPENID_CALLBACK_URL: '/oauth/openid/callback',
    } as NodeJS.ProcessEnv);
    expect(p.clientId).toBe('env-id');
    expect(p.strategyName).toBe('openid');
  });

  describe('cliente público com PKCE (provedor padrão)', () => {
    const base = {
      ...env,
      OPENID_CLIENT_ID: 'env-id',
      OPENID_ISSUER: 'https://env.example.com',
    } as NodeJS.ProcessEnv;

    it('sem segredo e sem PKCE, não há provedor', () => {
      expect(resolveOpenIdProviders({}, base)).toEqual([]);
    });

    it('sem segredo e com OPENID_USE_PKCE=true, vale como cliente público', () => {
      const [p] = resolveOpenIdProviders({}, { ...base, OPENID_USE_PKCE: 'true' });
      expect(p.clientId).toBe('env-id');
      expect(p.clientSecret).toBeUndefined();
    });

    it('segredo só com espaços conta como ausente', () => {
      expect(resolveOpenIdProviders({}, { ...base, OPENID_CLIENT_SECRET: '   ' })).toEqual([]);
      const [p] = resolveOpenIdProviders(
        {},
        { ...base, OPENID_CLIENT_SECRET: '   ', OPENID_USE_PKCE: 'true' },
      );
      expect(p.clientSecret).toBeUndefined();
    });

    it('a lista do painel continua exigindo segredo em cada provedor', () => {
      const list = resolveOpenIdProviders(
        { openIdProviders: [provider({ clientSecret: '' })] },
        { ...base, OPENID_USE_PKCE: 'true' },
      );
      expect(list.map((p) => p.id)).toEqual([DEFAULT_OPENID_PROVIDER_ID]);
    });
  });
});
