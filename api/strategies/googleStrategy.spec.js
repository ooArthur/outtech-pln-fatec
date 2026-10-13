const { Strategy: GoogleStrategy } = require('passport-google-oauth20');
const { getAppConfig } = require('~/server/services/Config');
const { decryptSsoSecret, createOAuthStateStore } = require('@librechat/api');

jest.mock('passport-google-oauth20', () => ({
  Strategy: jest.fn(),
}));
jest.mock('./socialLogin', () => () => jest.fn());
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(),
}));
jest.mock('@librechat/api', () => ({
  decryptSsoSecret: jest.fn((v) =>
    typeof v === 'string' && v.startsWith('v3:') ? 'DECRYPTED_SECRET' : v,
  ),
  createOAuthStateStore: jest.fn((options) => ({ stateStore: options })),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));

const googleStrategy = require('./googleStrategy');

describe('googleStrategy — DB config (painel admin) with env fallback', () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...OLD_ENV };
    process.env.DOMAIN_SERVER = 'https://hub.example.com';
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.GOOGLE_CALLBACK_URL;
  });

  afterAll(() => {
    process.env = OLD_ENV;
  });

  it('uses DB credentials with decrypted secret when ssoProviders.google is enabled', async () => {
    getAppConfig.mockResolvedValue({
      ssoProviders: {
        google: { enabled: true, clientId: 'db-client-id', clientSecret: 'v3:encrypted' },
      },
    });

    const strat = await googleStrategy();

    expect(strat).not.toBeNull();
    expect(decryptSsoSecret).toHaveBeenCalledWith('v3:encrypted');
    const cfg = GoogleStrategy.mock.calls[0][0];
    expect(cfg.clientID).toBe('db-client-id');
    expect(cfg.clientSecret).toBe('DECRYPTED_SECRET');
    expect(cfg.callbackURL).toBe('https://hub.example.com/oauth/google/callback');
  });

  it('falls back to env vars when DB google config is not enabled', async () => {
    getAppConfig.mockResolvedValue({ ssoProviders: { google: { enabled: false } } });
    process.env.GOOGLE_CLIENT_ID = 'env-id';
    process.env.GOOGLE_CLIENT_SECRET = 'env-secret';
    process.env.GOOGLE_CALLBACK_URL = '/oauth/google/callback';

    const strat = await googleStrategy();

    expect(strat).not.toBeNull();
    const cfg = GoogleStrategy.mock.calls[0][0];
    expect(cfg.clientID).toBe('env-id');
    expect(cfg.clientSecret).toBe('env-secret');
  });

  it('returns null when neither DB nor env provide credentials', async () => {
    getAppConfig.mockResolvedValue({});

    const strat = await googleStrategy();

    expect(strat).toBeNull();
    expect(GoogleStrategy).not.toHaveBeenCalled();
  });

  /* v0.8.8 (#15880): o login do Google amarra o `state` ao navegador que começou o fluxo, também
   * com as credenciais vindas do painel. */
  it('binds the login state to the browser with the options from configureSocialLogins', async () => {
    getAppConfig.mockResolvedValue({
      ssoProviders: {
        google: { enabled: true, clientId: 'db-client-id', clientSecret: 'v3:encrypted' },
      },
    });
    const stateOptions = { secret: 'jwt-secret', secureCookie: true, maxAgeMs: 120000 };

    await googleStrategy(stateOptions);

    expect(createOAuthStateStore).toHaveBeenCalledWith({ ...stateOptions, provider: 'google' });
    const cfg = GoogleStrategy.mock.calls[0][0];
    expect(cfg.store).toEqual({ stateStore: { ...stateOptions, provider: 'google' } });
  });

  it('keeps the admin strategy without the browser state store', async () => {
    getAppConfig.mockResolvedValue({
      ssoProviders: {
        google: { enabled: true, clientId: 'db-client-id', clientSecret: 'v3:encrypted' },
      },
    });

    const strat = await googleStrategy.googleAdminLogin();

    expect(strat).not.toBeNull();
    const cfg = GoogleStrategy.mock.calls[0][0];
    expect(cfg.callbackURL).toBe('https://hub.example.com/api/admin/oauth/google/callback');
    expect(cfg).not.toHaveProperty('store');
    expect(createOAuthStateStore).not.toHaveBeenCalled();
  });
});
