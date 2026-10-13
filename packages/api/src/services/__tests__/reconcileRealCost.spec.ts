import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { balanceSchema, transactionSchema } from '@librechat/data-schemas';
import type { BillingRate } from '@librechat/data-schemas';
import type { PendingGroup, PricingFinding, ReconcileDeps } from '../reconcileRealCost';
import type { SpendLogEntry } from '../litellmSpend';
import {
  assessSpendEntry,
  getTrueUpMode,
  nextAttemptAt,
  reconcileRecentTransactions,
} from '../reconcileRealCost';
import { createRealCostStore, SETTLE_MS } from '../realCostStore';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

let mongoServer: MongoMemoryServer;
let Transaction: mongoose.Model<unknown>;
let Balance: mongoose.Model<unknown>;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  Transaction = mongoose.models.Transaction || mongoose.model('Transaction', transactionSchema);
  Balance = mongoose.models.Balance || mongoose.model('Balance', balanceSchema);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

const NOW = new Date('2026-09-28T20:00:00Z');
/** Velha o bastante para passar da janela de assentamento. */
const SETTLED = new Date(NOW.getTime() - SETTLE_MS - 60_000);
const MODEL = 'tnb-claude-opus-5';
/** Opus 5, preço da fatura: US$ 5 / 25 por 1M. */
const OPUS: BillingRate = { prompt: 5, completion: 25, read: 0.5, write: 6.25 };

/** Custo coerente (1,00×) para os tokens dados, no preço do Opus. */
const coherentSpend = (prompt: number, completion: number) =>
  (prompt * OPUS.prompt + completion * OPUS.completion) / 1_000_000;

interface Message {
  user: mongoose.Types.ObjectId;
  key: string;
  ids?: string[];
  promptValue: number;
  completionValue: number;
  debited?: boolean;
  createdAt?: Date;
}

async function insertMessage(msg: Message) {
  const base = {
    user: msg.user,
    conversationId: 'c1',
    model: MODEL,
    context: 'message',
    litellmRequestId: msg.key,
    ...(msg.ids ? { litellmRequestIds: msg.ids } : {}),
    ...(msg.debited === false ? {} : { balanceDebited: true }),
  };
  const createdAt = msg.createdAt ?? SETTLED;
  await Transaction.collection.insertMany([
    { ...base, tokenType: 'prompt', rawAmount: -100, tokenValue: -msg.promptValue, createdAt },
    {
      ...base,
      tokenType: 'completion',
      rawAmount: -50,
      tokenValue: -msg.completionValue,
      createdAt,
    },
  ]);
}

function spendLog(entries: Record<string, Omit<SpendLogEntry, 'requestId'>>) {
  return jest.fn(async (requestId: string): Promise<SpendLogEntry | null> => {
    const entry = entries[requestId];
    return entry ? { requestId, ...entry } : null;
  });
}

function buildDeps(overrides: Partial<ReconcileDeps> = {}): ReconcileDeps & {
  findings: PricingFinding[];
} {
  const findings: PricingFinding[] = [];
  return {
    ...createRealCostStore({ Transaction, Balance }),
    resolveRate: (model: string) => (model === MODEL ? OPUS : undefined),
    onPricingFinding: (finding) => {
      findings.push(finding);
    },
    findings,
    ...overrides,
  };
}

async function rows(key: string) {
  const docs = (await Transaction.find({ litellmRequestId: key }).lean()) as Array<
    Record<string, unknown>
  >;
  return Object.fromEntries(docs.map((d) => [d.tokenType as string, d]));
}

async function credits(user: mongoose.Types.ObjectId) {
  const doc = (await Balance.findOne({ user }).lean()) as { tokenCredits: number } | null;
  return doc?.tokenCredits;
}

