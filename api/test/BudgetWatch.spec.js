const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockCompanies = jest.fn();
const mockSnapshot = jest.fn();
const mockGetAppConfig = jest.fn();

jest.mock('~/server/services/Config', () => ({
  getAppConfig: (...args) => mockGetAppConfig(...args),
}));

jest.mock('~/server/utils/tenantResolution', () => ({
  resolveCompaniesForUserIds: (...args) => mockCompanies(...args),
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  ensureBillingRates: jest.fn().mockResolvedValue(undefined),
  getBillingSnapshot: (...args) => mockSnapshot(...args),
}));

const { createModels } = require('@librechat/data-schemas');
const {
  createBudgetWatchCycle,
  ALERT_ACTION,
  ENFORCEMENT_ACTION,
} = require('~/server/services/BudgetWatch');
const { _resetPricingReview } = require('~/server/services/PricingReview');

let mongoServer;
let Transaction;
let Balance;
let AdminAuditLog;

const NOW = new Date('2026-09-28T20:00:00Z');
const HOUR = 60 * 60 * 1000;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  Object.assign(mongoose.models, createModels(mongoose));
  ({ Transaction, Balance } = mongoose.models);
  AdminAuditLog = require('~/models/AdminAuditLog');
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  _resetPricingReview();
  mockCompanies
    .mockReset()
    .mockImplementation(async (ids) => new Map(ids.map((id) => [id, 'tnb'])));
  mockSnapshot.mockReset().mockReturnValue({ origin: 'none', rates: {} });
});

const spend = (user, usd, extra = {}) => ({
  user,
  conversationId: 'c1',
  tokenType: 'completion',
  model: 'tnb-claude-opus-5',
  tokenValue: -Math.round(usd * 1_000_000),
  createdAt: new Date(NOW.getTime() - HOUR),
  ...extra,
});

function cycle(db = {}) {
  return createBudgetWatchCycle({
    models: { Transaction, Balance, AdminAuditLog },
    db,
    leader: async () => true,
  });
}

describe('BudgetWatch — alerta de consumo (D10)', () => {
  it('alerta mais de 50% do teto em 24 h, no Audit Log da empresa do usuário', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 0, periodLimit: 4_000_000 });
    await Transaction.collection.insertMany([spend(user, 1.5), spend(user, 1.0)]);

    const res = await cycle()(NOW);

    expect(res.alerts).toBe(1);
    const entry = await AdminAuditLog.findOne({ action: ALERT_ACTION }).lean();
    expect(entry).toMatchObject({
      targetPrincipalType: 'user',
      targetPrincipalId: String(user),
      tenantId: 'tnb',
      metadata: { rule: 'cap_share', spend24hUsd: 2.5, periodLimitUsd: 4 },
    });
  });

  it('ilimitado acima de US$ 10 também alerta; abaixo, não', async () => {
    const heavy = new mongoose.Types.ObjectId();
    const light = new mongoose.Types.ObjectId();
    await Balance.create([
      { user: heavy, tokenCredits: 0, periodLimit: 4_000_000, wasUnlimited: true },
      { user: light, tokenCredits: 0, wasUnlimited: true },
    ]);
    await Transaction.collection.insertMany([spend(heavy, 12), spend(light, 9)]);

    await cycle()(NOW);

    const entries = await AdminAuditLog.find({ action: ALERT_ACTION }).lean();
    expect(entries.map((e) => [e.targetPrincipalId, e.metadata.rule])).toEqual([
      [String(heavy), 'absolute'],
    ]);
  });

  it('usa o custo real quando reconciliado, e ignora o que passou de 24 h', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 0, periodLimit: 4_000_000 });
    await Transaction.collection.insertMany([
      /* estimativa de US$ 0,50, custo real de US$ 2,10 */
      spend(user, 0.5, { realCostUsd: 2.1 }),
      spend(user, 50, { createdAt: new Date(NOW.getTime() - 30 * HOUR) }),
    ]);

    await cycle()(NOW);

    const entry = await AdminAuditLog.findOne({ action: ALERT_ACTION }).lean();
    expect(entry.metadata.spend24hUsd).toBe(2.1);
  });

  it('um alerta por usuário a cada 24 h', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 0, periodLimit: 4_000_000 });
    await Transaction.collection.insertMany([spend(user, 3)]);

    await cycle()(NOW);
    await cycle()(new Date(NOW.getTime() + HOUR));

    expect(await AdminAuditLog.countDocuments({ action: ALERT_ACTION })).toBe(1);
  });

  it('usuário sem empresa resolvida: alerta sem tenantId (só o Admin Global vê)', async () => {
    mockCompanies.mockResolvedValue(new Map());
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 0, periodLimit: 1_000_000 });
    await Transaction.collection.insertMany([spend(user, 0.9)]);

    await cycle()(NOW);

    const entry = await AdminAuditLog.findOne({ action: ALERT_ACTION }).lean();
    expect(entry.tenantId).toBeUndefined();
  });

  it('não é líder: não faz nada', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 0, periodLimit: 1_000_000 });
    await Transaction.collection.insertMany([spend(user, 0.9)]);

    const res = await createBudgetWatchCycle({
      models: { Transaction, Balance, AdminAuditLog },
      db: {},
      leader: async () => false,
    })(NOW);

    expect(res).toBeNull();
    expect(await AdminAuditLog.countDocuments({})).toBe(0);
  });
});

