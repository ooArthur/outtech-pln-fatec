/**
 * Callback OpenID por provedor (`/oauth/openid/:providerId/callback`).
 *
 * A rota reaproveita o `createOpenIDCallbackAuthenticator` do upstream (v0.8.7), que
 * fixa a estratégia `'openid'`, por um passport-shim que troca só o nome da
 * estratégia. Se o upstream mudar a assinatura `authenticate(strategy, options,
 * callback)`, o shim quebraria em silêncio — estes casos pegam isso.
 */
let mockOutcome = { err: null, user: { id: 'u1' }, info: undefined };
const mockAuthenticate = jest.fn((name, options, callback) => {
  return (req, res, next) => {
    if (typeof callback === 'function') {
      return callback(mockOutcome.err, mockOutcome.user, mockOutcome.info);
    }
    req.user = { id: 'u1', strategy: name };
    return next();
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
const mockOAuthHandler = jest.fn((req, res) => res.status(200).json({ user: req.user }));
jest.mock('~/server/controllers/auth/oauth', () => ({
  createOAuthHandler:
    () =>
    (...args) =>
      mockOAuthHandler(...args),
}));
jest.mock('~/models', () => ({
  findBalanceByUser: jest.fn(),
  upsertBalanceFields: jest.fn(),
  createSyncBudget: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({}),
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createSetBalanceConfig: () => (req, res, next) => next(),
}));
jest.mock('openid-client', () => ({
  randomState: jest.fn(() => 'random-state'),
}));

const request = require('supertest');
const express = require('express');

const { getOpenIdProvider, refreshOpenIdProviders } = require('~/strategies');

describe('callback OpenID por provedor', () => {
  let app;
  beforeAll(() => {
    process.env.DOMAIN_CLIENT = 'https://chat.example.com';
    process.env.DOMAIN_SERVER = 'https://chat.example.com';
    delete require.cache[require.resolve('~/server/routes/oauth')];
    const oauthRouter = require('~/server/routes/oauth');
    app = express();
    app.use('/oauth', oauthRouter);
    app.use((err, req, res, _next) => res.status(500).send('erro'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockOutcome = { err: null, user: { id: 'u1' }, info: undefined };
  });

  it('autentica com a estratégia do provedor e segue para o handler', async () => {
    getOpenIdProvider.mockReturnValue({ strategyName: 'openid:acme', provider: { id: 'acme' } });

    const res = await request(app).get('/oauth/openid/acme/callback?code=c&state=s');

    expect(refreshOpenIdProviders).toHaveBeenCalled();
    expect(mockAuthenticate).toHaveBeenCalledWith(
      'openid:acme',
      expect.objectContaining({ session: false }),
      expect.any(Function),
    );
    expect(res.status).toBe(200);
    expect(mockOAuthHandler).toHaveBeenCalledTimes(1);
    expect(res.body.user).toEqual({ id: 'u1' });
  });

  it('IdP recusou (sem usuário): volta para o login, não chega no handler', async () => {
    getOpenIdProvider.mockReturnValue({ strategyName: 'openid:acme', provider: { id: 'acme' } });
    mockOutcome = { err: null, user: false, info: { message: 'access_denied' } };

    const res = await request(app).get('/oauth/openid/acme/callback?error=access_denied');

    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('https://chat.example.com/login');
    expect(mockOAuthHandler).not.toHaveBeenCalled();
  });

  it('provedor desconhecido: volta para o login sem chamar o passport', async () => {
    getOpenIdProvider.mockReturnValue(null);

    const res = await request(app).get('/oauth/openid/nope/callback?code=c');

    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('https://chat.example.com/login');
    expect(mockAuthenticate).not.toHaveBeenCalled();
    expect(mockOAuthHandler).not.toHaveBeenCalled();
  });

  it('rota fixa /openid/callback continua na estratégia legada "openid"', async () => {
    const res = await request(app).get('/oauth/openid/callback?code=c&state=s');

    expect(res.status).toBe(200);
    expect(mockAuthenticate).toHaveBeenCalledWith(
      'openid',
      expect.objectContaining({ session: false }),
      expect.any(Function),
    );
    expect(getOpenIdProvider).not.toHaveBeenCalledWith('callback');
  });
});