describe('reconcileRecentTransactions — acerto pelo custo real', () => {
  it('soma TODAS as chamadas da mensagem e cobra só a diferença', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    /* Agente com 3 chamadas; o app estimou 1.000 créditos (US$ 0,001). */
    await insertMessage({
      user,
      key: 'chatcmpl-3',
      ids: ['chatcmpl-1', 'chatcmpl-2', 'chatcmpl-3'],
      promptValue: 600,
      completionValue: 400,
    });
    const lookupSpend = spendLog({
      'chatcmpl-1': { spend: coherentSpend(200, 40), promptTokens: 200, completionTokens: 40 },
      'chatcmpl-2': { spend: coherentSpend(400, 40), promptTokens: 400, completionTokens: 40 },
      'chatcmpl-3': { spend: coherentSpend(600, 80), promptTokens: 600, completionTokens: 80 },
    });
    const real = coherentSpend(200, 40) + coherentSpend(400, 40) + coherentSpend(600, 80);

    const res = await reconcileRecentTransactions(buildDeps({ lookupSpend }), {
      now: NOW,
      trueUpMode: 'apply',
    });

    expect(lookupSpend).toHaveBeenCalledTimes(3);
    expect(res).toMatchObject({ scanned: 1, reconciled: 1, trueUps: 1 });
    const delta = Math.round(real * 1_000_000) - 1000;
    expect(await credits(user)).toBe(1_000_000 - delta);
    const { prompt, completion } = await rows('chatcmpl-3');
    expect(completion.realCostUsd).toBeCloseTo(real, 10);
    expect(prompt.realCostUsd).toBe(0);
    expect(completion.costReconcileStatus).toBe('ok');
    expect(completion.balanceTrueUpCredits).toBe(delta);
    expect(completion.balanceTrueUpPendingCredits).toBeUndefined();
  });

  it('nunca devolve: custo real abaixo da estimativa não mexe no saldo', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 50_000 });
    await insertMessage({ user, key: 'k1', promptValue: 30_000, completionValue: 20_000 });
    const lookupSpend = spendLog({
      k1: { spend: coherentSpend(100, 50), promptTokens: 100, completionTokens: 50 },
    });

    await reconcileRecentTransactions(buildDeps({ lookupSpend }), {
      now: NOW,
      trueUpMode: 'apply',
    });

    expect(await credits(user)).toBe(50_000);
    expect((await rows('k1')).completion.balanceTrueUpCredits).toBeUndefined();
  });

  it('é idempotente: dois ciclos cobram uma vez só', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const lookupSpend = spendLog({
      k1: { spend: coherentSpend(1000, 500), promptTokens: 1000, completionTokens: 500 },
    });
    const deps = buildDeps({ lookupSpend });

    await reconcileRecentTransactions(deps, { now: NOW, trueUpMode: 'apply' });
    const afterFirst = await credits(user);
    const second = await reconcileRecentTransactions(deps, { now: NOW, trueUpMode: 'apply' });

    expect(second.scanned).toBe(0);
    expect(await credits(user)).toBe(afterFirst);
    expect(afterFirst).toBeLessThan(1_000_000);
  });

  it('respeita o piso em zero', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1000 });
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const lookupSpend = spendLog({
      k1: { spend: coherentSpend(10_000, 5_000), promptTokens: 10_000, completionTokens: 5_000 },
    });

    await reconcileRecentTransactions(buildDeps({ lookupSpend }), {
      now: NOW,
      trueUpMode: 'apply',
    });

    expect(await credits(user)).toBe(0);
  });

  it('modo sombra (padrão) registra a diferença e não toca o saldo', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const lookupSpend = spendLog({
      k1: { spend: coherentSpend(1000, 500), promptTokens: 1000, completionTokens: 500 },
    });

    const res = await reconcileRecentTransactions(buildDeps({ lookupSpend }), { now: NOW });

    expect(res.shadowTrueUps).toBe(1);
    expect(await credits(user)).toBe(1_000_000);
    const { prompt, completion } = await rows('k1');
    expect(completion.balanceTrueUpShadowCredits).toBe(
      Math.round(coherentSpend(1000, 500) * 1_000_000) - 200,
    );
    expect(prompt.balanceTrueUpShadowCredits).toBeUndefined();
    expect(completion.balanceTrueUpCredits).toBeUndefined();
  });

  it('linha sem a marca de débito (anterior ao deploy) ganha custo real, sem acerto', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    await insertMessage({ user, key: 'k1', promptValue: 1, completionValue: 1, debited: false });
    const lookupSpend = spendLog({
      k1: { spend: coherentSpend(1000, 500), promptTokens: 1000, completionTokens: 500 },
    });

    await reconcileRecentTransactions(buildDeps({ lookupSpend }), {
      now: NOW,
      trueUpMode: 'apply',
    });

    expect(await credits(user)).toBe(1_000_000);
    expect((await rows('k1')).completion.realCostUsd).toBeCloseTo(coherentSpend(1000, 500), 10);
  });

  it('não cobra no teto novo uma mensagem anterior à reposição do período', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({
      user,
      tokenCredits: 1_000_000,
      lastPeriodReset: new Date(SETTLED.getTime() + 1000),
    });
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const lookupSpend = spendLog({
      k1: { spend: coherentSpend(1000, 500), promptTokens: 1000, completionTokens: 500 },
    });

    const res = await reconcileRecentTransactions(buildDeps({ lookupSpend }), {
      now: NOW,
      trueUpMode: 'apply',
    });

    expect(res.trueUps).toBe(0);
    expect(await credits(user)).toBe(1_000_000);
  });

  it('linha nova da mesma mensagem chegando no meio do ciclo: não cobra', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const store = createRealCostStore({ Transaction, Balance });
    const lookupSpend = spendLog({
      k1: { spend: coherentSpend(1000, 500), promptTokens: 1000, completionTokens: 500 },
    });
    const findPending: ReconcileDeps['findPending'] = async (params) => {
      const groups = await store.findPending(params);
      await Transaction.collection.insertOne({
        user,
        conversationId: 'c1',
        model: MODEL,
        tokenType: 'completion',
        tokenValue: -500,
        litellmRequestId: 'k1',
        balanceDebited: true,
        createdAt: SETTLED,
      });
      return groups;
    };

    const res = await reconcileRecentTransactions(buildDeps({ lookupSpend, findPending }), {
      now: NOW,
      trueUpMode: 'apply',
    });

    expect(res.trueUps).toBe(0);
    expect(await credits(user)).toBe(1_000_000);
  });

  it('linha legada sem litellmRequestIds usa o próprio id', async () => {
    const user = new mongoose.Types.ObjectId();
    await insertMessage({ user, key: 'chatcmpl-legado', promptValue: 1, completionValue: 1 });
    const lookupSpend = spendLog({
      'chatcmpl-legado': { spend: coherentSpend(10, 5), promptTokens: 10, completionTokens: 5 },
    });

    await reconcileRecentTransactions(buildDeps({ lookupSpend }), { now: NOW });

    expect(lookupSpend).toHaveBeenCalledWith('chatcmpl-legado');
  });
});

