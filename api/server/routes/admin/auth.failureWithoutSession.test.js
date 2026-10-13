/**
 * Callback do login Google do painel num deploy SEM express-session (sem OpenID nem
 * SAML — o caso da Cultura). Passport de verdade: é ele que quebrava com
 * `failureMessage: true` quando `req.session` não existe.
 */
const express = require('express');
const request = require('supertest');
const passport = require('passport');
const Strategy = require('passport-strategy');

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

jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: jest.fn(),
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
  jest.fn(() => ({ get: jest.fn(), delete: jest.fn(), set: jest.fn() })),
);
jest.mock('~/strategies', () => ({ getOpenIdConfig: jest.fn() }));
jest.mock('~/server/middleware', () => ({
  logHeaders: jest.fn((req, res, next) => next()),
  requireSameOrigin: jest.fn((req, res, next) => next()),
  loginLimiter: jest.fn((req, res, next) => next()),
  checkBan: jest.fn((req, res, next) => next()),
  requireLocalAuth: jest.fn((req, res, next) => next()),
  requireJwtAuth: jest.fn((req, res, next) => next()),
  checkDomainAllowed: jest.fn((req, res, next) => next()),
}));

/** Recusa como o `googleAdmin` faz com conta Google sem cadastro (existingUsersOnly). */
class ContaInexistente extends Strategy {
  constructor() {
    super();
    this.name = 'googleAdmin';
  }
  authenticate() {
    this.fail({ message: 'User does not exist' });
  }
}

const adminAuthRouter = require('./auth');

function buildApp() {
  const app = express();
  app.use('/api/admin', adminAuthRouter);
  app.use((err, req, res, _next) => res.status(500).send('An unknown error occurred.'));
  return app;
}

describe('login Google do painel sem express-session', () => {
  beforeAll(() => {
    passport.use(new ContaInexistente());
  });

  it('conta sem cadastro volta ao painel com o motivo, e não num 500', async () => {
    const res = await request(buildApp()).get('/api/admin/oauth/google/callback?state=abc');

    expect(res.status).toBe(302);
    const location = new URL(res.headers.location);
    expect(location.origin + location.pathname).toBe(
      'http://admin.example.com/auth/google/callback',
    );
    expect(location.searchParams.get('error')).toBe('auth_failed');
    expect(location.searchParams.get('error_description')).toMatch(/conta Google/);
  });

  it('não chega a gerar código de troca para a conta recusada', async () => {
    await request(buildApp()).get('/api/admin/oauth/google/callback?state=abc');
    expect(mockMintCode).not.toHaveBeenCalled();
  });
});
