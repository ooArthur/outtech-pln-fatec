// --- Mocks ---
jest.mock('fs');
jest.mock('path');
jest.mock('node-fetch');
jest.mock('@node-saml/passport-saml');
jest.mock('@librechat/data-schemas', () => ({
  logger: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
  hashToken: jest.fn().mockResolvedValue('hashed-token'),
}));
jest.mock('~/models', () => ({
  findUser: jest.fn(),
  createUser: jest.fn(),
  updateUser: jest.fn(),
  setUserTenantId: jest.fn(),
  claimSamlIdentity: jest.fn(),
}));
jest.mock('~/server/services/Config', () => ({
  config: {
    registration: {
      socialLogins: ['saml'],
    },
  },
  getAppConfig: jest.fn().mockResolvedValue({}),
}));
jest.mock('@librechat/api', () => ({
  isEmailDomainAllowed: jest.fn(() => true),
  getBalanceConfig: jest.fn(() => ({
    tokenCredits: 1000,
    startBalance: 1000,
  })),
  getAvatarFileStrategy: jest.fn((config, fallbackStrategy) => {
    const { FileSources } = jest.requireActual('librechat-data-provider');
    if (config?.fileStrategies) {
      return config.fileStrategies.avatar ?? config.fileStrategies.default ?? config.fileStrategy;
    }
    return config?.fileStrategy ?? fallbackStrategy ?? FileSources.local;
  }),
  getAvatarSaveParams: jest.fn((strategy, params) => {
    const { FileSources } = jest.requireActual('librechat-data-provider');
    return strategy === FileSources.s3 || strategy === FileSources.cloudfront
      ? { ...params, basePath: 'avatars' }
      : params;
  }),
  resolveAppConfigForUser: jest.fn(async (_getAppConfig, _user) => ({})),
  resolveSamlProviders: jest.fn(),
  resolveSamlSubject: jest.fn((profile) => ({ nameID: profile.nameID })),
  isSingleTenantMode: jest.fn(() => false),
  TRANSIENT_SAML_NAME_ID_FORMAT: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient',
}));
jest.mock('~/server/services/Config/EndpointService', () => ({
  config: {},
}));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(() => ({
    saveBuffer: jest.fn().mockResolvedValue('/fake/path/to/avatar.png'),
  })),
}));
jest.mock('~/server/services/Files/images/avatar', () => ({
  resizeAvatar: jest.fn().mockResolvedValue(Buffer.from('safe avatar')),
}));
jest.mock('~/config/paths', () => ({
  root: '/fake/root/path',
}));

const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');
const { Strategy: SamlStrategy } = require('@node-saml/passport-saml');
const { FileSources } = require('librechat-data-provider');
const { findUser } = require('~/models');
const { resolveAppConfigForUser } = require('@librechat/api');
const { resizeAvatar } = require('~/server/services/Files/images/avatar');
const { getAppConfig } = require('~/server/services/Config');
const { setupSaml, getCertificateContent } = require('./samlStrategy');

// Configure fs mock
jest.mocked(fs).existsSync = jest.fn();
jest.mocked(fs).statSync = jest.fn();
jest.mocked(fs).readFileSync = jest.fn();

const verifyCallbacks = new Map();
SamlStrategy.mockImplementation((options, verify) => {
  const strategyName = options.callbackUrl?.includes('/api/admin/') ? 'samlAdmin' : 'saml';
  verifyCallbacks.set(strategyName, verify);
  return { name: strategyName, options, verify };
});

describe('getCertificateContent', () => {
  const certWithHeader = `-----BEGIN CERTIFICATE-----
MIIDazCCAlOgAwIBAgIUKhXaFJGJJPx466rlwYORIsqCq7MwDQYJKoZIhvcNAQEL
BQAwRTELMAkGA1UEBhMCQVUxEzARBgNVBAgMClNvbWUtU3RhdGUxITAfBgNVBAoM
GEludGVybmV0IFdpZGdpdHMgUHR5IEx0ZDAeFw0yNTAzMDQwODUxNTJaFw0yNjAz
MDQwODUxNTJaMEUxCzAJBgNVBAYTAkFVMRMwEQYDVQQIDApTb21lLVN0YXRlMSEw
HwYDVQQKDBhJbnRlcm5ldCBXaWRnaXRzIFB0eSBMdGQwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQCWP09NZg0xaRiLpNygCVgV3M+4RFW2S0c5X/fg/uFT
O5MfaVYzG5GxzhXzWRB8RtNPsxX/nlbPsoUroeHbz+SABkOsNEv6JuKRH4VXRH34
VzjazVkPAwj+N4WqsC/Wo4EGGpKIGeGi8Zed4yvMqoTyE3mrS19fY0nMHT62wUwS
GMm2pAQdAQePZ9WY7A5XOA1IoxW2Zh2Oxaf1p59epBkZDhoxSMu8GoSkvK27Km4A
4UXftzdg/wHNPrNirmcYouioHdmrOtYxPjrhUBQ74AmE1/QK45B6wEgirKH1A1AW
6C+ApLwpBMvy9+8Gbyvc8G18W3CjdEVKmAeWb9JUedSXAgMBAAGjUzBRMB0GA1Ud
DgQWBBRxpaqBx8VDLLc8IkHATujj8IOs6jAfBgNVHSMEGDAWgBRxpaqBx8VDLLc8
IkHATujj8IOs6jAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUAA4IBAQBc
Puk6i+yowwGccB3LhfxZ+Fz6s6/Lfx6bP/Hy4NYOxmx2/awGBgyfp1tmotjaS9Cf
FWd67LuEru4TYtz12RNMDBF5ypcEfibvb3I8O6igOSQX/Jl5D2pMChesZxhmCift
Qp09T41MA8PmHf1G9oMG0A3ZnjKDG5ebaJNRFImJhMHsgh/TP7V3uZy7YHTgopKX
Hv63V3Uo3Oihav29Q7urwmf7Ly7X7J2WE86/w3vRHi5dhaWWqEqxmnAXl+H+sG4V
meeVRI332bg1Nuy8KnnX8v3ZeJzMBkAhzvSr6Ri96R0/Un/oEFwVC5jDTq8sXVn6
u7wlOSk+oFzDIO/UILIA
-----END CERTIFICATE-----`;

  const certWithoutHeader = certWithHeader
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');

  it('should throw an error if SAML_CERT is not set', () => {
    process.env.SAML_CERT;
    expect(() => getCertificateContent(process.env.SAML_CERT)).toThrow(
      'Invalid input: SAML_CERT must be a string.',
    );
  });

  it('should throw an error if SAML_CERT is empty', () => {
    process.env.SAML_CERT = '';
    expect(() => getCertificateContent(process.env.SAML_CERT)).toThrow(
      'Invalid cert: SAML_CERT must be a valid file path or certificate string.',
    );
  });

  it('should load cert from an environment variable if it is a single-line string(with header)', () => {
    process.env.SAML_CERT = certWithHeader;

    const actual = getCertificateContent(process.env.SAML_CERT);
    expect(actual).toBe(certWithHeader);
  });

  it('should load cert from an environment variable if it is a single-line string(with no header)', () => {
    process.env.SAML_CERT = certWithoutHeader;

    const actual = getCertificateContent(process.env.SAML_CERT);
    expect(actual).toBe(certWithoutHeader);
  });

  it('should throw an error if SAML_CERT is a single-line string (with header, no newline characters)', () => {
    process.env.SAML_CERT = certWithHeader.replace(/\n/g, '');
    expect(() => getCertificateContent(process.env.SAML_CERT)).toThrow(
      'Invalid cert: SAML_CERT must be a valid file path or certificate string.',
    );
  });

  it('should load cert from a relative file path if SAML_CERT is valid', () => {
    process.env.SAML_CERT = 'test.pem';
    const resolvedPath = '/absolute/path/to/test.pem';

    path.isAbsolute.mockReturnValue(false);
    path.join.mockReturnValue(resolvedPath);
    path.normalize.mockReturnValue(resolvedPath);

    fs.existsSync.mockReturnValue(true);
    fs.statSync.mockReturnValue({ isFile: () => true });
    fs.readFileSync.mockReturnValue(certWithHeader);

    const actual = getCertificateContent(process.env.SAML_CERT);
    expect(actual).toBe(certWithHeader);
  });

  it('should load cert from an absolute file path if SAML_CERT is valid', () => {
    process.env.SAML_CERT = '/absolute/path/to/test.pem';

    path.isAbsolute.mockReturnValue(true);
    path.normalize.mockReturnValue(process.env.SAML_CERT);

    fs.existsSync.mockReturnValue(true);
    fs.statSync.mockReturnValue({ isFile: () => true });
    fs.readFileSync.mockReturnValue(certWithHeader);

    const actual = getCertificateContent(process.env.SAML_CERT);
    expect(actual).toBe(certWithHeader);
  });

  it('should throw an error if the file does not exist', () => {
    process.env.SAML_CERT = 'missing.pem';
    const resolvedPath = '/absolute/path/to/missing.pem';

    path.isAbsolute.mockReturnValue(false);
    path.join.mockReturnValue(resolvedPath);
    path.normalize.mockReturnValue(resolvedPath);

    fs.existsSync.mockReturnValue(false);

    expect(() => getCertificateContent(process.env.SAML_CERT)).toThrow(
      'Invalid cert: SAML_CERT must be a valid file path or certificate string.',
    );
  });

  it('should throw an error if the file is not readable', () => {
    process.env.SAML_CERT = 'unreadable.pem';
    const resolvedPath = '/absolute/path/to/unreadable.pem';

    path.isAbsolute.mockReturnValue(false);
    path.join.mockReturnValue(resolvedPath);
    path.normalize.mockReturnValue(resolvedPath);

    fs.existsSync.mockReturnValue(true);
    fs.statSync.mockReturnValue({ isFile: () => true });
    fs.readFileSync.mockImplementation(() => {
      throw new Error('Permission denied');
    });

    expect(() => getCertificateContent(process.env.SAML_CERT)).toThrow(
      'Error reading certificate file: Permission denied',
    );
  });
});

