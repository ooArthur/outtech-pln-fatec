const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { runWithTenantContext } = require('@librechat/api');

/**
 * Integração de verdade para `syncBudgetConfig` (wiring de `auth.js`): banco
 * real (MongoMemoryServer), `~/db/models` real (sem mock de `BudgetPolicy`
 * nem `Balance`), `@librechat/data-schemas` e `@librechat/api` reais (sem
 * mock de `runAsSystem`/`getTenantId`/`syncUserBudget`). Só os controllers de
 * borda (login, 2FA, registro etc.) e o passport de `requireLocalAuth` são
 * substituídos — o objetivo é provar que a leitura de política que este
 * arquivo escreve realmente materializa o saldo, e não só que uma função
 * mockada foi chamada com os argumentos certos.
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
/** `balance.enabled` é o interruptor que decide se `syncBudgetConfig` roda.
 * Ligado por padrão (é o cenário de todos os testes de cascata abaixo);
 * `mockBalanceEnabled = false` cobre o caminho de orçamento desligado.
 *
 * `startBalance` fica ausente de propósito: `setBalanceConfig`, logo depois na
 * cadeia, faz `return next()` quando ele é nulo. Isso isola o teste no efeito
 * de `syncBudgetConfig` sobre o `Balance`, sem misturar com a lógica própria
 * (e já testada) de inicialização de saldo do `setBalanceConfig`. */
let mockBalanceEnabled = true;
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(async () => ({ balance: { enabled: mockBalanceEnabled } })),
}));

let mockLoginUserId;
let mockLoginTenantId;
jest.mock('~/server/middleware', () => {
  const pass = (req, res, next) => next();
  return {
    logHeaders: pass,
    requireSameOrigin: pass,
    loginLimiter: pass,
    checkBan: pass,
    validateEmailLogin: pass,
    requireLocalAuth: (req, res, next) => {
      req.user = { _id: mockLoginUserId, tenantId: mockLoginTenantId };
      next();
    },
    requireLdapAuth: pass,
    registerLimiter: pass,
    checkInviteUser: pass,
    validateRegistration: pass,
    resetPasswordLimiter: pass,
    resetPasswordSubmissionLimiter: pass,
    validatePasswordReset: pass,
    requireJwtAuth: pass,
    // Middlewares da rota /2fa/verify-temp (novos no LibreChat v0.8.7).
    setTwoFactorTempUser: pass,
    twoFactorTempLimiter: pass,
  };
});

