const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

/**
 * Irmão de `auth.budgetSync.spec.js` para o outro call site de
 * `syncBudgetConfig`: o callback de login social/corporativo de `oauth.js`.
 *
 * O arquivo carrega uma cópia idêntica da função, então o fix precisa valer
 * nos dois lugares — e o SSO é o caminho que a maioria dos usuários percorre
 * em produção, inclusive em cada refresh de sessão.
 *
 * Integração de verdade no que importa: banco real (MongoMemoryServer),
 * `~/db/models` real (sem mock de `BudgetPolicy` nem de `Balance`),
 * `@librechat/api` real (sem mock de `syncUserBudget` nem de
 * `getBalanceConfig`). Só a borda de autenticação (passport, registry de
 * estratégias, handler do callback) é substituída.
 */
jest.mock('passport', () => ({
  authenticate: () => (req, res, next) => {
    req.user = { _id: mockOAuthUserId, tenantId: mockOAuthTenantId };
    next();
  },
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
jest.mock('openid-client', () => ({
  randomState: jest.fn(() => 'random-state'),
}));
/** Mesmo contrato de `auth.budgetSync.spec.js`: `enabled` é o interruptor sob
 * teste; `startBalance` ausente faz `setBalanceConfig` virar um no-op. */
let mockBalanceEnabled = true;
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(async () => ({ balance: { enabled: mockBalanceEnabled } })),
}));

let mockOAuthUserId;
let mockOAuthTenantId;

describe('syncBudgetConfig no callback OAuth (GET /oauth/google/callback)', () => {
  let mongod;
  let BudgetPolicy;
  let Balance;
  let app;

  beforeAll(async () => {
    process.env.DOMAIN_CLIENT = 'https://chat.example.com';
    process.env.DOMAIN_SERVER = 'https://chat.example.com';
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    ({ BudgetPolicy, Balance } = require('~/db/models'));

    delete require.cache[require.resolve('~/server/routes/oauth')];
    const oauthRouter = require('~/server/routes/oauth');
    app = express();
    app.use('/oauth', oauthRouter);
  }, 30000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await BudgetPolicy.deleteMany({});
    await Balance.deleteMany({});
    mockOAuthUserId = new mongoose.Types.ObjectId();
    mockOAuthTenantId = undefined;
    mockBalanceEnabled = true;
  });

  const login = () => request(app).get('/oauth/google/callback');

  it('materializa o teto da política global no callback quando o orçamento está ligado', async () => {
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });

    const res = await login();

    expect(res.status).toBe(200);
    const balance = await Balance.findOne({ user: mockOAuthUserId }).lean();
    expect(balance.tokenCredits).toBe(25_000_000);
    expect(balance.periodLimit).toBe(25_000_000);
  });

  it('uses the authenticated user tenant when ALS has no tenant', async () => {
    mockOAuthTenantId = 'acme';
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });
    await BudgetPolicy.create({ scope: 'tenant', tenantId: 'acme', monthlyLimitUsd: 50 });

    await login();

    const balance = await Balance.findOne({ user: mockOAuthUserId }).lean();
    expect(balance.tokenCredits).toBe(50_000_000);
  });

  /* Fail-closed com o orçamento LIGADO: sem política, teto 0. É o
   * comportamento desejado da feature e não pode regredir com o fix. */
  it('com o orçamento ligado, quem não tem política é zerado (fail-closed)', async () => {
    await Balance.create({ user: mockOAuthUserId, tokenCredits: 7_500_000 });

    await login();

    const balance = await Balance.findOne({ user: mockOAuthUserId }).lean();
    expect(balance.tokenCredits).toBe(0);
    expect(balance.periodLimit).toBe(0);
  });

  /**
   * Orçamento DESLIGADO. Com o interruptor em `false` o chokepoint real de
   * gasto nem consulta orçamento — sincronizar aqui apagaria, via `$set`
   * absoluto, o saldo real de todo usuário sem política própria a cada
   * callback de SSO (que também roda em refresh de sessão, não só no primeiro
   * login).
   */
  describe('com o orçamento desligado (balance.enabled: false)', () => {
    beforeEach(() => {
      mockBalanceEnabled = false;
    });

    it('não toca no saldo real de quem não tem política nenhuma', async () => {
      await Balance.create({ user: mockOAuthUserId, tokenCredits: 7_500_000 });

      const res = await login();

      expect(res.status).toBe(200);
      const balance = await Balance.findOne({ user: mockOAuthUserId }).lean();
      expect(balance.tokenCredits).toBe(7_500_000);
      expect(balance.periodLimit).toBeUndefined();
    });

    it('não materializa teto nem para quem TEM política', async () => {
      await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });
      await Balance.create({ user: mockOAuthUserId, tokenCredits: 7_500_000 });

      await login();

      const balance = await Balance.findOne({ user: mockOAuthUserId }).lean();
      expect(balance.tokenCredits).toBe(7_500_000);
    });

    it('não cria Balance para quem ainda não tem', async () => {
      await login();

      expect(await Balance.countDocuments({ user: mockOAuthUserId })).toBe(0);
    });
  });
});
