const express = require('express');
const request = require('supertest');

/**
 * `POST /api/auth/login` com `ALLOW_EMAIL_LOGIN`: a tela esconde o formulário quando a
 * variável está desligada, e a rota tem de recusar do mesmo jeito, antes de avaliar a
 * credencial (local ou LDAP). O roteador e a trava (`validateEmailLogin`, do upstream desde
 * a v0.8.8, que substituiu a nossa `checkEmailLoginEnabled`) são reais; o resto da cadeia é
 * substituído para que o teste diga só se a credencial chegou a ser avaliada.
 */
jest.mock('~/server/controllers/AuthController', () => ({
  resetPasswordRequestController: jest.fn((req, res) => res.status(200).end()),
  resetPasswordController: jest.fn((req, res) => res.status(200).end()),
  registrationController: jest.fn((req, res) => res.status(200).end()),
  graphTokenController: jest.fn((req, res) => res.status(200).end()),
  refreshController: jest.fn((req, res) => res.status(200).end()),
}));
jest.mock('~/server/controllers/TwoFactorController', () => ({
  regenerateBackupCodes: jest.fn((req, res) => res.status(200).end()),
  disable2FA: jest.fn((req, res) => res.status(200).end()),
  confirm2FA: jest.fn((req, res) => res.status(200).end()),
  enable2FA: jest.fn((req, res) => res.status(200).end()),
  verify2FA: jest.fn((req, res) => res.status(200).end()),
}));
jest.mock('~/server/controllers/auth/TwoFactorAuthController', () => ({
  verify2FAWithTempToken: jest.fn((req, res) => res.status(200).end()),
}));
jest.mock('~/server/controllers/auth/LogoutController', () => ({
  logoutController: jest.fn((req, res) => res.status(200).end()),
}));
jest.mock('~/server/controllers/auth/LoginController', () => ({
  loginController: jest.fn((req, res) => res.status(200).json({ ok: true })),
}));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(async () => ({ balance: { enabled: false } })),
}));
jest.mock('~/models', () => ({
  findBalanceByUser: jest.fn(),
  upsertBalanceFields: jest.fn(),
  createSyncBudget: jest.fn(),
}));

const mockRequireLocalAuth = jest.fn((req, res, next) => {
  req.user = { _id: 'u1' };
  next();
});
const mockRequireLdapAuth = jest.fn((req, res, next) => {
  req.user = { _id: 'u1' };
  next();
});
jest.mock('~/server/middleware', () => {
  const pass = (req, res, next) => next();
  return {
    logHeaders: pass,
    requireSameOrigin: pass,
    loginLimiter: pass,
    checkBan: pass,
    validateEmailLogin: jest.requireActual('~/server/middleware/validateEmailLogin'),
    requireLocalAuth: (...args) => mockRequireLocalAuth(...args),
    requireLdapAuth: (...args) => mockRequireLdapAuth(...args),
    registerLimiter: pass,
    checkInviteUser: pass,
    validateRegistration: pass,
    resetPasswordLimiter: pass,
    resetPasswordSubmissionLimiter: pass,
    validatePasswordReset: pass,
    requireJwtAuth: pass,
    setTwoFactorTempUser: pass,
    twoFactorTempLimiter: pass,
  };
});

const ENV_KEYS = [
  'ALLOW_EMAIL_LOGIN',
  'ALLOW_EMAIL_LOGIN_OVERRIDE',
  'LDAP_URL',
  'LDAP_USER_SEARCH_BASE',
];

describe('POST /api/auth/login respeita ALLOW_EMAIL_LOGIN', () => {
  const original = {};

  beforeAll(() => {
    for (const k of ENV_KEYS) {
      original[k] = process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (original[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = original[k];
      }
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of ENV_KEYS) {
      delete process.env[k];
    }
  });

  /** `auth.js` decide entre local e LDAP no carregamento: recarrega a cada caso. */
  function makeApp() {
    let router;
    jest.isolateModules(() => {
      router = require('~/server/routes/auth');
    });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', router);
    return app;
  }

  it('ALLOW_EMAIL_LOGIN=false recusa com 403 sem avaliar a senha', async () => {
    process.env.ALLOW_EMAIL_LOGIN = 'false';

    const res = await request(makeApp())
      .post('/api/auth/login')
      .send({ email: 'a@example.com', password: 'x' });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ message: 'Email login is not allowed.' });
    expect(mockRequireLocalAuth).not.toHaveBeenCalled();
  });

  it('com LDAP configurado, ALLOW_EMAIL_LOGIN=false também recusa', async () => {
    process.env.ALLOW_EMAIL_LOGIN = 'false';
    process.env.LDAP_URL = 'ldap://ldap.example.com';
    process.env.LDAP_USER_SEARCH_BASE = 'dc=example,dc=com';

    const res = await request(makeApp())
      .post('/api/auth/login')
      .send({ email: 'a@example.com', password: 'x' });

    expect(res.status).toBe(403);
    expect(mockRequireLdapAuth).not.toHaveBeenCalled();
  });

  it.each([
    ['ausente', undefined],
    ['true', 'true'],
  ])('ALLOW_EMAIL_LOGIN %s deixa o login seguir', async (_rotulo, valor) => {
    if (valor !== undefined) {
      process.env.ALLOW_EMAIL_LOGIN = valor;
    }

    const res = await request(makeApp())
      .post('/api/auth/login')
      .send({ email: 'a@example.com', password: 'x' });

    expect(res.status).toBe(200);
    expect(mockRequireLocalAuth).toHaveBeenCalledTimes(1);
  });

  it('com LDAP configurado e ALLOW_EMAIL_LOGIN ligado, segue pelo LDAP', async () => {
    process.env.LDAP_URL = 'ldap://ldap.example.com';
    process.env.LDAP_USER_SEARCH_BASE = 'dc=example,dc=com';

    const res = await request(makeApp())
      .post('/api/auth/login')
      .send({ email: 'a@example.com', password: 'x' });

    expect(res.status).toBe(200);
    expect(mockRequireLdapAuth).toHaveBeenCalledTimes(1);
    expect(mockRequireLocalAuth).not.toHaveBeenCalled();
  });

  /* Escape do upstream para login direto pela API com o formulário escondido: só abre com a
   * variável explícita (cada uso vai para o log com o IP). */
  it('ALLOW_EMAIL_LOGIN_OVERRIDE=true deixa o login seguir com ALLOW_EMAIL_LOGIN=false', async () => {
    process.env.ALLOW_EMAIL_LOGIN = 'false';
    process.env.ALLOW_EMAIL_LOGIN_OVERRIDE = 'true';

    const res = await request(makeApp())
      .post('/api/auth/login')
      .send({ email: 'a@example.com', password: 'x' });

    expect(res.status).toBe(200);
    expect(mockRequireLocalAuth).toHaveBeenCalledTimes(1);
  });
});