describe('reconcileRecentTransactions — custo incoerente vira recomendação (D12)', () => {
  it('custo zero com tokens: não grava custo real, não acerta, recomenda', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const deps = buildDeps({
      lookupSpend: spendLog({ k1: { spend: 0, promptTokens: 1000, completionTokens: 500 } }),
    });

    await reconcileRecentTransactions(deps, { now: NOW, trueUpMode: 'apply' });

    const { prompt, completion } = await rows('k1');
    expect(completion.costReconcileStatus).toBe('zero_cost');
    expect(completion.realCostUsd).toBeUndefined();
    expect(prompt.realCostUsd).toBeUndefined();
    expect(completion.litellmCostUsd).toBe(0);
    expect(await credits(user)).toBe(1_000_000);
    expect(deps.findings).toEqual([expect.objectContaining({ kind: 'zero_cost', model: MODEL })]);
  });

  it('custo fora da faixa [0,1×; 1,3×]: não acerta e recomenda', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const deps = buildDeps({
      lookupSpend: spendLog({
        k1: { spend: coherentSpend(1000, 500) * 10, promptTokens: 1000, completionTokens: 500 },
      }),
    });

    await reconcileRecentTransactions(deps, { now: NOW, trueUpMode: 'apply' });

    const { completion } = await rows('k1');
    expect(completion.costReconcileStatus).toBe('price_mismatch');
    expect(completion.realCostUsd).toBeUndefined();
    expect(await credits(user)).toBe(1_000_000);
    expect(deps.findings[0]).toMatchObject({ kind: 'price_mismatch', model: MODEL });
    expect(deps.findings[0].observed?.ratio).toBeCloseTo(10, 4);
  });

  it('uma chamada incoerente entre várias contamina a mensagem inteira', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    await insertMessage({
      user,
      key: 'b',
      ids: ['a', 'b'],
      promptValue: 100,
      completionValue: 100,
    });
    const deps = buildDeps({
      lookupSpend: spendLog({
        a: { spend: coherentSpend(1000, 500), promptTokens: 1000, completionTokens: 500 },
        b: { spend: 0, promptTokens: 1000, completionTokens: 500 },
      }),
    });

    await reconcileRecentTransactions(deps, { now: NOW, trueUpMode: 'apply' });

    expect((await rows('b')).completion.costReconcileStatus).toBe('zero_cost');
    expect(await credits(user)).toBe(1_000_000);
  });

  it('sem preço declarado: grava o custo da LiteLLM, sem acerto, e recomenda', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const deps = buildDeps({
      resolveRate: () => undefined,
      lookupSpend: spendLog({ k1: { spend: 0.05, promptTokens: 1000, completionTokens: 500 } }),
    });

    await reconcileRecentTransactions(deps, { now: NOW, trueUpMode: 'apply' });

    const { completion } = await rows('k1');
    expect(completion.costReconcileStatus).toBe('unverified');
    expect(completion.realCostUsd).toBe(0.05);
    expect(await credits(user)).toBe(1_000_000);
    expect(deps.findings[0]).toMatchObject({ kind: 'no_litellm_price' });
  });

  it('confere pela faixa >200k quando o prompt passa do limite', () => {
    const rate: BillingRate = {
      prompt: 2,
      completion: 12,
      premium: { threshold: 200_000, prompt: 4, completion: 18 },
    };
    const promptTokens = 300_000;
    const completionTokens = 1000;
    const premiumSpend = (promptTokens * 4 + completionTokens * 18) / 1_000_000;

    expect(
      assessSpendEntry(
        { requestId: 'x', spend: premiumSpend, promptTokens, completionTokens },
        rate,
      ).ratio,
    ).toBeCloseTo(1, 6);
  });
});