describe('syncBudgetConfig no login real (POST /api/auth/login)', () => {
  let mongod;
  let BudgetPolicy;
  let Balance;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    ({ BudgetPolicy, Balance } = require('~/db/models'));
  }, 30000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await BudgetPolicy.deleteMany({});
    await Balance.deleteMany({});
    mockLoginUserId = new mongoose.Types.ObjectId();
    mockLoginTenantId = undefined;
    mockBalanceEnabled = true;
  });

  function makeApp({ tenantId } = {}) {
    delete require.cache[require.resolve('~/server/routes/auth')];
    if (tenantId) {
      mockLoginTenantId = tenantId;
    }

    const authRouter = require('~/server/routes/auth');
    const app = express();
    app.use(express.json());
    if (tenantId) {
      app.use((req, res, next) => runWithTenantContext({ tenantId }, next));
    }
    app.use('/api/auth', authRouter);
    return app;
  }

  it('materializa o Balance a partir da política GLOBAL no login', async () => {
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });

    const res = await request(makeApp()).post('/api/auth/login').send({});

    expect(res.status).toBe(200);
    const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
    expect(balance).not.toBeNull();
    expect(balance.tokenCredits).toBe(25_000_000);
    expect(balance.periodLimit).toBe(25_000_000);
  });

  /**
   * Reproduz o cenário do preAuthTenantMiddleware real: `/api/auth` roda sob
   * um contexto de tenant ativo (cabeçalho X-Tenant-Id) MESMO antes do login
   * resolver o usuário. A política global não tem `tenantId` — sem
   * `runAsSystem`, um `find`/`findOne` isolado por tenant a esconderia. Este
   * teste materializa o saldo certo mesmo sob esse contexto ativo.
   *
   * Nota de honestidade (ver relatório): o model `BudgetPolicy` NÃO aplica o
   * plugin `applyTenantIsolation` (verificado em
   * `packages/data-schemas/src/models/budgetPolicy.ts`), então hoje este
   * teste passaria de igual modo com ou sem `runAsSystem` — ele prova que a
   * política global chega ao `Balance` sob um contexto de tenant ativo, não
   * que `runAsSystem` especificamente é o motivo. `runAsSystem` é mantido
   * como defesa documentada contra alguém aplicar o plugin a este model no
   * futuro (já sinalizado como risco concreto no ledger da Task 1).
   */
  it('mantém a política global visível mesmo com um contexto de tenant ativo no request', async () => {
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });

    const res = await request(makeApp({ tenantId: 'acme' }))
      .post('/api/auth/login')
      .send({});

    expect(res.status).toBe(200);
    const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
    expect(balance).not.toBeNull();
    expect(balance.tokenCredits).toBe(25_000_000);
  });

  it('a política de empresa vence a global quando o request tem tenant ativo', async () => {
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });
    await BudgetPolicy.create({ scope: 'tenant', tenantId: 'acme', monthlyLimitUsd: 50 });

    await request(makeApp({ tenantId: 'acme' }))
      .post('/api/auth/login')
      .send({});

    const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
    expect(balance.tokenCredits).toBe(50_000_000);
  });

  it('uses the authenticated user tenant when ALS has no tenant', async () => {
    mockLoginTenantId = 'acme';
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });
    await BudgetPolicy.create({ scope: 'tenant', tenantId: 'acme', monthlyLimitUsd: 50 });

    await request(makeApp()).post('/api/auth/login').send({});

    const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
    expect(balance.tokenCredits).toBe(50_000_000);
  });

  /* Falha FECHADA: ausência de política em qualquer nível materializa saldo 0
   * (bloqueado), nunca "ilimitado". O padrão do produto é começar bloqueado. */
  it('materializa Balance 0 (bloqueado) quando não há nenhuma política', async () => {
    const res = await request(makeApp()).post('/api/auth/login').send({});

    expect(res.status).toBe(200);
    const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
    expect(balance).not.toBeNull();
    expect(balance.tokenCredits).toBe(0);
    expect(balance.periodLimit).toBe(0);
  });

  /* Nível de GRUPO na cascata: o grupo vence a empresa/global, e o desempate
   * entre vários grupos é o MAIS GENEROSO. Integração real: cria grupos com o
   * usuário como membro e políticas de grupo, e confirma o saldo materializado. */
  it('a política de grupo vence a global e a de empresa no login', async () => {
    const { Group } = require('~/db/models');
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });
    await BudgetPolicy.create({ scope: 'tenant', tenantId: 'acme', monthlyLimitUsd: 50 });
    const g = await Group.create({
      name: 'Time A',
      source: 'local',
      tenantId: 'acme',
      memberIds: [String(mockLoginUserId)],
    });
    await BudgetPolicy.create({ scope: 'group', groupId: g._id, monthlyLimitUsd: 80 });

    await request(makeApp({ tenantId: 'acme' }))
      .post('/api/auth/login')
      .send({});

    const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
    expect(balance.tokenCredits).toBe(80_000_000);
    expect(balance.periodLimit).toBe(80_000_000);
  });

  it('entre vários grupos, o teto MAIS GENEROSO vence (decisão 2a)', async () => {
    const { Group } = require('~/db/models');
    const g1 = await Group.create({
      name: 'Aperto',
      source: 'local',
      tenantId: 'acme',
      memberIds: [String(mockLoginUserId)],
    });
    const g2 = await Group.create({
      name: 'Folga',
      source: 'local',
      tenantId: 'acme',
      memberIds: [String(mockLoginUserId)],
    });
    await BudgetPolicy.create({ scope: 'group', groupId: g1._id, monthlyLimitUsd: 10 });
    await BudgetPolicy.create({ scope: 'group', groupId: g2._id, monthlyLimitUsd: 90 });

    await request(makeApp({ tenantId: 'acme' }))
      .post('/api/auth/login')
      .send({});

    const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
    expect(balance.tokenCredits).toBe(90_000_000);
  });

  it('grupo unlimited libera o usuário (não materializa saldo)', async () => {
    const { Group } = require('~/db/models');
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });
    const g = await Group.create({
      name: 'Liberado',
      source: 'local',
      tenantId: 'acme',
      memberIds: [String(mockLoginUserId)],
    });
    await BudgetPolicy.create({
      scope: 'group',
      groupId: g._id,
      monthlyLimitUsd: 0,
      unlimited: true,
    });

    await request(makeApp({ tenantId: 'acme' }))
      .post('/api/auth/login')
      .send({});

    const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
    expect(balance.tokenCredits).toBe(0);
    expect(balance.periodLimit).toBeUndefined();
    expect(balance.wasUnlimited).toBe(true);
  });

  /* ISOLAMENTO: um grupo de OUTRA empresa com o usuário no memberIds NÃO pode
   * emprestar seu teto — o filtro por tenantId em findBudgetPolicies barra. */
  it('não aplica política de grupo de outra empresa (isolamento)', async () => {
    await BudgetPolicy.create({ scope: 'tenant', tenantId: 'acme', monthlyLimitUsd: 50 });
    const { Group } = require('~/db/models');
    const foreign = await Group.create({
      name: 'Grupo da Outra',
      source: 'local',
      tenantId: 'outra',
      memberIds: [String(mockLoginUserId)],
    });
    await BudgetPolicy.create({ scope: 'group', groupId: foreign._id, monthlyLimitUsd: 999 });

    await request(makeApp({ tenantId: 'acme' }))
      .post('/api/auth/login')
      .send({});

    const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
    // Cai na política de empresa (50), NÃO no grupo estrangeiro (999).
    expect(balance.tokenCredits).toBe(50_000_000);
  });

  /**
   * Orçamento DESLIGADO (`balance.enabled: false`).
   *
   * O fail-closed acima (materializar 0 para quem não tem política) só é
   * legítimo quando o produto está de fato operando em modo orçamento. Com o
   * interruptor desligado, o chokepoint real de gasto (`BaseClient`,
   * `chatV1`/`chatV2`) nem consulta orçamento — então gravar teto aqui
   * apagaria, via `$set` absoluto e sem guardar o valor anterior, o saldo real
   * de todo usuário sem política própria a cada login.
   *
   * Quem decide SE sincroniza é quem chama, não `syncUserBudget` — mesmo
   * padrão de `checkBalance` e do `setBalanceConfig` logo adiante na cadeia.
   */
  describe('com o orçamento desligado (balance.enabled: false)', () => {
    beforeEach(() => {
      mockBalanceEnabled = false;
    });

    it('não toca no saldo real de quem não tem política nenhuma', async () => {
      await Balance.create({ user: mockLoginUserId, tokenCredits: 7_500_000 });

      const res = await request(makeApp()).post('/api/auth/login').send({});

      expect(res.status).toBe(200);
      const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
      expect(balance.tokenCredits).toBe(7_500_000);
      expect(balance.periodLimit).toBeUndefined();
    });

    it('não materializa teto nem para quem TEM política', async () => {
      await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });
      await Balance.create({ user: mockLoginUserId, tokenCredits: 7_500_000 });

      await request(makeApp()).post('/api/auth/login').send({});

      const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
      expect(balance.tokenCredits).toBe(7_500_000);
    });

    it('não cria Balance para quem ainda não tem', async () => {
      await request(makeApp()).post('/api/auth/login').send({});

      expect(await Balance.countDocuments({ user: mockLoginUserId })).toBe(0);
    });
  });

  /* Contraprova do bloco acima: com o interruptor LIGADO, o fail-closed
   * continua valendo e sobrescreve o saldo pré-existente de quem não tem
   * política. Este é o comportamento desejado da feature — o fix gateia
   * quando ele roda, não o que ele faz. */
  it('com o orçamento ligado, o fail-closed ainda sobrescreve saldo pré-existente', async () => {
    await Balance.create({ user: mockLoginUserId, tokenCredits: 7_500_000 });

    await request(makeApp()).post('/api/auth/login').send({});

    const balance = await Balance.findOne({ user: mockLoginUserId }).lean();
    expect(balance.tokenCredits).toBe(0);
    expect(balance.periodLimit).toBe(0);
  });
});
