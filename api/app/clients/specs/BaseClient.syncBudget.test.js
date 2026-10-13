jest.mock('~/db/connect');
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({
    paths: { uploads: '/tmp' },
    fileStrategy: 'local',
    memory: { disabled: false },
    balance: { enabled: true },
  }),
}));

/* As factories de `jest.mock` são içadas acima de todo `require` do arquivo —
 * inclusive o do `FakeClient`, que puxa o `BaseClient` e, com ele, `~/models`.
 * Por isso os mocks são criados DENTRO da factory e recuperados depois, em vez
 * de virem de consts do escopo externo (que ainda estariam na TDZ). */
jest.mock('~/models', () => {
  const syncBudgetMarker = jest.fn().mockResolvedValue(undefined);
  return {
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
    getPriceSource: jest.fn(() => 'billing'),
    createSyncBudget: jest.fn(() => syncBudgetMarker),
    /** Só para o teste: o `syncBudget` que a factory devolve. */
    __syncBudgetMarker: syncBudgetMarker,
  };
});

jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  /* A admissão devolve a reserva que o `BaseClient` solta no fim do turno. */
  return {
    ...actual,
    checkBalance: jest.fn().mockResolvedValue({ release: jest.fn().mockResolvedValue(undefined) }),
  };
});

jest.mock('@librechat/data-schemas', () => {
  const actual = jest.requireActual('@librechat/data-schemas');
  return { ...actual, getTenantId: jest.fn(() => 'tenant-acme') };
});

const { checkBalance } = require('@librechat/api');
const { getTenantId } = require('@librechat/data-schemas');
const { initializeFakeClient } = require('./FakeClient');
const db = require('~/models');

/**
 * Cobertura de fiação (wiring) do chokepoint quente: `BaseClient.sendMessage`.
 *
 * O bug original sobreviveu a um review inteiro porque os testes unitários de
 * `checkBalance` injetam deps falsas — eles provam que `syncBudget` FUNCIONA
 * quando existe, nunca que produção o CONSTRÓI. Este teste roda o `BaseClient`
 * de verdade e inspeciona o objeto de deps que ele monta.
 */
describe('BaseClient — fiação do syncBudget em checkBalance', () => {
  let TestClient;

  beforeEach(() => {
    jest.clearAllMocks();
    TestClient = initializeFakeClient(
      'fake-api-key',
      {
        endpoint: 'openAI',
        modelOptions: { model: 'gpt-3.5-turbo', temperature: 0.8 },
        /* `BaseClient` lê o appConfig de `req.config`, não de `getAppConfig`. */
        req: { user: { id: 'user-123' }, config: { balance: { enabled: true } } },
        res: {},
      },
      [],
    );
  });

  test('passa um syncBudget construído a partir de ~/models para checkBalance', async () => {
    await TestClient.sendMessage('Olá', { user: 'user-123' });

    expect(checkBalance).toHaveBeenCalledTimes(1);
    const deps = checkBalance.mock.calls[0][1];
    expect(typeof deps.syncBudget).toBe('function');
    expect(deps.syncBudget).toBe(db.__syncBudgetMarker);

    expect(db.createSyncBudget).toHaveBeenCalledTimes(1);
    expect(db.createSyncBudget).toHaveBeenCalledWith({
      userId: 'user-123',
      tenantId: 'tenant-acme',
      findBalance: db.findBalanceByUser,
      upsertBalance: db.upsertBalanceFields,
    });
  });

  test('admite pela reserva de saldo do store e a solta quando o turno termina', async () => {
    await TestClient.sendMessage('Olá', { user: 'user-123' });

    const deps = checkBalance.mock.calls[0][1];
    expect(deps).toMatchObject({
      reserveBalance: db.reserveBalance,
      renewBalanceReservation: db.renewBalanceReservation,
      releaseBalanceReservation: db.releaseBalanceReservation,
    });
    const reservation = await checkBalance.mock.results[0].value;
    expect(reservation.release).toHaveBeenCalled();
  });

  test('lê o tenant do request, não o sentinela de sistema', async () => {
    await TestClient.sendMessage('Olá', { user: 'user-123' });

    /* `getTenantId()` precisa ser chamado FORA do `runAsSystem` que envolve a
     * leitura de políticas — por isso ele é resolvido aqui, no call site, e
     * passado como valor para `createSyncBudget`. */
    expect(getTenantId).toHaveBeenCalled();
    expect(db.createSyncBudget.mock.calls[0][0].tenantId).toBe('tenant-acme');
  });
});
