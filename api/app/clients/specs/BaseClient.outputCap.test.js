jest.mock('~/db/connect');
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({
    paths: { uploads: '/tmp' },
    fileStrategy: 'local',
    memory: { disabled: false },
    balance: { enabled: true },
  }),
}));

jest.mock('~/models', () => ({
  User: jest.fn(),
  Key: jest.fn(),
  Session: jest.fn(),
  Balance: jest.fn(),
  Transaction: jest.fn(),
  getMessages: jest.fn().mockResolvedValue([]),
  saveMessage: jest.fn(),
  updateMessage: jest.fn(),
  deleteMessagesSince: jest.fn(),
  deleteMessages: jest.fn(),
  getConvoTitle: jest.fn(),
  getConvo: jest.fn(),
  saveConvo: jest.fn(),
  deleteConvos: jest.fn(),
  getPreset: jest.fn(),
  getPresets: jest.fn(),
  savePreset: jest.fn(),
  deletePresets: jest.fn(),
  findFileById: jest.fn(),
  createFile: jest.fn(),
  updateFile: jest.fn(),
  deleteFile: jest.fn(),
  deleteFiles: jest.fn(),
  getFiles: jest.fn(),
  updateFileUsage: jest.fn(),
  getMultiplier: jest.fn(() => 1),
  findBalanceByUser: jest.fn().mockResolvedValue({ tokenCredits: 1e6 }),
  upsertBalanceFields: jest.fn(),
  reserveBalance: jest.fn(),
  renewBalanceReservation: jest.fn(),
  releaseBalanceReservation: jest.fn(),
  createSyncBudget: jest.fn(() => jest.fn()),
}));

jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  return { ...actual, checkBalance: jest.fn() };
});

const { checkBalance } = require('@librechat/api');
const { initializeFakeClient } = require('./FakeClient');

/**
 * Fiação do D13 no chokepoint quente (`BaseClient.sendMessage`): a pré-checagem
 * recebe a resposta mínima a reservar, e o que ela libera vira o limite da
 * primeira chamada e a trava do agente. `checkBalance` é simulado: ele "libera"
 * chamando o `onAllowed` que o BaseClient montou, como em produção.
 */
describe('BaseClient — limite de resposta pelo saldo (D13)', () => {
  /* US$ 0,10 de saldo, prompt de US$ 0,02, Opus (25 créditos por token de saída). */
  const allowed = {
    balance: 100_000,
    tokenCost: 20_000,
    promptTokens: 4000,
    budget: undefined,
    unlimited: false,
    promptRate: 5,
    completionRate: 25,
  };
  const originalFlag = process.env.BUDGET_OUTPUT_CAP;

  const newClient = () => {
    const client = initializeFakeClient(
      'fake-api-key',
      {
        endpoint: 'openAI',
        modelOptions: { model: 'tnb-claude-opus-5', temperature: 0.8 },
        req: { user: { id: 'user-123' }, config: { balance: { enabled: true } } },
        res: {},
      },
      [],
    );
    /* O array compartilhado com o `ModelEndHandler` (no AgentClient, vem das opções). */
    client.collectedUsage = [];
    return client;
  };

  /* `checkBalance` libera chamando o `onAllowed` e devolve a reserva da admissão. */
  const allowWith = (over = {}) =>
    checkBalance.mockImplementation(async (_args, deps) => {
      deps.onAllowed({ ...allowed, ...over });
      return { release: jest.fn().mockResolvedValue(undefined) };
    });

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.BUDGET_OUTPUT_CAP;
  });

  afterAll(() => {
    if (originalFlag === undefined) {
      delete process.env.BUDGET_OUTPUT_CAP;
    } else {
      process.env.BUDGET_OUTPUT_CAP = originalFlag;
    }
  });

  test('reserva a resposta mínima e limita a primeira chamada ao que o saldo paga', async () => {
    allowWith();
    const client = newClient();

    await client.sendMessage('Olá', { user: 'user-123' });

    expect(checkBalance.mock.calls[0][0].txData.minOutputTokens).toBe(1000);
    /* (100k − 20k) ÷ 25 = 3.200 tokens de resposta, no máximo. */
    expect(client.budgetOutputCap).toBe(3200);
    expect(client.budgetOutputCapBound).toBe(true);
    expect(client.collectedUsage.budgetGuard).toMatchObject({
      startBalance: 100_000,
      promptCost: 20_000,
      promptRate: 5,
      completionRate: 25,
      minOutputTokens: 1000,
    });
  });

  test('informa o tamanho da mensagem sozinha, para o bloqueio saber se um chat novo resolve', async () => {
    allowWith();
    const client = newClient();
    const buildMessages = client.buildMessages;
    /* Qualquer id pedido ao mapa devolve 42: o id da mensagem nasce no envio. */
    client.buildMessages = jest.fn(async (...args) => ({
      ...(await buildMessages(...args)),
      tokenCountMap: new Proxy({}, { get: () => 42 }),
      promptTokens: 4000,
    }));

    await client.sendMessage('Olá', { user: 'user-123' });

    expect(checkBalance.mock.calls[0][0].txData).toMatchObject({
      amount: 4000,
      newChatPromptTokens: 42,
    });
  });

  test('sem o máximo no catálogo, usa o da tabela do código', async () => {
    /* Haiku 4.5 escreve até 64k: com US$ 1, o saldo pagaria 196k tokens — sem
     * limite nenhum a mandar. Sem conhecer o máximo, iria o limite seguro. */
    allowWith({ balance: 1_000_000, tokenCost: 20_000, completionRate: 5 });
    const client = newClient();
    client.modelOptions.model = 'tnb-claude-haiku-4-5';

    await client.sendMessage('Olá', { user: 'user-123' });

    expect(client.budgetOutputCap).toBeUndefined();
    expect(client.collectedUsage.budgetGuard.modelMaxOutput).toBe(64_000);
  });

  test('sem máximo conhecido, o limite seguro vale mas não conta como corte pelo saldo', async () => {
    /* Opus 5 não está na tabela: com US$ 1, o saldo pagaria 39.200 tokens. */
    allowWith({ balance: 1_000_000 });
    const client = newClient();

    await client.sendMessage('Olá', { user: 'user-123' });

    expect(client.budgetOutputCap).toBe(16_384);
    expect(client.budgetOutputCapBound).toBe(false);
  });

  test('usuário ilimitado: sem limite e sem trava', async () => {
    allowWith({ unlimited: true });
    const client = newClient();

    await client.sendMessage('Olá', { user: 'user-123' });

    expect(client.budgetOutputCap).toBeUndefined();
    expect(client.collectedUsage.budgetGuard).toBeNull();
  });

  test('BUDGET_OUTPUT_CAP=off: sem reserva, sem limite; a trava D7 continua', async () => {
    process.env.BUDGET_OUTPUT_CAP = 'off';
    allowWith();
    const client = newClient();

    await client.sendMessage('Olá', { user: 'user-123' });

    expect(checkBalance.mock.calls[0][0].txData.minOutputTokens).toBeUndefined();
    expect(client.budgetOutputCap).toBeUndefined();
    expect(client.collectedUsage.budgetGuard).toMatchObject({ startBalance: 100_000 });
    expect(client.collectedUsage.budgetGuard.minOutputTokens).toBeUndefined();
  });
});