describe('reconcileRecentTransactions — busca e espaçamento', () => {
  it('id que ainda não apareceu no spend log espera, com espaçamento crescente', async () => {
    const user = new mongoose.Types.ObjectId();
    await insertMessage({ user, key: 'k1', ids: ['k0', 'k1'], promptValue: 1, completionValue: 1 });
    const lookupSpend = spendLog({
      k0: { spend: coherentSpend(10, 5), promptTokens: 10, completionTokens: 5 },
    });
    const deps = buildDeps({ lookupSpend });

    const first = await reconcileRecentTransactions(deps, { now: NOW });
    const { completion } = await rows('k1');
    expect(first.deferred).toBe(1);
    expect(completion.costReconcileAttempts).toBe(1);
    expect(completion.costReconciledAt).toBeUndefined();

    /* Antes do horário agendado, nem é lido. */
    const early = await reconcileRecentTransactions(deps, {
      now: new Date(NOW.getTime() + 60_000),
    });
    expect(early.scanned).toBe(0);

    const later = await reconcileRecentTransactions(deps, {
      now: new Date(NOW.getTime() + 3 * 60_000),
    });
    expect(later.scanned).toBe(1);
    expect((await rows('k1')).completion.costReconcileAttempts).toBe(2);
  });

  it('não lê linha recém-gravada (prompt e resposta são duas escritas)', async () => {
    const user = new mongoose.Types.ObjectId();
    await insertMessage({
      user,
      key: 'k1',
      promptValue: 1,
      completionValue: 1,
      createdAt: new Date(NOW.getTime() - 10_000),
    });

    const res = await reconcileRecentTransactions(buildDeps({ lookupSpend: spendLog({}) }), {
      now: NOW,
    });

    expect(res.scanned).toBe(0);
  });

  it('janela de 7 dias, não de 1 hora', async () => {
    const user = new mongoose.Types.ObjectId();
    await insertMessage({
      user,
      key: 'k1',
      promptValue: 1,
      completionValue: 1,
      createdAt: new Date(NOW.getTime() - 3 * 24 * 60 * 60 * 1000),
    });

    const res = await reconcileRecentTransactions(
      buildDeps({
        lookupSpend: spendLog({ k1: { spend: 0.001, promptTokens: 100, completionTokens: 20 } }),
      }),
      { now: NOW },
    );

    expect(res.reconciled).toBe(1);
  });

  it('sem preço carregado, o ciclo inteiro espera', async () => {
    const user = new mongoose.Types.ObjectId();
    await insertMessage({ user, key: 'k1', promptValue: 1, completionValue: 1 });
    const lookupSpend = spendLog({});

    const res = await reconcileRecentTransactions(
      buildDeps({ lookupSpend, isRateSourceReady: () => false }),
      { now: NOW },
    );

    expect(res.skipped).toBe(true);
    expect(lookupSpend).not.toHaveBeenCalled();
  });
});

