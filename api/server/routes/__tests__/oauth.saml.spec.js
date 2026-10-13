const mockAuthenticate = jest.fn((name, _options) => {
  // Return middleware function
  return (req, res, next) => {
    req.user = { id: 'u1', strategy: name };
    next();
  };
});

jest.mock('passport', () => ({
  authenticate: mockAuthenticate,
}));

jest.mock('~/strategies', () => ({
  refreshSamlProviders: jest.fn().mockResolvedValue(undefined),
  refreshOpenIdProviders: jest.fn().mockResolvedValue(undefined),
  getSamlProvider: jest.fn(),
  getOpenIdProvider: jest.fn(),
}));
jest.mock('~/server/middleware', () => ({
  checkDomainAllowed: (req, res, next) => next(),
  loginLimiter: (req, res, next) => next(),
  logHeaders: (req, res, next) => next(),
  markOAuthNavigation: (req, res, next) => next(),
}));
jest.mock('~/server/controllers/auth/oauth', () => ({
  createOAuthHandler: () => (req, res) => res.status(200).json({ ok: true }),
}));
jest.mock('~/models', () => ({
  findBalanceByUser: jest.fn(),
  upsertBalanceFields: jest.fn(),
}));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({}),
}));
/* Os helpers de falha/OpenID do upstream (v0.8.7) ficam reais; só o saldo é neutralizado. */
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createSetBalanceConfig: () => (req, res, next) => next(),
}));
jest.mock('openid-client', () => ({
  randomState: jest.fn(() => 'random-state'),
}));

const request = require('supertest');
const express = require('express');

const { getSamlProvider, refreshSamlProviders } = require('~/strategies');

describe('SAML parameterized oauth routes', () => {
  let app;
  beforeAll(() => {
    process.env.DOMAIN_CLIENT = 'https://chat.example.com';
    process.env.DOMAIN_SERVER = 'https://chat.example.com';
    // Clear module cache to ensure fresh router with mocks
    delete require.cache[require.resolve('~/server/routes/oauth')];
    const oauthRouter = require('~/server/routes/oauth');
    app = express();
    app.use('/oauth', oauthRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthenticate.mockClear();
  });

  it('GET /oauth/saml/:providerId authenticates with the provider strategy', async () => {
    getSamlProvider.mockReturnValue({ strategyName: 'saml:acme', provider: { id: 'acme' } });
    await request(app).get('/oauth/saml/acme');
    expect(mockAuthenticate).toHaveBeenCalledWith(
      'saml:acme',
      expect.objectContaining({ session: false }),
    );
    expect(refreshSamlProviders).toHaveBeenCalled();
  });

  it('GET /oauth/saml/:providerId redirects to login on unknown provider', async () => {
    getSamlProvider.mockReturnValue(null);
    const res = await request(app).get('/oauth/saml/nope');
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/login');
    expect(res.headers.location).toContain('error=');
  });

  it('POST /oauth/saml/:providerId/callback authenticates with the provider strategy', async () => {
    getSamlProvider.mockReturnValue({ strategyName: 'saml:acme', provider: { id: 'acme' } });
    const res = await request(app).post('/oauth/saml/acme/callback').type('form').send({});
    expect(mockAuthenticate).toHaveBeenCalledWith(
      'saml:acme',
      expect.objectContaining({ session: false }),
    );
    expect(res.status).toBe(200);
  });

  it('POST /oauth/saml/callback (fixed route) still uses legacy "saml" strategy — "callback" must not match as providerId', async () => {
    getSamlProvider.mockReturnValue(null);
    const res = await request(app).post('/oauth/saml/callback').type('form').send({});
    expect(res.status).toBe(200); // Should succeed (mocked oauth handler returns 200)
    // Critical assertion: fixed route uses legacy 'saml' strategy, not 'saml:callback'
    expect(mockAuthenticate).toHaveBeenCalledWith('saml', expect.anything());
    // Verify the fixed route did not treat "callback" as a providerId
    expect(getSamlProvider).not.toHaveBeenCalledWith('callback');
  });
});
