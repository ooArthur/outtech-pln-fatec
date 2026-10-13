import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IBalance } from '..';
import { findMatchingPattern, matchModelName } from './test-helpers';
import { createTransactionMethods } from './transaction';
import { createSpendTokensMethods } from './spendTokens';
import { createModels } from '~/models';
import { createTxMethods } from './tx';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

/**
 * O que acontece quando o usuário tem US$ 0,10 e a mensagem vai custar mais.
 *
 * Tudo aqui é código real: preço (`getMultiplier`), débito (`spendTokens` →
 * `createTransaction` → `updateBalance`) e saldo, contra um Mongo real em
 * memória. A única coisa reproduzida à mão é a regra do pré-bloqueio, que mora
 * em `packages/api/src/middleware/checkBalance.ts` e é uma linha:
 *
 *     tokenCost = promptTokens × taxaDeEntrada
 *     canSpend  = saldo >= tokenCost
 *
 * Ela está copiada literalmente em `podeEnviar` abaixo e fixada por teste
 * próprio (`checkBalance.spec.ts`). Só o PROMPT é estimado: a resposta não
 * entra na conta, porque o tamanho dela ainda não existe.
 */

const USD = 1_000_000;
const MODELO = 'tenante-claude-opus-5';

let mongoServer: InstanceType<typeof MongoMemoryServer>;
let Balance: mongoose.Model<IBalance>;
let spendTokens: ReturnType<typeof createSpendTokensMethods>['spendTokens'];
let getMultiplier: ReturnType<typeof createTxMethods>['getMultiplier'];

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  Object.assign(mongoose.models, createModels(mongoose));
  Balance = mongoose.models.Balance;
  const txMethods = createTxMethods(mongoose, { matchModelName, findMatchingPattern });
  getMultiplier = txMethods.getMultiplier;
  const transactionMethods = createTransactionMethods(mongoose, {
    getMultiplier: txMethods.getMultiplier,
    getCacheMultiplier: txMethods.getCacheMultiplier,
  });
  spendTokens = createSpendTokensMethods(mongoose, transactionMethods).spendTokens;
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

/** Cópia literal da regra de `checkBalanceRecord`. */
function podeEnviar(saldoCreditos: number, promptTokens: number): boolean {
  const tokenCost = promptTokens * getMultiplier({ model: MODELO, tokenType: 'prompt' });
  return saldoCreditos >= tokenCost;
}

async function saldo(user: mongoose.Types.ObjectId): Promise<number> {
  const doc = await Balance.findOne({ user }).lean<IBalance>();
  return doc?.tokenCredits ?? Number.NaN;
}

describe('US$ 0,10 de saldo, mensagem que custa mais que isso (Claude Opus 5)', () => {
  const balance = { enabled: true };

  it('premissa: o Opus 5 é cobrado pelo preço real (5 / 25 por 1M), não pelo genérico', () => {
    expect(getMultiplier({ model: MODELO, tokenType: 'prompt' })).toBe(5);
    expect(getMultiplier({ model: MODELO, tokenType: 'completion' })).toBe(25);
  });

  it('prompt pequeno PASSA o bloqueio, a resposta custa 5× o saldo, e o saldo vai a ZERO — não negativo', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 0.1 * USD });

    /* 10 mil tokens de entrada = US$ 0,05. Cabe nos US$ 0,10. */
    expect(podeEnviar(await saldo(user), 10_000)).toBe(true);

    /* A resposta sai: 20 mil tokens = US$ 0,50. Custo total da mensagem: US$ 0,55. */
    await spendTokens(
      { user: String(user), model: MODELO, context: 'message', conversationId: 'c1', balance },
      { promptTokens: 10_000, completionTokens: 20_000 },
    );

    /* O saldo NÃO fica em -US$ 0,45. Fica em zero. */
    expect(await saldo(user)).toBe(0);
  });

  it('a transação registra o custo INTEIRO — é por isso que Análises mostra mais que o teto', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 0.1 * USD });

    await spendTokens(
      { user: String(user), model: MODELO, context: 'message', conversationId: 'c1', balance },
      { promptTokens: 10_000, completionTokens: 20_000 },
    );

    const linhas = await mongoose.models.Transaction.find({ user }).lean<
      Array<{ tokenType: string; tokenValue: number; rate: number }>
    >();
    const custoRegistrado = linhas.reduce((soma, l) => soma + Math.abs(l.tokenValue), 0);

    /* US$ 0,55 registrados, contra US$ 0,10 que existiam no saldo. */
    expect(custoRegistrado).toBe(0.55 * USD);
    /* A diferença (US$ 0,45) é absorvida: some do saldo, fica na transação. */
    expect(custoRegistrado - 0.1 * USD).toBe(0.45 * USD);
  });

  it('a PRÓXIMA mensagem é bloqueada, qualquer que seja o tamanho', async () => {
    const user = new mongoose.Types.ObjectId();
    await Balance.create({ user, tokenCredits: 0.1 * USD });
    await spendTokens(
      { user: String(user), model: MODELO, context: 'message', conversationId: 'c1', balance },
      { promptTokens: 10_000, completionTokens: 20_000 },
    );

    expect(podeEnviar(await saldo(user), 1)).toBe(false);
  });

  it('prompt GRANDE demais é bloqueado ANTES de chamar o modelo — aí nada é gasto', () => {
    /* 30 mil tokens de entrada = US$ 0,15. Não cabe nos US$ 0,10. */
    expect(podeEnviar(0.1 * USD, 30_000)).toBe(false);
  });

  it('o limite do bloqueio é o PROMPT: 20 mil tokens cabem exatos, 20.001 não', () => {
    /* US$ 0,10 ÷ US$ 5 por 1M = exatamente 20 mil tokens de entrada. */
    expect(podeEnviar(0.1 * USD, 20_000)).toBe(true);
    expect(podeEnviar(0.1 * USD, 20_001)).toBe(false);
  });
});
