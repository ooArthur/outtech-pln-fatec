const express = require('express');
const request = require('supertest');

const authenticatedUser = { id: 'u1', role: 'USER', tenantId: undefined };

/* `_strategy` responde "registrada": desde a v0.8.8 cada callback recusa com 404 antes do
 * passport quando a strategy do provedor não subiu (`requireAdminStrategy`). */
jest.mock('passport', () => ({
  _strategy: jest.fn(() => ({})),
  authenticate: jest.fn(() => (req, res, next) => {
    req.user = { id: 'u1', role: 'USER' };
    next();
  }),
}));

jest.mock('openid-client', () => ({ refreshTokenGrant: jest.fn() }));

jest.mock('librechat-data-provider', () => ({
  CacheKeys: { ADMIN_OAUTH_EXCHANGE: 'admin-oauth-exchange' },
}));

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), error: jest.fn(), warn: jest.fn(), info: jest.fn() },
  DEFAULT_SESSION_EXPIRY: 60000,
  SystemCapabilities: { ACCESS_ADMIN: 'ACCESS_ADMIN' },
  getTenantId: jest.fn(() => undefined),
}));

jest.mock('@librechat/api', () => ({
  isEnabled: jest.fn(),
  getAdminPanelUrl: jest.fn(() => 'http://admin.example.com'),
  resolveAdminPanelUrl: jest.fn(() => 'http://admin.example.com'),
  exchangeAdminCode: jest.fn(),
  createSetBalanceConfig: jest.fn(() => (req, res, next) => next()),
  storeAndStripChallenge: jest.fn(),
  tenantContextMiddleware: jest.fn((req, res, next) => next()),
  preAuthTenantMiddleware: jest.fn((req, res, next) => next()),
  applyAdminRefresh: jest.fn(),
  AdminRefreshError: class AdminRefreshError extends Error {},
  buildOpenIDRefreshParams: jest.fn(() => ({})),
}));

jest.mock('~/server/controllers/auth/LoginController', () => ({
  loginController: jest.fn((req, res) => res.status(200).end()),
}));

const mockHasCapability = jest.fn();
jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: (...args) => mockHasCapability(...args),
  requireCapability: jest.fn(() => (req, res, next) => next()),
}));

const mockMintCode = jest.fn((req, res) => res.status(200).json({ minted: true }));
jest.mock('~/server/controllers/auth/oauth', () => ({
  createOAuthHandler:
    () =>
    (...args) =>
      mockMintCode(...args),
}));

jest.mock('~/models', () => ({
  findBalanceByUser: jest.fn(),
  findUsers: jest.fn(),
  generateToken: jest.fn(),
  getUserById: jest.fn(),
  upsertBalanceFields: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/cache/getLogStores', () =>
  jest.fn(() => ({ get: jest.fn(() => 'a'.repeat(64)), delete: jest.fn(), set: jest.fn() })),
);
/* Idem para o OpenID (`requireOpenIdConfig` no callback). */
jest.mock('~/strategies', () => ({ getOpenIdConfig: jest.fn(() => ({})) }));
jest.mock('~/server/middleware', () => ({
  logHeaders: jest.fn((req, res, next) => next()),
  requireSameOrigin: jest.fn((req, res, next) => next()),
  loginLimiter: jest.fn((req, res, next) => next()),
  checkBan: jest.fn((req, res, next) => next()),
  requireLocalAuth: jest.fn((req, res, next) => next()),
  requireJwtAuth: jest.fn((req, res, next) => next()),
  checkDomainAllowed: jest.fn((req, res, next) => next()),
}));

const adminAuthRouter = require('./auth');

function buildApp() {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use('/api/admin', adminAuthRouter);
  return app;
}

describe('OAuth callback admin gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('redirects a non-admin to the panel instead of answering raw JSON', async () => {
    mockHasCapability.mockResolvedValue(false);

    const res = await request(buildApp())
      .post('/api/admin/oauth/saml/callback')
      .type('form')
      .send({ RelayState: 'b'.repeat(64) });

    expect(res.status).toBe(302);
    const location = new URL(res.headers.location);
    expect(location.pathname).toBe('/auth/saml/callback');
    expect(location.searchParams.get('error')).toBe('forbidden');
    expect(location.searchParams.get('error_description')).toBeTruthy();
  });

  it('never reaches the handler that mints the exchange code, for a non-admin', async () => {
    mockHasCapability.mockResolvedValue(false);

    await request(buildApp())
      .post('/api/admin/oauth/saml/callback')
      .type('form')
      .send({ RelayState: 'b'.repeat(64) });

    expect(mockMintCode).not.toHaveBeenCalled();
    expect(mockHasCapability).toHaveBeenCalledWith(
      expect.objectContaining({ id: authenticatedUser.id }),
      'ACCESS_ADMIN',
    );
  });

  it('lets an admin through to the handler that mints the code', async () => {
    mockHasCapability.mockResolvedValue(true);

    const res = await request(buildApp())
      .post('/api/admin/oauth/saml/callback')
      .type('form')
      .send({ RelayState: 'b'.repeat(64) });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ minted: true });
  });

  it('redirects instead of 500 when the capability check itself throws', async () => {
    mockHasCapability.mockRejectedValue(new Error('mongo down'));

    const res = await request(buildApp())
      .post('/api/admin/oauth/saml/callback')
      .type('form')
      .send({ RelayState: 'b'.repeat(64) });

    expect(res.status).toBe(302);
    expect(new URL(res.headers.location).searchParams.get('error')).toBe('capability_check_failed');
  });

  it('keeps the same guarantee on the OpenID callback', async () => {
    mockHasCapability.mockResolvedValue(false);

    const res = await request(buildApp()).get('/api/admin/oauth/openid/callback');

    expect(res.status).toBe(302);
    expect(new URL(res.headers.location).pathname).toBe('/auth/openid/callback');
    expect(new URL(res.headers.location).searchParams.get('error')).toBe('forbidden');
  });
});
