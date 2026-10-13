import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { balanceSchema, createMethods, transactionSchema } from '@librechat/data-schemas';
import {
  FALLBACK_IMAGE_PRICE_USD,
  buildImageCostEntry,
  isImageChargeEnabled,
  readLiteLLMResponseCost,
  recordImageCost,
} from './imageCost';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe('readLiteLLMResponseCost', () => {
  it('lê de Headers (SDK) e de objeto (axios)', () => {
    expect(readLiteLLMResponseCost(new Headers({ 'x-litellm-response-cost': '0.042' }))).toBe(
      0.042,
    );
    expect(readLiteLLMResponseCost({ 'x-litellm-response-cost': '0.05' })).toBe(0.05);
  });

  it.each([
    [undefined],
    [{}],
    [{ 'x-litellm-response-cost': 'abc' }],
    [{ 'x-litellm-response-cost': '-1' }],
    [{ 'x-litellm-response-cost': '' }],
    /* Zero = a LiteLLM não precificou: cai no preço de catálogo, não vira grátis. */
    [{ 'x-litellm-response-cost': 0 }],
    [{ 'x-litellm-response-cost': '0' }],
  ])('sem valor válido → undefined (%p)', (headers) => {
    expect(readLiteLLMResponseCost(headers)).toBeUndefined();
  });
});

describe('isImageChargeEnabled (BUDGET_IMAGE_CHARGE)', () => {
  it('ligado por padrão; só `off` desliga', () => {
    expect(isImageChargeEnabled(undefined)).toBe(true);
    expect(isImageChargeEnabled('on')).toBe(true);
    expect(isImageChargeEnabled(' OFF ')).toBe(false);
  });
});

describe('buildImageCostEntry', () => {
  const base = { user: 'u1', model: 'tnb-gpt-image-1', conversationId: 'c1', images: 2 };

  it('header: a linha nasce reconciliada com o custo real', () => {
    const built = buildImageCostEntry({ ...base, headerCostUsd: 0.08 });

    expect(built?.source).toBe('litellm');
    expect(built?.entry.doc).toMatchObject({
      tokenType: 'credits',
      context: 'image_generation',
      tokenValue: -80_000,
      realCostUsd: 0.08,
      costReconcileStatus: 'ok',
    });
  });

  it('sem header: preço de catálogo × imagens, sem se passar por custo real', () => {
    const built = buildImageCostEntry({ ...base, perImageUsd: 0.04 });

    expect(built?.source).toBe('catalog');
    expect(built?.entry.tokenValue).toBe(-80_000);
    expect(built?.entry.doc.realCostUsd).toBeUndefined();
  });

  it('sem preço nenhum: cobra o preço de segurança — nenhuma imagem sai de graça', () => {
    const built = buildImageCostEntry(base);

    expect(built.source).toBe('fallback');
    /* 2 imagens × US$ 0,25. */
    expect(built.costUsd).toBe(2 * FALLBACK_IMAGE_PRICE_USD);
    expect(built.entry.tokenValue).toBe(-500_000);
    /* Não é custo real: fica fora da reconciliação como estimativa. */
    expect(built.entry.doc.realCostUsd).toBeUndefined();
  });
});

describe('recordImageCost (Mongo real)', () => {
  let mongoServer: MongoMemoryServer;
  let Transaction: mongoose.Model<unknown>;
  let Balance: mongoose.Model<unknown>;
  let db: ReturnType<typeof createMethods>;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    Transaction = mongoose.models.Transaction || mongoose.model('Transaction', transactionSchema);
    Balance = mongoose.models.Balance || mongoose.model('Balance', balanceSchema);
    db = createMethods(mongoose);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('debita o saldo e grava a transação marcada como debitada', async () => {
    const user = new mongoose.Types.ObjectId().toString();
    await Balance.create({ user, tokenCredits: 100_000 });

    const res = await recordImageCost(
      {
        user,
        model: 'tnb-gpt-image-1',
        conversationId: 'c1',
        images: 1,
        headerCostUsd: 0.042,
        balance: { enabled: true },
      },
      { insertMany: db.bulkInsertTransactions, updateBalance: db.updateBalance },
    );

    expect(res).toEqual({ source: 'litellm', costUsd: 0.042 });
    const balance = (await Balance.findOne({ user }).lean()) as unknown as { tokenCredits: number };
    expect(balance.tokenCredits).toBe(58_000);
    const tx = (await Transaction.findOne({ user }).lean()) as Record<string, unknown>;
    expect(tx).toMatchObject({ balanceDebited: true, realCostUsd: 0.042, tokenType: 'credits' });
  });

  it('transações desligadas: não grava nem debita', async () => {
    const user = new mongoose.Types.ObjectId().toString();

    const res = await recordImageCost(
      {
        user,
        model: 'm',
        conversationId: 'c1',
        images: 1,
        headerCostUsd: 0.04,
        transactions: { enabled: false },
      },
      { insertMany: db.bulkInsertTransactions, updateBalance: db.updateBalance },
    );

    expect(res).toBeNull();
    expect(await Transaction.countDocuments({ user })).toBe(0);
  });
});