describe('BudgetWatch — revisão de preço do catálogo (D12)', () => {
  it('grava recomendação com escopo global, uma por modelo e problema em 24 h', async () => {
    mockSnapshot.mockReturnValue({
      origin: 'live',
      rates: { 'tnb-gpt-5.6-terra': { mode: 'chat', manual: { prompt: 2, completion: 12 } } },
    });

    const first = await cycle()(NOW);
    _resetPricingReview(); // simula reinício: a deduplicação tem que vir do Audit Log
    await cycle()(new Date(NOW.getTime() + HOUR));

    expect(first.pricing).toBe(1);
    const entries = await AdminAuditLog.find({ action: 'pricing_review' }).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      capability: 'no_litellm_price:tnb-gpt-5.6-terra',
      targetName: 'tnb-gpt-5.6-terra',
      metadata: { kind: 'no_litellm_price', suggested: { prompt: 2, completion: 12 } },
    });
    expect(entries[0].tenantId).toBeUndefined();
  });

  it('sem catálogo carregado, não recomenda nada', async () => {
    const res = await cycle()(NOW);

    expect(res.pricing).toBe(0);
    expect(await AdminAuditLog.countDocuments({ action: 'pricing_review' })).toBe(0);
  });
});

/**
 * O caso Fabio: com `balance.enabled` desligado, a pré-checagem não roda e o gasto
 * não sai do saldo — nove dias sem bloqueio nem débito, sem erro nenhum. A vigia
 * tem que gritar enquanto houver orçamento cadastrado e não aplicado.
 */
describe('BudgetWatch — orçamento cadastrado e não aplicado', () => {
  const { logger } = require('@librechat/data-schemas');
  let BudgetPolicy;
  let Config;
  let errorSpy;

  beforeAll(() => {
    ({ BudgetPolicy, Config } = mongoose.models);
  });

  beforeEach(() => {
    errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  const enforcementCycle = (balance) =>
    createBudgetWatchCycle({
      models: { Transaction, Balance, BudgetPolicy, Config, AdminAuditLog },
      db: {},
      leader: async () => true,
      loadBalanceConfig: async () => balance,
    });

  const policy = (extra = {}) =>
    BudgetPolicy.create({ scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 4, ...extra });

  it('saldo desligado com política ativa: erro no log e uma entrada GLOBAL no Audit Log por dia', async () => {
    await policy();

    const first = await enforcementCycle({ enabled: false })(NOW);
    const second = await enforcementCycle({ enabled: false })(new Date(NOW.getTime() + HOUR));

    expect(first.enforcement).toBe(1);
    expect(second.enforcement).toBe(0);
    /* O erro sai a cada ciclo; o Audit Log, uma vez por dia. */
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy.mock.calls[0][0]).toContain('ORÇAMENTO NÃO APLICADO');
    const entries = await AdminAuditLog.find({ action: ENFORCEMENT_ACTION }).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actorName: 'Sistema',
      metadata: { policies: 1, balanceEnabled: false },
    });
    expect(entries[0].tenantId).toBeUndefined();
  });

  it('seção `balance` ausente conta como desligada', async () => {
    await policy();

    const res = await enforcementCycle(null)(NOW);

    expect(res.enforcement).toBe(1);
  });

  it('saldo ligado: nada a alertar', async () => {
    await policy();

    const res = await enforcementCycle({ enabled: true })(NOW);

    expect(res.enforcement).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(await AdminAuditLog.countDocuments({ action: ENFORCEMENT_ACTION })).toBe(0);
  });

  it('sem política ativa (deploy sem orçamento), não alerta', async () => {
    await policy({ enabled: false });

    const res = await enforcementCycle({ enabled: false })(NOW);

    expect(res.enforcement).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  /** Override gravado antes da seção `balance` ser reservada: ainda vale na leitura. */
  const override = (overrides, extra = {}) =>
    Config.create({
      principalType: 'role',
      principalId: `role-${Math.random().toString(36).slice(2)}`,
      principalModel: 'Role',
      priority: 10,
      overrides,
      tenantId: 'tnb',
      ...extra,
    });

  it('saldo ligado no deploy, mas um override de banco o desliga: alerta global', async () => {
    await policy();
    await override({ balance: { enabled: false } });

    const res = await enforcementCycle({ enabled: true })(NOW);

    expect(res.enforcement).toBe(1);
    expect(errorSpy.mock.calls[0][0]).toContain('override(s) de configuração no banco');
    const [entry] = await AdminAuditLog.find({ action: ENFORCEMENT_ACTION }).lean();
    expect(entry).toMatchObject({ metadata: { policies: 1, balanceEnabled: true, overrides: 1 } });
    expect(entry.tenantId).toBeUndefined();
  });

  it('override que não desliga o saldo, ou inativo, não alerta', async () => {
    await policy();
    await override({ balance: { enabled: true } });
    await override({ balance: { startBalance: 0 } });
    await override({ balance: { enabled: false } }, { isActive: false });
    await override({ interface: { modelSelect: false } });

    const res = await enforcementCycle({ enabled: true })(NOW);

    expect(res.enforcement).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('por padrão, lê a configuração BASE — a que vale para todas as empresas', async () => {
    await policy();
    mockGetAppConfig.mockReset().mockResolvedValue({ balance: { enabled: false } });

    const res = await createBudgetWatchCycle({
      models: { Transaction, Balance, BudgetPolicy, Config, AdminAuditLog },
      db: {},
      leader: async () => true,
    })(NOW);

    expect(mockGetAppConfig).toHaveBeenCalledWith({ baseOnly: true });
    expect(res.enforcement).toBe(1);
  });
});
