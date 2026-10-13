const express = require('express');
const request = require('supertest');

/**
 * Sem URL do painel (produção sem `ADMIN_PANEL_URL`), o SSO do painel recusa com 503
 * antes do passport, em vez de mandar o código da troca para o default de
 * desenvolvimento. `/oauth/refresh` e `/login/local` não dependem da URL e seguem.
 */
jest.mock('passport', () => ({
  authenticate: jest.fn(() => (req, res) => res.status(200).json({ passport: true })),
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

let mockPanelUrl;
jest.mock('@librechat/api', () => ({
  isEnabled: jest.fn(),
  getAdminPanelUrl: jest.fn(() => 'http://localhost:3000'),
  resolveAdminPanelUrl: jest.fn(() => mockPanelUrl),
  exchangeAdminCode: jest.fn(),
  createSetBalanceConfig: jest.fn(() => (req, res, next) => next()),
  storeAndStripChallenge: jest.fn(async () => true),
  tenantContextMiddleware: jest.fn((req, res, next) => next()),
  preAuthTenantMiddleware: jest.fn((req, res, next) => next()),
  applyAdminRefresh: jest.fn(),
  AdminRefreshError: class AdminRefreshError extends Error {},
  buildOpenIDRefreshParams: jest.fn(() => ({})),
}));

jest.mock('~/server/controllers/auth/LoginController', () => ({
  loginController: jest.fn((req, res) => res.status(200).json({ login: true })),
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
  validateEmailLogin: jest.fn((req, res) =>
    res.status(403).json({ message: 'Email login is not allowed.' }),
  ),
  loginLimiter: jest.fn((req, res, next) => next()),
  checkBan: jest.fn((req, res, next) => next()),
  requireLocalAuth: jest.fn((req, res, next) => {
    req.user = { _id: 'u1', role: 'ADMIN' };
    next();
  }),
  requireJwtAuth: jest.fn((req, res, next) => next()),
  checkDomainAllowed: jest.fn((req, res, next) => next()),
}));

const adminAuthRouter = require('./auth');

describe('SSO do painel sem URL do painel', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = express();
    app.use(express.json());
    app.use('/api/admin', adminAuthRouter);
  });

  describe('sem URL (produção sem ADMIN_PANEL_URL)', () => {
    beforeEach(() => {
      mockPanelUrl = undefined;
    });

    it.each([
      ['get', '/api/admin/oauth/openid/check'],
      ['get', '/api/admin/oauth/saml/check'],
      ['get', '/api/admin/oauth/openid'],
      ['get', '/api/admin/oauth/google/callback'],
      ['post', '/api/admin/oauth/exchange'],
    ])('%s %s responde 503 ADMIN_PANEL_NOT_CONFIGURED', async (metodo, rota) => {
      const res = await request(app)[metodo](rota).send({});

      expect(res.status).toBe(503);
      expect(res.body.error_code).toBe('ADMIN_PANEL_NOT_CONFIGURED');
    });

    it('não chega ao passport', async () => {
      const res = await request(app).get('/api/admin/oauth/google/callback');

      expect(res.status).toBe(503);
      expect(res.body.passport).toBeUndefined();
    });

    it('/oauth/refresh não passa pela trava', async () => {
      const res = await request(app).post('/api/admin/oauth/refresh').send({});

      expect(res.status).not.toBe(503);
    });

    it('/login/local não passa pela trava', async () => {
      const res = await request(app).post('/api/admin/login/local').send({});

      expect(res.status).not.toBe(503);
    });
  });

  /* AI Hub: `ADMIN_SSO_ONLY=true` fecha também a rota do chat (o painel já recusava no
   * servidor dele). Ausente, a rota segue aberta como acesso de emergência. */
  describe('ADMIN_SSO_ONLY na rota /login/local', () => {
    afterEach(() => {
      delete process.env.ADMIN_SSO_ONLY;
    });

    it('ligada: 403 antes de avaliar a credencial', async () => {
      process.env.ADMIN_SSO_ONLY = 'true';
      const { requireLocalAuth, loginLimiter } = require('~/server/middleware');

      const res = await request(app).post('/api/admin/login/local').send({});

      expect(res.status).toBe(403);
      expect(res.body.error_code).toBe('ADMIN_SSO_ONLY');
      expect(requireLocalAuth).not.toHaveBeenCalled();
      expect(loginLimiter).not.toHaveBeenCalled();
    });

    it('ausente: a rota segue para a autenticação local', async () => {
      const { requireLocalAuth } = require('~/server/middleware');

      await request(app).post('/api/admin/login/local').send({});

      expect(requireLocalAuth).toHaveBeenCalled();
    });

    /* A chave do login do USUÁRIO (`ALLOW_EMAIL_LOGIN`, via `validateEmailLogin` do
     * upstream) não fecha o acesso de emergência ao painel: o mock acima recusaria. */
    it('não passa pelo validateEmailLogin do login de usuário', async () => {
      const { requireLocalAuth, validateEmailLogin } = require('~/server/middleware');

      const res = await request(app).post('/api/admin/login/local').send({});

      expect(res.status).toBe(200);
      expect(validateEmailLogin).not.toHaveBeenCalled();
      expect(requireLocalAuth).toHaveBeenCalled();
    });
  });

  describe('com URL', () => {
    beforeEach(() => {
      mockPanelUrl = 'https://painel.example.com';
    });

    it('as rotas seguem para o fluxo normal', async () => {
      const res = await request(app).post('/api/admin/oauth/exchange').send({});

      expect(res.status).not.toBe(503);
    });
  });
});