describe('funções puras', () => {
  it.each([
    [0.1, 'ok'],
    [1.3, 'ok'],
    [0.09, 'price_mismatch'],
    [1.31, 'price_mismatch'],
  ])('razão %s → %s', (ratio, status) => {
    const spend = coherentSpend(1000, 500) * ratio;
    expect(
      assessSpendEntry({ requestId: 'x', spend, promptTokens: 1000, completionTokens: 500 }, OPUS)
        .status,
    ).toBe(status);
  });

  it('custo zero sem tokens é coerente (chamada vazia)', () => {
    expect(
      assessSpendEntry({ requestId: 'x', spend: 0, promptTokens: 0, completionTokens: 0 }, OPUS)
        .status,
    ).toBe('ok');
  });

  it('custo zero de resposta servida pelo cache da LiteLLM é legítimo', () => {
    expect(
      assessSpendEntry(
        { requestId: 'x', spend: 0, promptTokens: 1000, completionTokens: 500, cacheHit: true },
        OPUS,
      ).status,
    ).toBe('ok');
  });

  it('espaçamento: 2, 4, 8… minutos, até 6 h', () => {
    const minutes = (attempts: number) =>
      (nextAttemptAt(NOW, attempts).getTime() - NOW.getTime()) / 60_000;
    expect([1, 2, 3].map(minutes)).toEqual([2, 4, 8]);
    expect(minutes(20)).toBe(360);
  });

  it('modo do acerto: sombra por padrão', () => {
    expect(getTrueUpMode(undefined)).toBe('shadow');
    expect(getTrueUpMode('APPLY')).toBe('apply');
    expect(getTrueUpMode('off')).toBe('off');
    expect(getTrueUpMode('aplicar')).toBe('shadow');
  });
});

/**
 * Achados da revisão: toda dúvida sobre se o grupo É a mensagem inteira, ou se o
 * custo é DESTE usuário, resolve para não cobrar.
 */
