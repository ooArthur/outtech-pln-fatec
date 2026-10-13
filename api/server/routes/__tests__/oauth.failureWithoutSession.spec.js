/**
 * Login social/SAML do CHAT sem express-session. Com o passport de verdade, um `fail` —
 * consentimento negado (`access_denied`), `state` inválido, asserção SAML recusada — quebrava
 * no `failureMessage: true` e o usuário via 500 em vez de voltar para o login.
 *
 * Desde a v0.8.8 o upstream tirou o `failureMessage` dos callbacks sem sessão (Google e os
 * outros sociais); o SAML continua com ele, e a sessão do SAML só é montada no boot — um
 * provedor cadastrado depois pelo painel atende sem `req.session`. É o caso que o
 * `ensureOAuthMessageStore` ainda cobre.
 */
const passport = require('passport');
const Strategy = require('passport-strategy');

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
const mockOAuthHandler = jest.fn((req, res) => res.status(200).json({ ok: true }));
jest.mock('~/server/controllers/auth/oauth', () => ({
  createOAuthHandler:
    () =>
    (...args) =>
      mockOAuthHandler(...args),
}));
jest.mock('~/models', () => ({
  findBalanceByUser: jest.fn(),
  upsertBalanceFields: jest.fn(),
}));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({}),
}));
/* Os helpers de falha/OpenID do upstream (v0.8.7) ficam reais: o teste depende do
 * redirect de verdade. Só o saldo é neutralizado. */
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createSetBalanceConfig: () => (req, res, next) => next(),
}));
jest.mock('openid-client', () => ({
  randomState: jest.fn(() => 'random-state'),
}));

const request = require('supertest');
const express = require('express');

/** Recusa como o passport-oauth2 faz quando o Google devolve `error=access_denied`. */
class ConsentimentoNegado extends Strategy {
  constructor() {
    super();
    this.name = 'google';
  }
  authenticate() {
    this.fail({ message: 'The user denied access' });
  }
}

/** Recusa como a estratégia SAML faz quando o callback do usuário devolve `false`. */
class AssercaoSamlRecusada extends Strategy {
  constructor() {
    super();
    this.name = 'saml';
  }
  authenticate() {
    this.fail({ message: 'auth_failed' });
  }
}

describe('callbacks do chat sem express-session', () => {
  let app;
  beforeAll(() => {
    process.env.DOMAIN_CLIENT = 'https://chat.example.com';
    process.env.DOMAIN_SERVER = 'https://chat.example.com';
    passport.use(new ConsentimentoNegado());
    passport.use(new AssercaoSamlRecusada());
    delete require.cache[require.resolve('~/server/routes/oauth')];
    const oauthRouter = require('~/server/routes/oauth');
    app = express();
    app.use('/oauth', oauthRouter);
    app.use((err, req, res, _next) => res.status(500).send('An unknown error occurred.'));
  });

  it('Google: segue para a página de erro do login, não num 500', async () => {
    const res = await request(app).get('/oauth/google/callback?error=access_denied');

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('https://chat.example.com/oauth/error');
    expect(mockOAuthHandler).not.toHaveBeenCalled();
  });

  it('SAML: segue para a página de erro do login, não num 500', async () => {
    const res = await request(app).post('/oauth/saml/callback').type('form').send({
      SAMLResponse: 'recusada',
    });

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('https://chat.example.com/oauth/error');
    expect(mockOAuthHandler).not.toHaveBeenCalled();
  });
});