describe('setupSaml', () => {
  // Helper to wrap the verify callback in a promise
  const validate = (profile, strategyName = 'saml') =>
    new Promise((resolve, reject) => {
      verifyCallbacks.get(strategyName)(profile, (err, user, details) => {
        if (err) {
          reject(err);
        } else {
          resolve({ user, details });
        }
      });
    });

  const baseProfile = {
    nameID: 'saml-1234',
    email: 'test@example.com',
    given_name: 'First',
    family_name: 'Last',
    name: 'My Full Name',
    username: 'flast',
    picture: 'https://example.com/avatar.png',
    custom_name: 'custom',
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    verifyCallbacks.clear();

    // Configure mocks
    const { findUser, createUser, updateUser, claimSamlIdentity } = require('~/models');
    findUser.mockResolvedValue(null);
    createUser.mockImplementation(async (userData) => ({
      _id: 'mock-user-id',
      ...userData,
    }));
    updateUser.mockImplementation(async (id, userData) => ({
      _id: id,
      ...userData,
    }));
    claimSamlIdentity.mockImplementation(async (id, samlId, userData) => {
      const result = findUser.mock.results[findUser.mock.results.length - 1];
      const existingUser = result ? await result.value : {};
      return { ...existingUser, _id: id, ...userData, samlId };
    });

    const cert = `
-----BEGIN CERTIFICATE-----
MIIDazCCAlOgAwIBAgIUKhXaFJGJJPx466rlwYORIsqCq7MwDQYJKoZIhvcNAQEL
BQAwRTELMAkGA1UEBhMCQVUxEzARBgNVBAgMClNvbWUtU3RhdGUxITAfBgNVBAoM
GEludGVybmV0IFdpZGdpdHMgUHR5IEx0ZDAeFw0yNTAzMDQwODUxNTJaFw0yNjAz
MDQwODUxNTJaMEUxCzAJBgNVBAYTAkFVMRMwEQYDVQQIDApTb21lLVN0YXRlMSEw
HwYDVQQKDBhJbnRlcm5ldCBXaWRnaXRzIFB0eSBMdGQwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQCWP09NZg0xaRiLpNygCVgV3M+4RFW2S0c5X/fg/uFT
O5MfaVYzG5GxzhXzWRB8RtNPsxX/nlbPsoUroeHbz+SABkOsNEv6JuKRH4VXRH34
VzjazVkPAwj+N4WqsC/Wo4EGGpKIGeGi8Zed4yvMqoTyE3mrS19fY0nMHT62wUwS
GMm2pAQdAQePZ9WY7A5XOA1IoxW2Zh2Oxaf1p59epBkZDhoxSMu8GoSkvK27Km4A
4UXftzdg/wHNPrNirmcYouioHdmrOtYxPjrhUBQ74AmE1/QK45B6wEgirKH1A1AW
6C+ApLwpBMvy9+8Gbyvc8G18W3CjdEVKmAeWb9JUedSXAgMBAAGjUzBRMB0GA1Ud
DgQWBBRxpaqBx8VDLLc8IkHATujj8IOs6jAfBgNVHSMEGDAWgBRxpaqBx8VDLLc8
IkHATujj8IOs6jAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUAA4IBAQBc
Puk6i+yowwGccB3LhfxZ+Fz6s6/Lfx6bP/Hy4NYOxmx2/awGBgyfp1tmotjaS9Cf
FWd67LuEru4TYtz12RNMDBF5ypcEfibvb3I8O6igOSQX/Jl5D2pMChesZxhmCift
Qp09T41MA8PmHf1G9oMG0A3ZnjKDG5ebaJNRFImJhMHsgh/TP7V3uZy7YHTgopKX
Hv63V3Uo3Oihav29Q7urwmf7Ly7X7J2WE86/w3vRHi5dhaWWqEqxmnAXl+H+sG4V
meeVRI332bg1Nuy8KnnX8v3ZeJzMBkAhzvSr6Ri96R0/Un/oEFwVC5jDTq8sXVn6
u7wlOSk+oFzDIO/UILIA
-----END CERTIFICATE-----
    `;

    // Reset environment variables
    process.env.SAML_ENTRY_POINT = 'https://example.com/saml';
    process.env.SAML_ISSUER = 'saml-issuer';
    process.env.SAML_CERT = cert;
    process.env.SAML_CALLBACK_URL = '/oauth/saml/callback';
    delete process.env.SAML_EMAIL_CLAIM;
    delete process.env.SAML_USERNAME_CLAIM;
    delete process.env.SAML_GIVEN_NAME_CLAIM;
    delete process.env.SAML_FAMILY_NAME_CLAIM;
    delete process.env.SAML_PICTURE_CLAIM;
    delete process.env.SAML_NAME_CLAIM;
    delete process.env.SAML_NAME_ID_FORMAT;
    delete process.env.SAML_IDP_ISSUER;

    resizeAvatar.mockResolvedValue(Buffer.from('safe avatar'));

    // Mock resolveSamlProviders to return a provider based on the envs above
    const { resolveSamlProviders } = require('@librechat/api');
    resolveSamlProviders.mockReturnValue([
      {
        id: 'default',
        name: 'Default SAML',
        isDefault: true,
        entryPoint: process.env.SAML_ENTRY_POINT,
        issuer: process.env.SAML_ISSUER,
        cert: process.env.SAML_CERT,
        emailDomains: [],
        claims: {
          email: process.env.SAML_EMAIL_CLAIM,
          username: process.env.SAML_USERNAME_CLAIM,
          givenName: process.env.SAML_GIVEN_NAME_CLAIM,
          familyName: process.env.SAML_FAMILY_NAME_CLAIM,
          picture: process.env.SAML_PICTURE_CLAIM,
          name: process.env.SAML_NAME_CLAIM,
        },
        strategyName: 'saml',
        callbackUrl: process.env.SAML_CALLBACK_URL,
      },
    ]);

    await setupSaml();
  });

  it('should create a new user with correct username when username claim exists', async () => {
    const profile = { ...baseProfile };
    const { user } = await validate(profile);

    expect(user.username).toBe(profile.username);
    expect(user.provider).toBe('saml');
    expect(user.samlId).toBe(profile.nameID);
    expect(user.email).toBe(profile.email);
    expect(user.name).toBe(`${profile.given_name} ${profile.family_name}`);
  });

  /**
   * O Entra manda o `userPrincipalName` como Name ID e o `mail` como claim de
   * e-mail. O SCIM provisiona com `userName` = UPN, então o `email` gravado no
   * banco é o UPN. Quando os dois atributos diferem — o caso do TNB — o fallback
   * por e-mail não casa e a pessoa ganha uma segunda conta no primeiro login,
   * separada da que foi provisionada (grupos, tenant e histórico ficam na outra).
   */
  it('adota a conta provisionada por SCIM quando o Name ID casa com o e-mail gravado', async () => {
    const { findUser, createUser } = require('~/models');
    const provisionada = {
      _id: 'scim-user-id',
      provider: 'saml',
      email: 'bfeliciano@tnb.com.br',
      idOnTheSource: 'bfeliciano',
      username: 'bfeliciano',
    };
    findUser.mockImplementation(async (query) => {
      if (query.email === provisionada.email) {
        return provisionada;
      }
      return null;
    });

    const { user } = await validate({
      ...baseProfile,
      nameID: 'bfeliciano@tnb.com.br',
      email: 'brunofeliciano@tnb.com.br',
    });

    expect(createUser).not.toHaveBeenCalled();
    expect(user._id).toBe('scim-user-id');
  });

  /**
   * O Acme autentica exclusivamente por SAML/Entra. Enquanto
   * `ldapStrategy` e `openidStrategy` gravavam `lastLogin`, esta estratégia não
   * gravava — então a coluna "Último Login" do painel não tinha dado real para
   * mostrar em produção (num levantamento, 8 de 3.854 contas com o campo
   * preenchido, contra 184 pessoas que mandaram mensagem no mesmo período).
   */
  describe('lastLogin', () => {
    it('grava lastLogin no login de usuário existente', async () => {
      const { findUser, claimSamlIdentity } = require('~/models');
      findUser.mockResolvedValue({
        _id: 'existing-user-id',
        provider: 'saml',
        email: baseProfile.email,
        samlId: baseProfile.nameID,
      });

      const antes = Date.now();
      const { user } = await validate({ ...baseProfile });
      const depois = Date.now();

      expect(user.lastLogin).toBeInstanceOf(Date);
      expect(user.lastLogin.getTime()).toBeGreaterThanOrEqual(antes);
      expect(user.lastLogin.getTime()).toBeLessThanOrEqual(depois);
      // Tem que ser PERSISTIDO, não só ficar no objeto em memória da sessão: vai no mesmo
      // `$set` atômico do vínculo do NameID (v0.8.8).
      const [, , payload] = claimSamlIdentity.mock.calls.at(-1);
      expect(payload.lastLogin).toBeInstanceOf(Date);
    });

    it('grava lastLogin também no primeiro login, que cria a conta', async () => {
      const { createUser } = require('~/models');

      const { user } = await validate({ ...baseProfile });

      expect(user.lastLogin).toBeInstanceOf(Date);
      const [payload] = createUser.mock.calls.at(-1);
      expect(payload.lastLogin).toBeInstanceOf(Date);
    });
  });

  /**
   * Sem tenantId o usuário não recebe a configuração da empresa dele: catálogo de
   * modelos, branding e escopo do painel admin ficam todos no padrão. Como o Acme
   * loga por SAML, derivar aqui é o que liga o multi-tenant — o openidStrategy já
   * faz o mesmo.
   */
  describe('derivação de tenant a partir do domínio de e-mail', () => {
    const { clearTenantDomainCache } = require('~/server/utils/tenantDomains');

    beforeEach(() => {
      process.env.TENANT_DOMAIN_MAP = '{"tnb.com.br":"tnb","tenante.com.br":"tenante"}';
      clearTenantDomainCache();
    });

    afterEach(() => {
      delete process.env.TENANT_DOMAIN_MAP;
      clearTenantDomainCache();
    });

    it('carimba o tenant no usuário novo quando o domínio está mapeado', async () => {
      const { createUser } = require('~/models');
      const profile = { ...baseProfile, email: 'alguem@tnb.com.br' };

      const { user } = await validate(profile);

      expect(createUser).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'alguem@tnb.com.br', tenantId: 'tnb' }),
        expect.anything(),
        true,
        true,
      );
      expect(user.tenantId).toBe('tnb');
    });

    it('não inventa tenant quando o domínio não está no mapa', async () => {
      const { createUser } = require('~/models');
      const profile = { ...baseProfile, email: 'alguem@terceiro.com.br' };

      await validate(profile);

      expect(createUser).toHaveBeenCalledWith(
        expect.not.objectContaining({ tenantId: expect.anything() }),
        expect.anything(),
        true,
        true,
      );
    });

    /**
     * O updateUser comum NÃO consegue gravar tenantId: o guarda de isolamento tira
     * o campo do $set quando não há contexto de tenant ativo, que é sempre o caso
     * neste ponto pré-autenticação. Por isso a persistência tem que passar pelo
     * setUserTenantId, que roda como sistema.
     */
    it('persiste o tenant de usuário existente que ainda não tem, via setUserTenantId', async () => {
      const { findUser, setUserTenantId } = require('~/models');
      findUser.mockResolvedValue({
        _id: 'usuario-existente',
        email: 'antigo@tenante.com.br',
        provider: 'saml',
        samlId: 'saml-1234',
        samlProviderId: 'default',
      });

      const { user } = await validate({ ...baseProfile, email: 'antigo@tenante.com.br' });

      expect(setUserTenantId).toHaveBeenCalledWith('usuario-existente', 'tenante');
      expect(user.tenantId).toBe('tenante');
    });

    it('não sobrescreve o tenant de quem já tem um', async () => {
      const { findUser, setUserTenantId } = require('~/models');
      findUser.mockResolvedValue({
        _id: 'usuario-existente',
        email: 'alguem@tnb.com.br',
        provider: 'saml',
        samlId: 'saml-1234',
        samlProviderId: 'default',
        tenantId: 'holding-legado',
      });

      const { user } = await validate({ ...baseProfile, email: 'alguem@tnb.com.br' });

      expect(setUserTenantId).not.toHaveBeenCalled();
      expect(user.tenantId).toBe('holding-legado');
    });
  });

  it('should use given_name as username when username claim is missing', async () => {
    const profile = { ...baseProfile };
    delete profile.username;
    const expectUsername = profile.given_name;

    const { user } = await validate(profile);

    expect(user.username).toBe(expectUsername);
    expect(user.provider).toBe('saml');
  });

  it('should use email as username when username and given_name are missing', async () => {
    const profile = { ...baseProfile };
    delete profile.username;
    delete profile.given_name;
    const expectUsername = profile.email;

    const { user } = await validate(profile);

    expect(user.username).toBe(expectUsername);
    expect(user.provider).toBe('saml');
  });

  it('should override username with SAML_USERNAME_CLAIM when set', async () => {
    process.env.SAML_USERNAME_CLAIM = 'nameID';
    const { resolveSamlProviders } = require('@librechat/api');
    resolveSamlProviders.mockReturnValueOnce([
      {
        id: 'default',
        name: 'Default SAML',
        isDefault: true,
        entryPoint: process.env.SAML_ENTRY_POINT,
        issuer: process.env.SAML_ISSUER,
        cert: process.env.SAML_CERT,
        emailDomains: [],
        claims: { username: 'nameID' },
        strategyName: 'saml',
        callbackUrl: process.env.SAML_CALLBACK_URL,
      },
    ]);
    await setupSaml();
    const profile = { ...baseProfile };

    const { user } = await validate(profile);

    expect(user.username).toBe(profile.nameID);
    expect(user.provider).toBe('saml');
  });

  it('should set the full name correctly when given_name and family_name exist', async () => {
    const profile = { ...baseProfile };
    const expectedFullName = `${profile.given_name} ${profile.family_name}`;

    const { user } = await validate(profile);

    expect(user.name).toBe(expectedFullName);
  });

  it('should set the full name correctly when given_name exist', async () => {
    const profile = { ...baseProfile };
    delete profile.family_name;
    const expectedFullName = profile.given_name;

    const { user } = await validate(profile);

    expect(user.name).toBe(expectedFullName);
  });

  it('should set the full name correctly when family_name exist', async () => {
    const profile = { ...baseProfile };
    delete profile.given_name;
    const expectedFullName = profile.family_name;

    const { user } = await validate(profile);

    expect(user.name).toBe(expectedFullName);
  });

  it('should set the full name correctly when username exist', async () => {
    const profile = { ...baseProfile };
    delete profile.family_name;
    delete profile.given_name;
    const expectedFullName = profile.username;

    const { user } = await validate(profile);

    expect(user.name).toBe(expectedFullName);
  });

  it('should set the full name correctly when email only exist', async () => {
    const profile = { ...baseProfile };
    delete profile.family_name;
    delete profile.given_name;
    delete profile.username;
    const expectedFullName = profile.email;

    const { user } = await validate(profile);

    expect(user.name).toBe(expectedFullName);
  });

  it('should set the full name correctly with SAML_NAME_CLAIM when set', async () => {
    process.env.SAML_NAME_CLAIM = 'custom_name';
    const { resolveSamlProviders } = require('@librechat/api');
    resolveSamlProviders.mockReturnValueOnce([
      {
        id: 'default',
        name: 'Default SAML',
        isDefault: true,
        entryPoint: process.env.SAML_ENTRY_POINT,
        issuer: process.env.SAML_ISSUER,
        cert: process.env.SAML_CERT,
        emailDomains: [],
        claims: { name: 'custom_name' },
        strategyName: 'saml',
        callbackUrl: process.env.SAML_CALLBACK_URL,
      },
    ]);
    await setupSaml();
    const profile = { ...baseProfile };
    const expectedFullName = profile.custom_name;

    const { user } = await validate(profile);

    expect(user.name).toBe(expectedFullName);
  });

  it('should update an existing user on login', async () => {
    // Set up findUser to return an existing user with saml provider
    const { findUser } = require('~/models');
    const existingUser = {
      _id: 'existing-user-id',
      provider: 'saml',
      email: baseProfile.email,
      samlId: '',
      username: 'oldusername',
      name: 'Old Name',
    };
    findUser.mockResolvedValue(existingUser);

    const profile = { ...baseProfile };
    const { user } = await validate(profile);

    expect(user.provider).toBe('saml');
    expect(user.samlId).toBe(baseProfile.nameID);
    expect(user.username).toBe(baseProfile.username);
    expect(user.name).toBe(`${baseProfile.given_name} ${baseProfile.family_name}`);
    expect(user.email).toBe(baseProfile.email);
  });

  it('should preserve a matching NameID binding', async () => {
    const { findUser, claimSamlIdentity } = require('~/models');
    const existingUser = {
      _id: 'existing-user-id',
      provider: 'saml',
      email: baseProfile.email,
      samlId: baseProfile.nameID,
    };
    findUser.mockResolvedValueOnce(existingUser);

    const { user } = await validate(baseProfile);

    expect(user.samlId).toBe(baseProfile.nameID);
    expect(claimSamlIdentity).toHaveBeenCalledWith(
      existingUser._id,
      baseProfile.nameID,
      expect.objectContaining({ username: baseProfile.username }),
    );
  });

  it('should atomically bind a legacy SAML account found by email', async () => {
    const { findUser, claimSamlIdentity } = require('~/models');
    const existingUser = {
      _id: 'legacy-user-id',
      provider: 'saml',
      email: baseProfile.email,
    };
    findUser.mockResolvedValueOnce(null).mockResolvedValueOnce(existingUser);

    const { user } = await validate(baseProfile);

    expect(user.samlId).toBe(baseProfile.nameID);
    expect(claimSamlIdentity).toHaveBeenCalledWith(
      existingUser._id,
      baseProfile.nameID,
      expect.objectContaining({ username: baseProfile.username }),
    );
  });

  it('should reject a concurrent first-time binding that loses the atomic claim', async () => {
    const { findUser, updateUser, claimSamlIdentity } = require('~/models');
    const existingUser = {
      _id: 'legacy-user-id',
      provider: 'saml',
      email: baseProfile.email,
    };
    findUser.mockResolvedValueOnce(null).mockResolvedValueOnce(existingUser);
    claimSamlIdentity.mockResolvedValueOnce(null);

    const result = await validate(baseProfile);

    expect(result.user).toBe(false);
    expect(result.details.message).toBe(require('librechat-data-provider').ErrorTypes.AUTH_FAILED);
    expect(updateUser).not.toHaveBeenCalled();
  });

  it.each([undefined, '', '   '])('should reject an invalid NameID value: %p', async (nameID) => {
    const { findUser, claimSamlIdentity } = require('~/models');
    const { resolveSamlSubject } = require('@librechat/api');
    resolveSamlSubject.mockReturnValueOnce({ error: 'missing_name_id' });

    const result = await validate({ ...baseProfile, nameID });

    expect(result.user).toBe(false);
    expect(result.details.message).toBe(require('librechat-data-provider').ErrorTypes.AUTH_FAILED);
    expect(findUser).not.toHaveBeenCalled();
    expect(claimSamlIdentity).not.toHaveBeenCalled();
  });

  it('should reject a transient NameID', async () => {
    const { findUser } = require('~/models');
    const { resolveSamlSubject } = require('@librechat/api');
    resolveSamlSubject.mockReturnValueOnce({ error: 'transient_name_id' });
    const result = await validate({
      ...baseProfile,
      nameIDFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient',
    });

    expect(result.user).toBe(false);
    expect(result.details.message).toBe(require('librechat-data-provider').ErrorTypes.AUTH_FAILED);
    expect(findUser).not.toHaveBeenCalled();
  });

  it('should reject an assertion from a different IdP issuer when configured', async () => {
    const { findUser } = require('~/models');
    const { resolveSamlSubject, resolveSamlProviders } = require('@librechat/api');
    /* AI Hub: o emissor esperado é o do IdP do provedor (`idpIssuer`; no provedor da env, o
     * `SAML_IDP_ISSUER` — ver samlProviders.spec.ts). */
    const [atual] = resolveSamlProviders();
    resolveSamlProviders.mockReturnValueOnce([{ ...atual, idpIssuer: 'https://idp.example.com' }]);
    await setupSaml();
    resolveSamlSubject.mockReturnValueOnce({ error: 'issuer_mismatch' });

    const result = await validate({ ...baseProfile, issuer: 'https://other-idp.example.com' });

    expect(result.user).toBe(false);
    expect(result.details.message).toBe(require('librechat-data-provider').ErrorTypes.AUTH_FAILED);
    expect(findUser).not.toHaveBeenCalled();
    expect(resolveSamlSubject).toHaveBeenCalledWith(
      expect.objectContaining({ issuer: 'https://other-idp.example.com' }),
      'https://idp.example.com',
    );
  });

  it('should reject an email match bound to a different NameID', async () => {
    const { findUser, updateUser, claimSamlIdentity } = require('~/models');
    const existingUser = {
      _id: 'existing-user-id',
      provider: 'saml',
      email: baseProfile.email,
      samlId: 'original-name-id',
    };
    findUser.mockResolvedValueOnce(null).mockResolvedValueOnce(existingUser);

    const result = await validate(baseProfile);

    expect(result.user).toBe(false);
    expect(result.details.message).toBe(require('librechat-data-provider').ErrorTypes.AUTH_FAILED);
    expect(updateUser).not.toHaveBeenCalled();
    expect(claimSamlIdentity).not.toHaveBeenCalled();
  });

  it('should enforce the NameID binding for the admin SAML callback', async () => {
    const { findUser, claimSamlIdentity } = require('~/models');
    const existingUser = {
      _id: 'existing-admin-id',
      provider: 'saml',
      email: baseProfile.email,
      samlId: 'original-name-id',
    };
    findUser.mockResolvedValueOnce(null).mockResolvedValueOnce(existingUser);

    const result = await validate(baseProfile, 'samlAdmin');

    expect(result.user).toBe(false);
    expect(result.details.message).toBe(require('librechat-data-provider').ErrorTypes.AUTH_FAILED);
    expect(claimSamlIdentity).not.toHaveBeenCalled();
  });

  it('should block login when email exists with different provider', async () => {
    // Set up findUser to return a user with different provider
    const { findUser } = require('~/models');
    const existingUser = {
      _id: 'existing-user-id',
      provider: 'google',
      email: baseProfile.email,
      googleId: 'some-google-id',
      username: 'existinguser',
      name: 'Existing User',
    };
    findUser.mockResolvedValue(existingUser);

    const profile = { ...baseProfile };
    const result = await validate(profile);

    expect(result.user).toBe(false);
    expect(result.details.message).toBe(require('librechat-data-provider').ErrorTypes.AUTH_FAILED);
  });

  /**
   * O bloqueio acima é correto, mas o diagnóstico era caro: o log dizia apenas
   * "already exists with provider openid", em nível info. Num tenant com SAML +
   * provisionamento SCIM, TODOS os usuários caem aqui — o SCIM os cria com o
   * provider do deploy — e a mensagem não indicava onde mexer.
   *
   * A pista que separa os dois casos é a credencial vinculada: quem realmente
   * logou por outro método tem `<provider>Id` preenchido; quem só foi
   * provisionado, não.
   */
  it('blames SCIM_USER_PROVIDER when the blocked account has no credential for its provider', async () => {
    const { logger } = require('@librechat/data-schemas');
    const { findUser } = require('~/models');
    findUser.mockResolvedValue({
      _id: 'scim-provisioned-id',
      provider: 'openid',
      email: baseProfile.email,
      // sem openidId: a conta nunca autenticou por OIDC, só foi provisionada
    });

    const result = await validate({ ...baseProfile });

    expect(result.user).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('SCIM_USER_PROVIDER'));
  });

  it('does not blame SCIM when the account really belongs to another provider', async () => {
    const { logger } = require('@librechat/data-schemas');
    const { findUser } = require('~/models');
    findUser.mockResolvedValue({
      _id: 'google-user-id',
      provider: 'google',
      email: baseProfile.email,
      googleId: 'some-google-id',
    });

    const result = await validate({ ...baseProfile });

    expect(result.user).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.not.stringContaining('SCIM_USER_PROVIDER'));
  });

  it('should process and save the avatar through the shared avatar path if picture is provided', async () => {
    const { getStrategyFunctions } = require('~/server/services/Files/strategies');
    const profile = { ...baseProfile };

    const { user } = await validate(profile);
    const strategyResult =
      getStrategyFunctions.mock.results[getStrategyFunctions.mock.results.length - 1];
    const { saveBuffer } = strategyResult.value;
    const [saveParams] = saveBuffer.mock.calls[0];

    expect(resizeAvatar).toHaveBeenCalledWith({
      userId: 'mock-user-id',
      input: 'https://example.com/avatar.png',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(saveParams).toEqual(
      expect.objectContaining({
        fileName: 'hashed-token.png',
        userId: 'mock-user-id',
        buffer: expect.any(Buffer),
      }),
    );
    expect(saveParams).not.toHaveProperty('basePath');
    expect(user.avatar).toBe('/fake/path/to/avatar.png');
  });

  it('continues login when shared avatar processing rejects the picture URL', async () => {
    const { getStrategyFunctions } = require('~/server/services/Files/strategies');
    const profile = { ...baseProfile };
    resizeAvatar.mockRejectedValueOnce(new Error('avatar processing failed'));

    const { user } = await validate(profile);

    expect(user).toBeTruthy();
    expect(user.avatar).toBeUndefined();
    expect(getStrategyFunctions).not.toHaveBeenCalled();
  });

  it('uses the configured SAML picture claim for shared avatar processing', async () => {
    /* Aqui as claims vêm do provedor resolvido (`resolveSamlProviders`, com fallback para
     * SAML_PICTURE_CLAIM), que este arquivo moca: a claim configurada entra pelo provedor. */
    const { resolveSamlProviders } = require('@librechat/api');
    const [atual] = resolveSamlProviders();
    resolveSamlProviders.mockReturnValueOnce([
      { ...atual, claims: { ...atual.claims, picture: 'avatar_url' } },
    ]);
    await setupSaml();

    const profile = {
      ...baseProfile,
      picture: 'https://example.com/ignored.png',
      avatar_url: 'https://idp.example.com/custom-avatar.png',
    };

    await validate(profile);

    expect(resizeAvatar).toHaveBeenCalledWith({
      userId: 'mock-user-id',
      input: 'https://idp.example.com/custom-avatar.png',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('should pass the configured NameID format to both SAML strategies', async () => {
    const { resolveSamlProviders } = require('@librechat/api');
    const [atual] = resolveSamlProviders();
    resolveSamlProviders.mockReturnValueOnce([
      {
        ...atual,
        nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
        idpIssuer: 'https://idp.example.com',
      },
    ]);

    await setupSaml();

    const calls = SamlStrategy.mock.calls.slice(-2);
    for (const [options] of calls) {
      expect(options).toEqual(
        expect.objectContaining({
          identifierFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
        }),
      );
    }
  });

  it('should refuse to configure a transient NameID format', async () => {
    const { logger } = require('@librechat/data-schemas');
    const { resolveSamlProviders } = require('@librechat/api');
    const [atual] = resolveSamlProviders();
    resolveSamlProviders.mockReturnValueOnce([
      { ...atual, nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient' },
    ]);
    const callCount = SamlStrategy.mock.calls.length;

    await setupSaml();

    /* Nem a estratégia do provedor nem a `samlAdmin` (que só sobe com o padrão registrado). */
    expect(SamlStrategy).toHaveBeenCalledTimes(callCount);
    expect(logger.error).toHaveBeenCalledWith(
      '[samlStrategy] Failed to configure provider "default"',
      expect.objectContaining({
        message: 'SAML_NAME_ID_FORMAT must provide a stable, non-transient identifier',
      }),
    );
  });

  it('should not log raw NameID or profile attributes', async () => {
    const { logger } = require('@librechat/data-schemas');
    const sensitiveValue = 'sensitive-profile-attribute';

    await validate({ ...baseProfile, sensitiveAttribute: sensitiveValue });

    const logOutput = JSON.stringify([
      ...logger.info.mock.calls,
      ...logger.debug.mock.calls,
      ...logger.warn.mock.calls,
      ...logger.error.mock.calls,
    ]);
    expect(logOutput).not.toContain(baseProfile.nameID);
    expect(logOutput).not.toContain(sensitiveValue);
  });

  it('should save CloudFront SAML avatars under the shared avatar prefix', async () => {
    const { getStrategyFunctions } = require('~/server/services/Files/strategies');
    getAppConfig.mockResolvedValueOnce({ fileStrategies: { avatar: FileSources.cloudfront } });
    const profile = { ...baseProfile };

    const { user } = await validate(profile);
    const strategyResult =
      getStrategyFunctions.mock.results[getStrategyFunctions.mock.results.length - 1];
    const { saveBuffer } = strategyResult.value;
    const [saveParams] = saveBuffer.mock.calls[0];

    expect(getStrategyFunctions).toHaveBeenLastCalledWith(FileSources.cloudfront);
    expect(resizeAvatar).toHaveBeenCalledWith({
      userId: 'mock-user-id',
      input: 'https://example.com/avatar.png',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(saveParams).toEqual(
      expect.objectContaining({
        basePath: 'avatars',
        fileName: 'hashed-token.png',
        userId: 'mock-user-id',
      }),
    );
    expect(user.avatar).toBe('/fake/path/to/avatar.png');
  });

  it('should not attempt to download avatar if picture is not provided', async () => {
    const profile = { ...baseProfile };
    delete profile.picture;

    await validate(profile);

    expect(fetch).not.toHaveBeenCalled();
    expect(resizeAvatar).not.toHaveBeenCalled();
  });

  it('should pass the found user to resolveAppConfigForUser', async () => {
    const existingUser = {
      _id: 'tenant-user-id',
      provider: 'saml',
      samlId: 'saml-1234',
      email: 'test@example.com',
      tenantId: 'tenant-c',
      role: 'USER',
    };
    findUser.mockResolvedValue(existingUser);

    const profile = { ...baseProfile };
    await validate(profile);

    expect(resolveAppConfigForUser).toHaveBeenCalledWith(getAppConfig, existingUser);
  });

  it('should use baseConfig for new SAML user without calling resolveAppConfigForUser', async () => {
    const profile = { ...baseProfile };
    await validate(profile);

    expect(resolveAppConfigForUser).not.toHaveBeenCalled();
    expect(getAppConfig).toHaveBeenCalledWith({ baseOnly: true });
  });

  it('should block login when tenant config restricts the domain', async () => {
    const { isEmailDomainAllowed } = require('@librechat/api');
    const existingUser = {
      _id: 'tenant-blocked',
      provider: 'saml',
      samlId: 'saml-1234',
      email: 'test@example.com',
      tenantId: 'tenant-restrict',
      role: 'USER',
    };
    findUser.mockResolvedValue(existingUser);
    resolveAppConfigForUser.mockResolvedValue({
      registration: { allowedDomains: ['other.com'] },
    });
    isEmailDomainAllowed.mockReturnValueOnce(true).mockReturnValueOnce(false);

    const profile = { ...baseProfile };
    const { user } = await validate(profile);
    expect(user).toBe(false);
  });
});

describe('SAML provider registry', () => {
  const passport = require('passport');
  const provider = (over = {}) => ({
    id: 'acme',
    name: 'Acme',
    isDefault: true,
    entryPoint: 'https://idp.acme.com/sso',
    issuer: 'aihub-sp',
    // base64 válido para getCertificateContent
    cert: 'QUJDREVGR0g=',
    emailDomains: [],
    claims: {},
    strategyName: 'saml',
    callbackUrl: 'https://chat.example.com/oauth/saml/callback',
    ...over,
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('registers one strategy per provider + samlAdmin from default', async () => {
    const { registerSamlProviders } = require('~/strategies/samlStrategy');
    const useSpy = jest.spyOn(passport, 'use');
    registerSamlProviders([
      provider(),
      provider({ id: 'beta', isDefault: false, strategyName: 'saml:beta' }),
    ]);
    const names = useSpy.mock.calls.map((c) => c[0]);
    expect(names).toContain('saml');
    expect(names).toContain('saml:beta');
    expect(names).toContain('samlAdmin');
  });

  it('unregisters removed providers on re-register', async () => {
    const { registerSamlProviders } = require('~/strategies/samlStrategy');
    const unuseSpy = jest.spyOn(passport, 'unuse').mockImplementation(() => passport);
    registerSamlProviders([
      provider(),
      provider({ id: 'beta', isDefault: false, strategyName: 'saml:beta' }),
    ]);
    registerSamlProviders([provider()]);
    expect(unuseSpy).toHaveBeenCalledWith('saml:beta');
  });

  it('a provider with invalid cert is skipped without breaking others', async () => {
    const { registerSamlProviders } = require('~/strategies/samlStrategy');
    const useSpy = jest.spyOn(passport, 'use');
    registerSamlProviders([
      provider({ id: 'bad', isDefault: false, strategyName: 'saml:bad', cert: '!!not-a-cert!!' }),
      provider(),
    ]);
    const names = useSpy.mock.calls.map((c) => c[0]);
    expect(names).not.toContain('saml:bad');
    expect(names).toContain('saml');
  });

  it('getSamlProvider returns registered entry and null for unknown', async () => {
    const { registerSamlProviders, getSamlProvider } = require('~/strategies/samlStrategy');
    registerSamlProviders([provider()]);
    expect(getSamlProvider('acme')).toEqual(expect.objectContaining({ strategyName: 'saml' }));
    expect(getSamlProvider('nope')).toBeNull();
  });

  it('refreshSamlProviders is a no-op when fingerprint unchanged', async () => {
    const { refreshSamlProviders } = require('~/strategies/samlStrategy');
    const { getAppConfig } = require('~/server/services/Config');
    getAppConfig.mockResolvedValue({
      ssoProviders: { samlProviders: [] },
    });
    const useSpy = jest.spyOn(passport, 'use');
    await refreshSamlProviders();
    const callsAfterFirst = useSpy.mock.calls.length;
    await refreshSamlProviders();
    expect(useSpy.mock.calls.length).toBe(callsAfterFirst);
  });

  describe('cross-IdP takeover guards (email fallback)', () => {
    const callbacksByStrategy = new Map();

    beforeEach(async () => {
      callbacksByStrategy.clear();
      jest.clearAllMocks();

      SamlStrategy.mockImplementation((options, verify) => {
        callbacksByStrategy.set(options.callbackUrl, verify);
        return { name: 'saml', options, verify };
      });

      const cert = `
-----BEGIN CERTIFICATE-----
MIIDazCCAlOgAwIBAgIUKhXaFJGJJPx466rlwYORIsqCq7MwDQYJKoZIhvcNAQEL
BQAwRTELMAkGA1UEBhMCQVUxEzARBgNVBAgMClNvbWUtU3RhdGUxITAfBgNVBAoM
GEludGVybmV0IFdpZGdpdHMgUHR5IEx0ZDAeFw0yNTAzMDQwODUxNTJaFw0yNjAz
MDQwODUxNTJaMEUxCzAJBgNVBAYTAkFVMRMwEQYDVQQIDApTb21lLVN0YXRlMSEw
HwYDVQQKDBhJbnRlcm5ldCBXaWRnaXRzIFB0eSBMdGQwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQCWP09NZg0xaRiLpNygCVgV3M+4RFW2S0c5X/fg/uFT
O5MfaVYzG5GxzhXzWRB8RtNPsxX/nlbPsoUroeHbz+SABkOsNEv6JuKRH4VXRH34
VzjazVkPAwj+N4WqsC/Wo4EGGpKIGeGi8Zed4yvMqoTyE3mrS19fY0nMHT62wUwS
GMm2pAQdAQePZ9WY7A5XOA1IoxW2Zh2Oxaf1p59epBkZDhoxSMu8GoSkvK27Km4A
4UXftzdg/wHNPrNirmcYouioHdmrOtYxPjrhUBQ74AmE1/QK45B6wEgirKH1A1AW
6C+ApLwpBMvy9+8Gbyvc8G18W3CjdEVKmAeWb9JUedSXAgMBAAGjUzBRMB0GA1Ud
DgQWBBRxpaqBx8VDLLc8IkHATujj8IOs6jAfBgNVHSMEGDAWgBRxpaqBx8VDLLc8
IkHATujj8IOs6jAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUAA4IBAQBc
Puk6i+yowwGccB3LhfxZ+Fz6s6/Lfx6bP/Hy4NYOxmx2/awGBgyfp1tmotjaS9Cf
FWd67LuEru4TYtz12RNMDBF5ypcEfibvb3I8O6igOSQX/Jl5D2pMChesZxhmCift
Qp09T41MA8PmHf1G9oMG0A3ZnjKDG5ebaJNRFImJhMHsgh/TP7V3uZy7YHTgopKX
Hv63V3Uo3Oihav29Q7urwmf7Ly7X7J2WE86/w3vRHi5dhaWWqEqxmnAXl+H+sG4V
meeVRI332bg1Nuy8KnnX8v3ZeJzMBkAhzvSr6Ri96R0/Un/oEFwVC5jDTq8sXVn6
u7wlOSk+oFzDIO/UILIA
-----END CERTIFICATE-----
      `.trim();

      process.env.SAML_ENTRY_POINT = 'https://example.com/saml';
      process.env.SAML_ISSUER = 'saml-issuer';
      process.env.SAML_CERT = cert;
      process.env.SAML_CALLBACK_URL = '/oauth/saml/callback';

      fetch.mockResolvedValue({
        ok: true,
        buffer: jest.fn().mockResolvedValue(Buffer.from('img')),
      });

      const { findUser, createUser, updateUser, claimSamlIdentity } = require('~/models');
      findUser.mockResolvedValue(null);
      createUser.mockImplementation(async (userData) => ({ _id: 'new-id', ...userData }));
      updateUser.mockImplementation(async (id, userData) => ({ _id: id, ...userData }));
      claimSamlIdentity.mockImplementation(async (id, samlId, userData) => {
        const result = findUser.mock.results[findUser.mock.results.length - 1];
        const existingUser = result ? await result.value : {};
        return { ...existingUser, _id: id, ...userData, samlId };
      });

      const { resolveSamlProviders } = require('@librechat/api');
      resolveSamlProviders.mockReturnValue([
        {
          id: 'acme',
          name: 'ACME IdP',
          isDefault: false,
          entryPoint: 'https://acme.example.com/saml',
          issuer: 'acme-issuer',
          idpIssuer: 'https://idp.acme.example.com/entity',
          cert,
          emailDomains: [],
          claims: {},
          strategyName: 'saml:acme',
          callbackUrl: '/oauth/saml/callback/acme',
        },
        {
          id: 'default',
          name: 'Default SAML',
          isDefault: true,
          entryPoint: process.env.SAML_ENTRY_POINT,
          issuer: process.env.SAML_ISSUER,
          cert: process.env.SAML_CERT,
          emailDomains: ['example.com'],
          claims: {},
          strategyName: 'saml',
          callbackUrl: process.env.SAML_CALLBACK_URL,
        },
      ]);

      await setupSaml();
    });

    const validateWith = (providerId) => {
      const { getSamlProvider } = require('~/strategies/samlStrategy');
      return (profile) =>
        new Promise((resolve, reject) => {
          const entry = getSamlProvider(providerId);
          if (!entry) {
            reject(new Error(`No provider for ${providerId}`));
            return;
          }
          const callback = callbacksByStrategy.get(entry.provider.callbackUrl);
          if (!callback) {
            reject(new Error(`No callback found for ${entry.provider.callbackUrl}`));
            return;
          }
          callback(profile, (err, user, details) => {
            if (err) reject(err);
            else resolve({ user, details });
          });
        });
    };

    it('rejects email fallback when user has different samlProviderId', async () => {
      const { findUser } = require('~/models');
      const existingUser = {
        _id: 'alice',
        provider: 'saml',
        samlId: 'alice-at-other',
        samlProviderId: 'other',
        email: 'alice@example.com',
        username: 'alice',
      };
      findUser.mockImplementation(async (query) => {
        if (query.email === existingUser.email) return existingUser;
        return null;
      });

      const profile = {
        nameID: 'new-saml-id',
        email: 'alice@example.com',
        given_name: 'Alice',
        family_name: 'Attack',
      };
      const result = await validateWith('acme')(profile);

      expect(result.user).toBe(false);
      expect(result.details.message).toBe(
        require('librechat-data-provider').ErrorTypes.AUTH_FAILED,
      );
      expect(findUser).toHaveBeenCalledWith(
        expect.objectContaining({ samlId: profile.nameID, samlProviderId: 'acme' }),
      );
      const { updateUser, claimSamlIdentity } = require('~/models');
      expect(updateUser).not.toHaveBeenCalled();
      expect(claimSamlIdentity).not.toHaveBeenCalled();
    });

    /* O endurecimento do upstream vale POR provedor: cada um confere o emissor do próprio IdP. */
    it('checks the assertion issuer against the IdP of the provider used to log in', async () => {
      const { resolveSamlSubject } = require('@librechat/api');
      const profile = { nameID: 'acme-user', email: 'user@acme.example.com', given_name: 'A' };

      await validateWith('acme')(profile);
      await validateWith('default')(profile);

      expect(resolveSamlSubject).toHaveBeenNthCalledWith(
        1,
        profile,
        'https://idp.acme.example.com/entity',
      );
      expect(resolveSamlSubject).toHaveBeenNthCalledWith(2, profile, undefined);
    });

    it('adopts saml legacy user (no samlProviderId) via default provider email fallback', async () => {
      const { findUser, claimSamlIdentity } = require('~/models');
      /* Conta sem vínculo nenhum (provisionada, nunca logou por SAML): o padrão adota pelo e-mail. */
      const legacyUser = {
        _id: 'legacy',
        provider: 'saml',
        samlProviderId: undefined,
        email: 'legacy@example.com',
        username: 'legacy',
      };
      findUser.mockImplementation(async (query) => {
        if (query.email === legacyUser.email) return legacyUser;
        return null;
      });

      const profile = {
        nameID: 'new-saml-id-default',
        email: 'legacy@example.com',
        given_name: 'Legacy',
        family_name: 'User',
      };
      const result = await validateWith('default')(profile);

      expect(result.user).toBeTruthy();
      expect(result.user._id).toBe('legacy');
      expect(claimSamlIdentity).toHaveBeenCalledWith(
        'legacy',
        profile.nameID,
        expect.objectContaining({ samlProviderId: 'default' }),
      );
    });

    it('adopts a pre-multi-IdP user by its NameID via the default provider', async () => {
      const { findUser, claimSamlIdentity } = require('~/models');
      const legacyUser = {
        _id: 'legacy-nameid',
        provider: 'saml',
        samlId: 'legacy-name-id',
        samlProviderId: undefined,
        email: 'legacy-nameid@example.com',
      };
      findUser.mockImplementation(async (query) => {
        if (query.samlId === legacyUser.samlId && !('samlProviderId' in query)) {
          return legacyUser;
        }
        return null;
      });

      const result = await validateWith('default')({
        nameID: 'legacy-name-id',
        email: 'legacy-nameid@example.com',
        given_name: 'Legacy',
      });

      expect(result.user._id).toBe('legacy-nameid');
      expect(claimSamlIdentity).toHaveBeenCalledWith(
        'legacy-nameid',
        'legacy-name-id',
        expect.objectContaining({ samlProviderId: 'default' }),
      );
    });

    it('refuses a legacy user found by email that is bound to a different NameID', async () => {
      const { findUser, claimSamlIdentity } = require('~/models');
      const legacyUser = {
        _id: 'legacy-bound',
        provider: 'saml',
        samlId: 'old-saml-id',
        samlProviderId: undefined,
        email: 'legacy-bound@example.com',
      };
      findUser.mockImplementation(async (query) => {
        if (query.email === legacyUser.email) return legacyUser;
        return null;
      });

      const result = await validateWith('default')({
        nameID: 'new-saml-id-default',
        email: 'legacy-bound@example.com',
        given_name: 'Legacy',
      });

      expect(result.user).toBe(false);
      expect(result.details.message).toBe(
        require('librechat-data-provider').ErrorTypes.AUTH_FAILED,
      );
      expect(claimSamlIdentity).not.toHaveBeenCalled();
    });

    it('rejects saml legacy user via non-default provider email fallback', async () => {
      const { findUser } = require('~/models');
      const legacyUser = {
        _id: 'legacy2',
        provider: 'saml',
        samlId: 'old-id',
        samlProviderId: undefined,
        email: 'legacy2@example.com',
        username: 'legacy2',
      };
      findUser.mockImplementation(async (query) => {
        if (query.email === legacyUser.email) return legacyUser;
        return null;
      });

      const profile = {
        nameID: 'attacker-id',
        email: 'legacy2@example.com',
        given_name: 'Attacker',
        family_name: 'Non-Default',
      };
      const result = await validateWith('acme')(profile);

      expect(result.user).toBe(false);
      expect(result.details.message).toBe(
        require('librechat-data-provider').ErrorTypes.AUTH_FAILED,
      );
      const { updateUser } = require('~/models');
      expect(updateUser).not.toHaveBeenCalled();
    });

    /* Multiempresa + vários IdPs + provedor sem `emailDomains`: o IdP afirma qualquer e-mail, então
     * a conta de outra empresa (provisionada, sem NameID) não pode ser adotada só por ele. */
    describe('adoption by email without emailDomains (multi-tenant, several IdPs)', () => {
      const registerWithoutDomains = async () => {
        const { resolveSamlProviders } = require('@librechat/api');
        const base = resolveSamlProviders.mock.results[0].value;
        resolveSamlProviders.mockReturnValue(base.map((p) => ({ ...p, emailDomains: [] })));
        await setupSaml();
      };

      const provisioned = {
        _id: 'other-tenant-user',
        provider: 'saml',
        email: 'victim@other.example.com',
        username: 'victim',
        tenantId: 'other',
      };
      const asserted = {
        nameID: 'attacker-name-id',
        email: 'victim@other.example.com',
        given_name: 'Attacker',
      };

      it('refuses to adopt an unbound account found by the asserted email', async () => {
        await registerWithoutDomains();
        const { findUser, claimSamlIdentity } = require('~/models');
        findUser.mockImplementation(async (query) =>
          query.email === provisioned.email ? provisioned : null,
        );

        const result = await validateWith('default')(asserted);

        expect(result.user).toBe(false);
        expect(result.details.message).toBe(
          require('librechat-data-provider').ErrorTypes.AUTH_FAILED,
        );
        expect(claimSamlIdentity).not.toHaveBeenCalled();
      });

      it('refuses to adopt an unbound account found by the NameID used as email', async () => {
        await registerWithoutDomains();
        const { findUser, claimSamlIdentity } = require('~/models');
        findUser.mockImplementation(async (query) =>
          query.email === provisioned.email ? provisioned : null,
        );

        const result = await validateWith('default')({
          nameID: provisioned.email,
          email: 'someone-else@example.com',
          given_name: 'Attacker',
        });

        expect(result.user).toBe(false);
        expect(claimSamlIdentity).not.toHaveBeenCalled();
      });

      it('still logs in an account already bound to the same NameID', async () => {
        await registerWithoutDomains();
        const { findUser, claimSamlIdentity } = require('~/models');
        const bound = { ...provisioned, samlId: asserted.nameID, samlProviderId: 'default' };
        findUser.mockImplementation(async (query) =>
          query.samlId === bound.samlId && query.samlProviderId === 'default' ? bound : null,
        );

        const result = await validateWith('default')(asserted);

        expect(result.user).toBeTruthy();
        expect(claimSamlIdentity).toHaveBeenCalledWith(
          'other-tenant-user',
          asserted.nameID,
          expect.objectContaining({ samlProviderId: 'default' }),
        );
      });

      it('adopts by email when the provider declares emailDomains', async () => {
        const { findUser, claimSamlIdentity } = require('~/models');
        findUser.mockImplementation(async (query) =>
          query.email === provisioned.email ? provisioned : null,
        );
        const { resolveSamlProviders } = require('@librechat/api');
        const base = resolveSamlProviders.mock.results[0].value;
        resolveSamlProviders.mockReturnValue(
          base.map((p) => ({ ...p, emailDomains: ['other.example.com'] })),
        );
        await setupSaml();

        const result = await validateWith('default')(asserted);

        expect(result.user).toBeTruthy();
        expect(claimSamlIdentity).toHaveBeenCalledWith(
          'other-tenant-user',
          asserted.nameID,
          expect.objectContaining({ samlProviderId: 'default' }),
        );
      });

      it('adopts by email in single-tenant mode', async () => {
        const { isSingleTenantMode } = require('@librechat/api');
        isSingleTenantMode.mockReturnValue(true);
        try {
          await registerWithoutDomains();
          const { findUser, claimSamlIdentity } = require('~/models');
          findUser.mockImplementation(async (query) =>
            query.email === provisioned.email ? provisioned : null,
          );

          const result = await validateWith('default')(asserted);

          expect(result.user).toBeTruthy();
          expect(claimSamlIdentity).toHaveBeenCalled();
        } finally {
          isSingleTenantMode.mockReturnValue(false);
        }
      });
    });
  });
});
