const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { MongoMemoryServer } = require('mongodb-memory-server');

// Mock the config/connect module to prevent connection attempts during tests
jest.mock('../connect', () => jest.fn().mockResolvedValue(true));

// Disable console for tests
logger.silent = true;

describe('materialize-budget', () => {
  let mongoServer;
  let User, Balance, BudgetPolicy, Group;
  let materializeBudget;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());

    const dbModels = require('~/db/models');
    User = dbModels.User;
    Balance = dbModels.Balance;
    BudgetPolicy = dbModels.BudgetPolicy;
    Group = dbModels.Group;

    materializeBudget = require('../materialize-budget');
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await User.deleteMany({});
    await Balance.deleteMany({});
    await BudgetPolicy.deleteMany({});
    await Group.deleteMany({});
  });

  function createUser(overrides = {}) {
    return User.create({ provider: 'openid', ...overrides });
  }

  it('dry-run não cria nenhum Balance', async () => {
    await createUser({ email: 'a@tnb.com.br' });
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });

    const result = await materializeBudget({ apply: false });

    expect(result.wouldCreate).toBe(1);
    expect(await Balance.countDocuments({})).toBe(0);
  });

  it('--apply cria o Balance com o teto da cascata', async () => {
    const user = await createUser({ email: 'a@tnb.com.br' });
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });

    await materializeBudget({ apply: true });

    const balance = await Balance.findOne({ user: user._id }).lean();
    expect(balance.tokenCredits).toBe(25_000_000);
    expect(balance.periodLimit).toBe(25_000_000);
  });

  it('materializa Balance zero para quem não tem política aplicável', async () => {
    const user = await createUser({ email: 'a@terceirizada.com' });

    const result = await materializeBudget({ apply: true });

    const balance = await Balance.findOne({ user: user._id }).lean();
    expect(balance.tokenCredits).toBe(0);
    expect(balance.periodLimit).toBe(0);
    expect(result.wouldCreate).toBe(1);
    expect(result.created).toBe(1);
    expect(result.skippedUnlimited).toBe(0);
  });

  it('não cria Balance para unlimited explícito', async () => {
    await createUser({ email: 'a@terceirizada.com' });
    await BudgetPolicy.create({
      scope: 'global',
      monthlyLimitUsd: 0,
      unlimited: true,
    });

    const result = await materializeBudget({ apply: true });

    expect(await Balance.countDocuments({})).toBe(0);
    expect(result.skippedUnlimited).toBe(1);
  });

  it('materializa a política de grupo mais generosa da empresa do usuário', async () => {
    const user = await createUser({
      email: 'a@tnb.com.br',
      tenantId: 'acme',
      idOnTheSource: 'entra-u1',
    });
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 10 });
    await BudgetPolicy.create({ scope: 'tenant', tenantId: 'acme', monthlyLimitUsd: 20 });
    const lowerGroup = await Group.create({
      name: 'Budget 25',
      source: 'entra',
      idOnTheSource: 'entra-g0',
      tenantId: 'acme',
      memberIds: ['entra-u1'],
    });
    const group = await Group.create({
      name: 'Budget 30',
      source: 'entra',
      idOnTheSource: 'entra-g1',
      tenantId: 'acme',
      memberIds: ['entra-u1'],
    });
    const foreignGroup = await Group.create({
      name: 'Foreign budget 999',
      source: 'entra',
      idOnTheSource: 'entra-g2',
      tenantId: 'other',
      memberIds: ['entra-u1'],
    });
    await BudgetPolicy.create({
      scope: 'group',
      groupId: lowerGroup._id,
      monthlyLimitUsd: 25,
    });
    await BudgetPolicy.create({
      scope: 'group',
      groupId: group._id,
      monthlyLimitUsd: 30,
    });
    await BudgetPolicy.create({
      scope: 'group',
      groupId: foreignGroup._id,
      monthlyLimitUsd: 999,
    });

    await materializeBudget({ apply: true });

    const balance = await Balance.findOne({ user: user._id }).lean();
    expect(balance.tokenCredits).toBe(30_000_000);
    expect(balance.periodLimit).toBe(30_000_000);
  });

  it('ignora grupos de tenant quando o usuário ainda não tem tenant confiável', async () => {
    const user = await createUser({
      email: 'pending@terceirizada.com',
      idOnTheSource: 'shared-id',
    });
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 10 });
    const foreignGroup = await Group.create({
      name: 'Foreign budget 999',
      source: 'entra',
      idOnTheSource: 'entra-foreign',
      tenantId: 'other',
      memberIds: ['shared-id'],
    });
    await BudgetPolicy.create({
      scope: 'group',
      groupId: foreignGroup._id,
      monthlyLimitUsd: 999,
    });

    await materializeBudget({ apply: true });

    const balance = await Balance.findOne({ user: user._id }).lean();
    expect(balance.tokenCredits).toBe(10_000_000);
    expect(balance.periodLimit).toBe(10_000_000);
  });

  it('não sobrescreve Balance já existente e relata o skip explícito', async () => {
    const user = await createUser({ email: 'a@tnb.com.br' });
    await Balance.create({ user: user._id, tokenCredits: 7 });
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });

    const result = await materializeBudget({ apply: true });

    const balance = await Balance.findOne({ user: user._id }).lean();
    expect(balance.tokenCredits).toBe(7);
    expect(result.skippedExisting).toBe(1);
  });

  it('relata gravações confirmadas, não intenção', async () => {
    await createUser({ email: 'a@tnb.com.br' });
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });

    const result = await materializeBudget({ apply: true });

    expect(result.created).toBe(1);
  });

  /**
   * `created` precisa contar gravações CONFIRMADAS por `upsertedCount`, não o
   * tamanho do plano (`planned.length`/`wouldCreate`). Dois usuários entram
   * no plano; simula um deles perdendo a corrida do upsert (ex.: outro
   * processo cria o Balance entre o `existing.has(id)` e o `updateOne` real,
   * como no cenário "ghost" do backfill-tenant), forçando `upsertedCount: 0`
   * só para ele. `wouldCreate` reflete o plano inteiro (2); `created` tem que
   * ficar em 1 — o par diverge exatamente quando `created` conta intenção em
   * vez de gravação confirmada.
   */
  it('não conta upsert que não confirmou gravação (upsertedCount: 0)', async () => {
    // Ordem de criação importa: o "ghost" (falha) processa ANTES do "stable"
    // (sucesso) no loop. Isso garante que uma sabotagem tipo
    // `created = planned.length` (em vez de `created += 1`) divirja do valor
    // correto assim que o `stable` for processado — `planned.length` já
    // inclui o `ghost`, então o teste flagraria `created: 2` em vez de `1`.
    const ghost = await createUser({ email: 'b@tnb.com.br' });
    const stable = await createUser({ email: 'a@tnb.com.br' });
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });

    const originalUpdateOne = Balance.updateOne.bind(Balance);
    const updateSpy = jest
      .spyOn(Balance, 'updateOne')
      .mockImplementation((filter, update, opts) => {
        if (String(filter?.user) === ghost._id.toString()) {
          return Promise.resolve({ upsertedCount: 0, matchedCount: 0, modifiedCount: 0 });
        }
        return originalUpdateOne(filter, update, opts);
      });

    let result;
    try {
      result = await materializeBudget({ apply: true });
    } finally {
      updateSpy.mockRestore();
    }

    expect(result.wouldCreate).toBe(2);
    expect(result.created).toBe(1);

    const balanceStable = await Balance.findOne({ user: stable._id }).lean();
    const balanceGhost = await Balance.findOne({ user: ghost._id }).lean();
    expect(balanceStable).not.toBeNull();
    expect(balanceGhost).toBeNull();
  });
});
