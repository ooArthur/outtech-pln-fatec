import { resolveSamlProviders, DEFAULT_SAML_PROVIDER_ID } from './samlProviders';

const readyEntry = (over: Record<string, unknown> = {}) => ({
  id: 'acme',
  name: 'Acme',
  enabled: true,
  entryPoint: 'https://idp.acme.com/sso',
  issuer: 'aihub-sp',
  cert: 'CERTDATA',
  ...over,
});

const env = {
  DOMAIN_SERVER: 'https://chat.example.com',
} as NodeJS.ProcessEnv;

describe('resolveSamlProviders', () => {
  it('returns empty when nothing configured', () => {
    expect(resolveSamlProviders(undefined, env)).toEqual([]);
  });

  it('list with ready entries wins over legacy', () => {
    const result = resolveSamlProviders(
      {
        saml: { enabled: true, entryPoint: 'x', issuer: 'y', cert: 'z' },
        samlProviders: [readyEntry()],
      },
      env,
    );
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('acme');
  });

  it('skips not-ready entries (missing cert)', () => {
    const result = resolveSamlProviders(
      { samlProviders: [readyEntry(), readyEntry({ id: 'beta', name: 'Beta', cert: '' })] },
      env,
    );
    expect(result.map((p) => p.id)).toEqual(['acme']);
  });

  it('first entry is default when none marked; default keeps legacy strategy name', () => {
    const result = resolveSamlProviders(
      { samlProviders: [readyEntry(), readyEntry({ id: 'beta', name: 'Beta' })] },
      env,
    );
    expect(result[0].isDefault).toBe(true);
    expect(result[0].strategyName).toBe('saml');
    expect(result[1].strategyName).toBe('saml:beta');
  });

  it('isDefault flag wins over position', () => {
    const result = resolveSamlProviders(
      {
        samlProviders: [readyEntry(), readyEntry({ id: 'beta', name: 'Beta', isDefault: true })],
      },
      env,
    );
    expect(result.find((p) => p.id === 'beta')?.isDefault).toBe(true);
    expect(result.find((p) => p.id === 'beta')?.strategyName).toBe('saml');
    expect(result.find((p) => p.id === 'acme')?.strategyName).toBe('saml:acme');
  });

  it('callbackUrl: default uses SAML_CALLBACK_URL, named uses parameterized path', () => {
    const result = resolveSamlProviders(
      { samlProviders: [readyEntry(), readyEntry({ id: 'beta', name: 'Beta' })] },
      { ...env, SAML_CALLBACK_URL: 'https://chat.example.com/oauth/saml/callback' },
    );
    expect(result[0].callbackUrl).toBe('https://chat.example.com/oauth/saml/callback');
    expect(result[1].callbackUrl).toBe('https://chat.example.com/oauth/saml/beta/callback');
  });

  it('default callbackUrl falls back to DOMAIN_SERVER path when env unset', () => {
    const result = resolveSamlProviders({ samlProviders: [readyEntry()] }, env);
    expect(result[0].callbackUrl).toBe('https://chat.example.com/oauth/saml/callback');
  });

  it('legacy fallback: db fields win over env, field by field', () => {
    const result = resolveSamlProviders(
      { saml: { enabled: true, entryPoint: 'https://db-idp/sso', issuer: '', cert: '' } },
      {
        ...env,
        SAML_ENTRY_POINT: 'https://env-idp/sso',
        SAML_ISSUER: 'env-issuer',
        SAML_CERT: 'ENVCERT',
      },
    );
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe(DEFAULT_SAML_PROVIDER_ID);
    expect(result[0].entryPoint).toBe('https://db-idp/sso');
    expect(result[0].issuer).toBe('env-issuer');
    expect(result[0].cert).toBe('ENVCERT');
    expect(result[0].strategyName).toBe('saml');
  });

  it('legacy env-only works without db config', () => {
    const result = resolveSamlProviders(undefined, {
      ...env,
      SAML_ENTRY_POINT: 'https://env-idp/sso',
      SAML_ISSUER: 'env-issuer',
      SAML_CERT: 'ENVCERT',
      SAML_BUTTON_LABEL: 'Login corporativo',
    });
    expect(result).toHaveLength(1);
    expect(result[0].buttonLabel).toBe('Login corporativo');
  });

  it('legacy returns empty when required fields missing', () => {
    expect(resolveSamlProviders(undefined, { ...env, SAML_ENTRY_POINT: 'x' })).toEqual([]);
  });

  it('normalizes email domains and maps claims with env fallback', () => {
    const result = resolveSamlProviders(
      {
        samlProviders: [readyEntry({ emailDomains: [' Acme.COM '], emailClaim: 'mail' })],
      },
      { ...env, SAML_USERNAME_CLAIM: 'uid' },
    );
    expect(result[0].emailDomains).toEqual(['acme.com']);
    expect(result[0].claims.email).toBe('mail');
    expect(result[0].claims.username).toBe('uid');
  });

  /**
   * Endurecimento do SAML do upstream (v0.8.8) por provedor: o emissor esperado é do IdP de
   * cada provedor. A env descreve só o IdP da env.
   */
  describe('emissor do IdP e formato de NameID', () => {
    const envIdp = {
      ...env,
      SAML_ENTRY_POINT: 'https://env-idp/sso',
      SAML_ISSUER: 'env-issuer',
      SAML_CERT: 'ENVCERT',
      SAML_IDP_ISSUER: ' https://env-idp/metadata ',
      SAML_NAME_ID_FORMAT: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
    } as NodeJS.ProcessEnv;

    it('provedor da env usa SAML_IDP_ISSUER e SAML_NAME_ID_FORMAT (aparados)', () => {
      const [provider] = resolveSamlProviders(undefined, envIdp);
      expect(provider.idpIssuer).toBe('https://env-idp/metadata');
      expect(provider.nameIdFormat).toBe('urn:oasis:names:tc:SAML:2.0:nameid-format:persistent');
    });

    it('provedor legado com o certificado do painel não herda o emissor da env', () => {
      const [provider] = resolveSamlProviders(
        { saml: { enabled: true, entryPoint: 'https://db-idp/sso', issuer: 'sp', cert: 'DBCERT' } },
        envIdp,
      );
      expect(provider.cert).toBe('DBCERT');
      expect(provider.idpIssuer).toBeUndefined();
      expect(provider.nameIdFormat).toBeUndefined();
    });

    it('provedor legado do painel sem certificado próprio confia no IdP da env', () => {
      const [provider] = resolveSamlProviders(
        { saml: { enabled: true, entryPoint: 'https://db-idp/sso', issuer: 'sp', cert: '' } },
        envIdp,
      );
      expect(provider.cert).toBe('ENVCERT');
      expect(provider.idpIssuer).toBe('https://env-idp/metadata');
    });

    it('provedores da lista usam o próprio idpIssuer e nunca o da env', () => {
      const result = resolveSamlProviders(
        {
          samlProviders: [
            readyEntry({ idpIssuer: '  https://idp.acme.com/entity  ' }),
            readyEntry({ id: 'beta', name: 'Beta' }),
          ],
        },
        envIdp,
      );
      expect(result[0].idpIssuer).toBe('https://idp.acme.com/entity');
      expect(result[1].idpIssuer).toBeUndefined();
      for (const provider of result) {
        expect(provider.nameIdFormat).toBeUndefined();
      }
    });

    it('idpIssuer só com espaços conta como ausente', () => {
      const [provider] = resolveSamlProviders(
        { samlProviders: [readyEntry({ idpIssuer: '   ' })] },
        env,
      );
      expect(provider.idpIssuer).toBeUndefined();
    });
  });
});
