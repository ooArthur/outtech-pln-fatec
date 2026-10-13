// api/test/analytics.realcost.spec.js
// Testa o helper de expressão de agregação isolado (exportado do route).
const { realCostCreditsExpr } = require('~/server/routes/admin/analytics');

describe('realCostCreditsExpr', () => {
  it('uses realCostUsd*1e6 when present, else abs(tokenValue)', () => {
    const expr = realCostCreditsExpr();
    // realCostUsd definido → 0.0000539 * 1e6 = 53.9
    // realCostUsd ausente → abs(tokenValue)
    expect(expr).toEqual({
      $ifNull: [{ $multiply: ['$realCostUsd', 1_000_000] }, { $abs: '$tokenValue' }],
    });
  });
});

// Comportamento real, ponta a ponta: roda a expressão de agregação contra um Mongo
// em memória para garantir que a mistura de requests reconciliados/não-reconciliados
// soma corretamente (real cost para os reconciliados, estimativa para os demais).
// O teste acima só valida a forma literal do objeto $ifNull — este valida o resultado.
describe('realCostCreditsExpr — real aggregation (mongodb-memory-server)', () => {
  const mongoose = require('mongoose');
  const { MongoMemoryServer } = require('mongodb-memory-server');
  const { createModels } = require('@librechat/data-schemas');

  let mongoServer;
  let Transaction;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    const models = createModels(mongoose);
    Object.assign(mongoose.models, models);
    Transaction = mongoose.models.Transaction;
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Transaction.deleteMany({});
  });

  it('sums real cost for reconciled requests and the token estimate for unreconciled ones', async () => {
    const user = new mongoose.Types.ObjectId();
    const now = new Date();

    // Request reconciliado: linha completion já tem o custo real gravado (0.0000539 USD
    // → 53.9 créditos) e a linha prompt foi zerada pelo reconciler (evita dupla contagem).
    await Transaction.create([
      {
        user,
        tokenType: 'completion',
        model: 'gpt-4o',
        rawAmount: -50,
        tokenValue: -80, // estimativa antiga, ignorada agora que há realCostUsd
        litellmRequestId: 'chatcmpl-reconciled-1',
        realCostUsd: 0.0000539,
        costReconciledAt: now,
      },
      {
        user,
        tokenType: 'prompt',
        model: 'gpt-4o',
        rawAmount: -20,
        tokenValue: -20,
        litellmRequestId: 'chatcmpl-reconciled-1',
        realCostUsd: 0,
        costReconciledAt: now,
      },
      // Request ainda não reconciliado: sem realCostUsd → cai na estimativa (tokenValue).
      {
        user,
        tokenType: 'completion',
        model: 'gpt-4o',
        rawAmount: -100,
        tokenValue: -100,
        litellmRequestId: 'chatcmpl-pending-1',
      },
      {
        user,
        tokenType: 'prompt',
        model: 'gpt-4o',
        rawAmount: -30,
        tokenValue: -30,
        litellmRequestId: 'chatcmpl-pending-1',
      },
    ]);

    const [row] = await Transaction.aggregate([
      { $match: {} },
      { $group: { _id: null, totalCredits: { $sum: realCostCreditsExpr() } } },
    ]);

    // reconciliado: 0.0000539 * 1e6 (completion) + 0 (prompt zerado) = 53.9
    // pendente: abs(-100) + abs(-30) = 130 (estimativa em créditos de tokenValue)
    const expectedReconciled = 0.0000539 * 1_000_000;
    const expectedPending = 100 + 30;
    expect(row.totalCredits).toBeCloseTo(expectedReconciled + expectedPending, 6);
  });
});
