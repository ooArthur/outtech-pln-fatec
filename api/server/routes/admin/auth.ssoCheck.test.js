const express = require('express');
const request = require('supertest');

jest.mock('passport', () => ({
  authenticate: jest.fn(() => (req, res, next) => next()),
}));

jest.mock('openid-client', () => ({
  refreshTokenGrant: jest.fn(),
}));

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
  hasCapability: jest.fn(() => Promise.resolve(true)),
  requireCapability: jest.fn(() => (req, res, next) => next()),
}));

jest.mock('~/server/controllers/auth/oauth', () => ({
  createOAuthHandler: jest.fn(() => (req, res) => res.status(200).end()),
}));

jest.mock('~/models', () => ({
  findBalanceByUser: jest.fn(),
  findUsers: jest.fn(),
  generateToken: jest.fn(),
  getUserById: jest.fn(),
  upsertBalanceFields: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(),
}));

jest.mock('~/cache/getLogStores', () => jest.fn(() => ({ get: jest.fn(), delete: jest.fn() })));

jest.mock('~/strategies', () => ({
  getOpenIdConfig: jest.fn(),
}));

jest.mock('~/server/middleware', () => ({
  logHeaders: jest.fn((req, res, next) => next()),
  requireSameOrigin: jest.fn((req, res, next) => next()),
  loginLimiter: jest.fn((req, res, next) => next()),
  checkBan: jest.fn((req, res, next) => next()),
  requireLocalAuth: jest.fn((req, res, next) => next()),
  requireJwtAuth: jest.fn((req, res, next) => next()),
  checkDomainAllowed: jest.fn((req, res, next) => next()),
}));

const { getOpenIdConfig } = require('~/strategies');
const adminAuthRouter = require('./auth');

const SAML_VARS = ['SAML_ENTRY_POINT', 'SAML_ISSUER', 'SAML_CERT', 'SAML_SESSION_SECRET'];
const ORIGINAL_SAML = Object.fromEntries(SAML_VARS.map((k) => [k, process.env[k]]));

/** Estado em que o painel admin PODE oferecer o botão de SAML. */
const setSamlConfigured = () => {
  process.env.SAML_ENTRY_POINT = 'https://login.microsoftonline.com/tenant/saml2';
  process.env.SAML_ISSUER = 'urn:aihub:aihub:test';
  process.env.SAML_CERT = 'MIIC-fake-cert';
  process.env.SAML_SESSION_SECRET = 'a'.repeat(32);
};

describe('rotas de verificação de SSO do admin', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    SAML_VARS.forEach((k) => delete process.env[k]);

    app = express();
    app.use(express.json());
    app.use('/api/admin', adminAuthRouter);
  });

  afterAll(() => {
    SAML_VARS.forEach((k) => {
      if (ORIGINAL_SAML[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = ORIGINAL_SAML[k];
      }
    });
  });

  describe('GET /oauth/saml/check', () => {
    it('devolve 200 quando as quatro variáveis de SAML estão presentes', async () => {
      setSamlConfigured();

      const res = await request(app).get('/api/admin/oauth/saml/check');

      expect(res.status).toBe(200);
    });

    it('devolve 404 com SAML_NOT_CONFIGURED quando nada está configurado', async () => {
      const res = await request(app).get('/api/admin/oauth/saml/check');

      expect(res.status).toBe(404);
      expect(res.body.error_code).toBe('SAML_NOT_CONFIGURED');
    });

    /* O gate é o MESMO das quatro variáveis usado em /api/config para
     * `samlLoginEnabled`. Faltando uma só, a strategy `samlAdmin` não sobe e o
     * botão no painel levaria o admin a um fluxo que morre no passport. */
    it.each(SAML_VARS)('devolve 404 quando falta apenas %s', async (missing) => {
      setSamlConfigured();
      delete process.env[missing];

      const res = await request(app).get('/api/admin/oauth/saml/check');

      expect(res.status).toBe(404);
    });
  });

  describe('GET /oauth/openid/check', () => {
    it('devolve 200 quando o OpenID está inicializado', async () => {
      getOpenIdConfig.mockReturnValue({ serverMetadata: jest.fn() });

      const res = await request(app).get('/api/admin/oauth/openid/check');

      expect(res.status).toBe(200);
    });

    /* Regressão: getOpenIdConfig() LANÇA quando o strategy não foi
     * inicializado, em vez de devolver nulo. Sem try/catch a rota respondia
     * 500 "An unknown error occurred" em todo tenant sem OpenID — visto no
     * Acme, que usa só SAML. */
    it('devolve 404, e não 500, quando o OpenID não foi inicializado', async () => {
      getOpenIdConfig.mockImplementation(() => {
        throw new Error('OpenID client is not initialized. Please call setupOpenId first.');
      });

      const res = await request(app).get('/api/admin/oauth/openid/check');

      expect(res.status).toBe(404);
      expect(res.body.error_code).toBe('OPENID_NOT_CONFIGURED');
    });
  });
});
