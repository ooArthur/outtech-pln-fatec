import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IBudgetPolicy } from '~/types/budgetPolicy';
import budgetPolicySchema from '../budgetPolicy';

let mongod: MongoMemoryServer;
let BudgetPolicy: mongoose.Model<IBudgetPolicy>;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  BudgetPolicy = mongoose.model<IBudgetPolicy>('BudgetPolicy', budgetPolicySchema);
  await BudgetPolicy.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await BudgetPolicy.deleteMany({});
});

describe('budgetPolicy', () => {
  it('aplica os defaults de limiar, timezone e enabled', async () => {
    const doc = await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });
    expect(doc.warnThresholdPct).toBe(80);
    expect(doc.timezone).toBe('America/Sao_Paulo');
    expect(doc.enabled).toBe(true);
  });

  /* Duas políticas no mesmo nível tornariam o teto não-determinístico: a cascata
   * escolheria uma das duas por acaso de ordenação. */
  it('recusa duas políticas globais', async () => {
    await BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 25 });
    await expect(BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 50 })).rejects.toThrow();
  });

  it('recusa duas políticas para a mesma empresa', async () => {
    await BudgetPolicy.create({ scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 25 });
    await expect(
      BudgetPolicy.create({ scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 50 }),
    ).rejects.toThrow();
  });

  it('permite empresas diferentes', async () => {
    await BudgetPolicy.create({ scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 25 });
    await expect(
      BudgetPolicy.create({ scope: 'tenant', tenantId: 'tna', monthlyLimitUsd: 50 }),
    ).resolves.toBeDefined();
  });

  it('recusa duas políticas para o mesmo usuário', async () => {
    const userId = new mongoose.Types.ObjectId();
    await BudgetPolicy.create({ scope: 'user', userId, monthlyLimitUsd: 10 });
    await expect(
      BudgetPolicy.create({ scope: 'user', userId, monthlyLimitUsd: 20 }),
    ).rejects.toThrow();
  });

  it('recusa limite negativo', async () => {
    await expect(BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: -1 })).rejects.toThrow();
  });

  /* Zero é um teto legítimo — "esta pessoa não pode gastar nada" é uma política,
   * não um erro de digitação. */
  it('aceita limite zero', async () => {
    await expect(
      BudgetPolicy.create({ scope: 'global', monthlyLimitUsd: 0 }),
    ).resolves.toBeDefined();
  });
});