describe('reconcileRecentTransactions — grupo que não é a mensagem inteira', () => {
  it('parte da mensagem já reconciliada: nem custo real nem acerto', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    await insertMessage({ user, key: 'k1', promptValue: 5_000, completionValue: 3_000 });
    /* Queda no meio de um ciclo, ou pod antigo no rollout, gravou só o prompt. */
    await Transaction.collection.updateOne(
      { litellmRequestId: 'k1', tokenType: 'prompt' },
      { $set: { costReconciledAt: SETTLED } },
    );
    const lookupSpend = spendLog({
      k1: { spend: coherentSpend(1000, 360), promptTokens: 1000, completionTokens: 360 },
    });

    const res = await reconcileRecentTransactions(buildDeps({ lookupSpend }), {
      now: NOW,
      trueUpMode: 'apply',
    });

    expect(res.trueUps).toBe(0);
    expect(await credits(user)).toBe(1_000_000);
    const { completion } = await rows('k1');
    expect(completion.costReconciledAt).toBeDefined();
    expect(completion.realCostUsd).toBeUndefined();
  });

  it('mesmo id da LiteLLM em dois usuários: não atribui a ninguém', async () => {
    const a = new mongoose.Types.ObjectId();
    const b = new mongoose.Types.ObjectId();
    await Balance.create([
      { user: a, tokenCredits: 1_000_000 },
      { user: b, tokenCredits: 1_000_000 },
    ]);
    await insertMessage({ user: a, key: 'cacheado', promptValue: 100, completionValue: 100 });
    await insertMessage({ user: b, key: 'cacheado', promptValue: 100, completionValue: 100 });
    const lookupSpend = spendLog({
      cacheado: { spend: coherentSpend(10_000, 500), promptTokens: 10_000, completionTokens: 500 },
    });

    await reconcileRecentTransactions(buildDeps({ lookupSpend }), {
      now: NOW,
      trueUpMode: 'apply',
    });

    expect(lookupSpend).not.toHaveBeenCalled();
    expect(await credits(a)).toBe(1_000_000);
    expect(await credits(b)).toBe(1_000_000);
    const docs = (await Transaction.find({ litellmRequestId: 'cacheado' }).lean()) as Array<
      Record<string, unknown>
    >;
    expect(docs.every((d) => d.costReconcileStatus === 'shared_id')).toBe(true);
    expect(docs.every((d) => d.realCostUsd === undefined)).toBe(true);
  });

  it('linha nova chegando entre a leitura e a gravação: não cobra', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const store = createRealCostStore({ Transaction, Balance });
    const finalizeGroup: ReconcileDeps['finalizeGroup'] = async (group, outcome) => {
      await Transaction.collection.insertOne({
        user,
        conversationId: 'c1',
        model: MODEL,
        tokenType: 'completion',
        tokenValue: -500,
        litellmRequestId: 'k1',
        balanceDebited: true,
        createdAt: SETTLED,
      });
      return store.finalizeGroup(group, outcome);
    };
    const lookupSpend = spendLog({
      k1: { spend: coherentSpend(1000, 500), promptTokens: 1000, completionTokens: 500 },
    });

    const res = await reconcileRecentTransactions(buildDeps({ lookupSpend, finalizeGroup }), {
      now: NOW,
      trueUpMode: 'apply',
    });

    expect(res.trueUps).toBe(0);
    expect(await credits(user)).toBe(1_000_000);
  });

  it('acerto não aplicado (período reposto) não deixa marca de pendente', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({
      user,
      tokenCredits: 1_000_000,
      lastPeriodReset: new Date(SETTLED.getTime() + 1000),
    });
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const lookupSpend = spendLog({
      k1: { spend: coherentSpend(1000, 500), promptTokens: 1000, completionTokens: 500 },
    });

    await reconcileRecentTransactions(buildDeps({ lookupSpend }), {
      now: NOW,
      trueUpMode: 'apply',
    });

    const { completion } = await rows('k1');
    expect(completion.balanceTrueUpPendingCredits).toBeUndefined();
    expect(completion.balanceTrueUpCredits).toBeUndefined();
  });

  it('queda entre decidir e cobrar deixa o acerto como pendente, auditável', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 1_000_000 });
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const lookupSpend = spendLog({
      k1: { spend: coherentSpend(1000, 500), promptTokens: 1000, completionTokens: 500 },
    });
    const applyTrueUp = jest.fn().mockRejectedValue(new Error('processo caiu'));

    await reconcileRecentTransactions(buildDeps({ lookupSpend, applyTrueUp }), {
      now: NOW,
      trueUpMode: 'apply',
    });

    const { completion } = await rows('k1');
    expect(completion.balanceTrueUpPendingCredits).toBe(
      Math.round(coherentSpend(1000, 500) * 1_000_000) - 200,
    );
    expect(completion.balanceTrueUpCredits).toBeUndefined();
  });
});

describe('reconcileRecentTransactions — cache de prompt e texto da recomendação', () => {
  it('escrita de cache fora de prompt_tokens não vira "preço errado"', () => {
    /* System grande gravado em cache: 1.000 tokens comuns + 20.000 de escrita a
     * 1,25×, que a LiteLLM registrou em usage_object e NÃO somou em prompt_tokens. */
    const spend =
      (1000 * OPUS.prompt + 20_000 * (OPUS.write as number) + 200 * OPUS.completion) / 1e6;

    const assessment = assessSpendEntry(
      {
        requestId: 'x',
        spend,
        promptTokens: 1000,
        completionTokens: 200,
        cacheWriteTokens: 20_000,
      },
      OPUS,
    );

    expect(assessment.status).toBe('ok');
    expect(assessment.ratio).toBeCloseTo(1, 6);
  });

  it('sem tokens de cache, a mesma razão continua incoerente', () => {
    const spend =
      (1000 * OPUS.prompt + 20_000 * (OPUS.write as number) + 200 * OPUS.completion) / 1e6;

    expect(
      assessSpendEntry({ requestId: 'x', spend, promptTokens: 1000, completionTokens: 200 }, OPUS)
        .status,
    ).toBe('price_mismatch');
  });

  it('custo zero com preço declarado aponta o override não aplicado, não "declare o preço"', async () => {
    const user = new mongoose.Types.ObjectId();
    await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
    const deps = buildDeps({
      lookupSpend: spendLog({ k1: { spend: 0, promptTokens: 1000, completionTokens: 500 } }),
    });

    await reconcileRecentTransactions(deps, { now: NOW });

    expect(deps.findings[0].detail).toContain('não o aplicou ao custo');
    expect(deps.findings[0].detail).not.toContain('Declare input_cost_per_token');
  });
});

/**
 * `finalizeGroup` e `applyTrueUp` não usam update com pipeline (o DocumentDB 5.0 não
 * aceita `$set` de estágio nem `$$REMOVE`). Estes testes fixam o que o pipeline
 * garantia: a trava por linha, o piso em zero e a ausência de upsert.
 */
describe('realCostStore — escrita sem pipeline', () => {
  const store = () => createRealCostStore({ Transaction, Balance });

  async function pendingGroup(user: mongoose.Types.ObjectId, key = 'k1'): Promise<PendingGroup> {
    const found = await store().findPending({
      since: new Date(SETTLED.getTime() - 60_000),
      now: NOW,
      limit: 10,
    });
    const group = found.find((g) => g.key === key && g.user === String(user));
    if (!group) {
      throw new Error(`grupo ${key} não encontrado`);
    }
    return group;
  }

  describe('finalizeGroup', () => {
    it('custo real e custo da LiteLLM ficam na âncora; a outra linha recebe 0 e perde o custo antigo', async () => {
      const user = new mongoose.Types.ObjectId();
      await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
      await Transaction.updateOne(
        { litellmRequestId: 'k1', tokenType: 'prompt' },
        { $set: { litellmCostUsd: 9 } },
      );
      const group = await pendingGroup(user);

      const written = await store().finalizeGroup(group, {
        status: 'ok',
        litellmCostUsd: 0.5,
        realCostUsd: 0.5,
        reconciledAt: NOW,
      });

      const { prompt, completion } = await rows('k1');
      expect(written).toBe(2);
      expect(completion).toMatchObject({
        costReconcileStatus: 'ok',
        litellmCostUsd: 0.5,
        realCostUsd: 0.5,
      });
      expect(prompt).toMatchObject({ costReconcileStatus: 'ok', realCostUsd: 0 });
      expect(prompt.litellmCostUsd).toBeUndefined();
      expect(prompt.costReconciledAt).toEqual(NOW);
    });

    it('sem custo no resultado (id compartilhado), só marca o estado e não inventa campos', async () => {
      const user = new mongoose.Types.ObjectId();
      await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
      const group = await pendingGroup(user);

      const written = await store().finalizeGroup(group, {
        status: 'shared_id',
        reconciledAt: NOW,
      });

      const { prompt, completion } = await rows('k1');
      expect(written).toBe(2);
      for (const row of [prompt, completion]) {
        expect(row.costReconcileStatus).toBe('shared_id');
        expect(row.realCostUsd).toBeUndefined();
        expect(row.litellmCostUsd).toBeUndefined();
      }
    });

    it('dois processos ao mesmo tempo: só um grava o grupo, e o custo conta uma vez', async () => {
      const user = new mongoose.Types.ObjectId();
      await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
      const group = await pendingGroup(user);

      const results = await Promise.all([
        store().finalizeGroup(group, {
          status: 'ok',
          litellmCostUsd: 1,
          realCostUsd: 1,
          reconciledAt: NOW,
        }),
        store().finalizeGroup(group, {
          status: 'ok',
          litellmCostUsd: 2,
          realCostUsd: 2,
          reconciledAt: NOW,
        }),
      ]);

      const { prompt, completion } = await rows('k1');
      expect([...results].sort()).toEqual([0, 2]);
      expect((completion.realCostUsd as number) + (prompt.realCostUsd as number)).toBe(
        completion.litellmCostUsd,
      );
    });

    it('âncora já reconciliada: devolve 0 e não mexe nas outras linhas', async () => {
      const user = new mongoose.Types.ObjectId();
      await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
      const group = await pendingGroup(user);
      await Transaction.updateOne(
        { litellmRequestId: 'k1', tokenType: 'completion' },
        { $set: { costReconciledAt: SETTLED, costReconcileStatus: 'ok' } },
      );

      const written = await store().finalizeGroup(group, {
        status: 'ok',
        litellmCostUsd: 1,
        realCostUsd: 1,
        reconciledAt: NOW,
      });

      const { prompt } = await rows('k1');
      expect(written).toBe(0);
      expect(prompt.costReconciledAt).toBeUndefined();
      expect(prompt.realCostUsd).toBeUndefined();
    });

    it('linha que chegou depois da leitura entra no grupo e o chamador vê gravou ≠ lidas', async () => {
      const user = new mongoose.Types.ObjectId();
      await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100 });
      const group = await pendingGroup(user);
      await Transaction.collection.insertOne({
        user,
        litellmRequestId: 'k1',
        tokenType: 'prompt',
        rawAmount: -1,
        tokenValue: -1,
        createdAt: SETTLED,
      });

      const written = await store().finalizeGroup(group, {
        status: 'ok',
        litellmCostUsd: 1,
        realCostUsd: 1,
        reconciledAt: NOW,
      });

      expect(written).toBe(3);
      expect(group.rows).toBe(2);
    });
  });

  describe('applyTrueUp', () => {
    async function groupFor(user: mongoose.Types.ObjectId, createdAt = SETTLED) {
      await insertMessage({ user, key: 'k1', promptValue: 100, completionValue: 100, createdAt });
      return pendingGroup(user);
    }

    it('com saldo suficiente, desconta exatamente o acerto', async () => {
      const user = new mongoose.Types.ObjectId();
      await Balance.create({ user, tokenCredits: 1000 });
      const group = await groupFor(user);

      await expect(store().applyTrueUp(group, 300)).resolves.toBe(true);

      expect(await credits(user)).toBe(700);
    });

    it('saldo igual ao acerto zera', async () => {
      const user = new mongoose.Types.ObjectId();
      await Balance.create({ user, tokenCredits: 300 });
      const group = await groupFor(user);

      await expect(store().applyTrueUp(group, 300)).resolves.toBe(true);

      expect(await credits(user)).toBe(0);
    });

    it('saldo menor que o acerto fica em zero, nunca negativo', async () => {
      const user = new mongoose.Types.ObjectId();
      await Balance.create({ user, tokenCredits: 100 });
      const group = await groupFor(user);

      await expect(store().applyTrueUp(group, 300)).resolves.toBe(true);

      expect(await credits(user)).toBe(0);
    });

    it('saldo já negativo volta para zero', async () => {
      const user = new mongoose.Types.ObjectId();
      await Balance.create({ user, tokenCredits: -50 });
      const group = await groupFor(user);

      await expect(store().applyTrueUp(group, 300)).resolves.toBe(true);

      expect(await credits(user)).toBe(0);
    });

    it('registro de saldo sem o campo tokenCredits fica em zero', async () => {
      const user = new mongoose.Types.ObjectId();
      await Balance.collection.insertOne({ user });
      const group = await groupFor(user);

      await expect(store().applyTrueUp(group, 300)).resolves.toBe(true);

      expect(await credits(user)).toBe(0);
    });

    it('sem registro de saldo não cria um (nunca há upsert)', async () => {
      const user = new mongoose.Types.ObjectId();
      const group = await groupFor(user);

      await expect(store().applyTrueUp(group, 300)).resolves.toBe(false);

      expect(await Balance.countDocuments({ user })).toBe(0);
    });

    it('mensagem anterior à reposição do período não é cobrada', async () => {
      const user = new mongoose.Types.ObjectId();
      await Balance.create({
        user,
        tokenCredits: 1000,
        lastPeriodReset: new Date(SETTLED.getTime() + 60_000),
      });
      const group = await groupFor(user);

      await expect(store().applyTrueUp(group, 300)).resolves.toBe(false);

      expect(await credits(user)).toBe(1000);
    });

    it('acertos concorrentes nunca deixam o saldo negativo nem cobram além do que havia', async () => {
      const user = new mongoose.Types.ObjectId();
      await Balance.create({ user, tokenCredits: 450 });
      const group = await groupFor(user);

      const results = await Promise.all(
        Array.from({ length: 10 }, () => store().applyTrueUp(group, 100)),
      );

      expect(results.every(Boolean)).toBe(true);
      expect(await credits(user)).toBe(0);
    });

    it('acertos concorrentes com saldo de sobra cobram cada um uma vez', async () => {
      const user = new mongoose.Types.ObjectId();
      await Balance.create({ user, tokenCredits: 10_000 });
      const group = await groupFor(user);

      await Promise.all(Array.from({ length: 10 }, () => store().applyTrueUp(group, 100)));

      expect(await credits(user)).toBe(9000);
    });
  });
});
