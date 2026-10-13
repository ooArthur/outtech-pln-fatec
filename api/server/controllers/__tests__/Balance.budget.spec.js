/**
 * `GET /api/balance` é o caminho de dados da faixa de aviso e da aba Crédito.
 * O que ele devolve decide o que 3.653 pessoas leem sobre o próprio dinheiro.
 */

const mockSyncBudget = jest.fn();
const mockFindBalanceByUser = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
  getTenantId: () => 'acme',
}));

jest.mock('~/models', () => ({
  findBalanceByUser: (...args) => mockFindBalanceByUser(...args),
  upsertBalanceFields: jest.fn(),
  createSyncBudget: () => mockSyncBudget,
}));

/** `enabled` é o interruptor de orçamento do produto — o mesmo consultado
 * pelos chokepoints de gasto (`BaseClient`, `chatV1`/`chatV2`) e pelo
 * `syncBudgetConfig` de `auth.js`/`oauth.js`. */
let mockBalanceEnabled = true;
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(async () => ({ balance: { enabled: mockBalanceEnabled } })),
}));

const balanceController = require('../Balance');

const runController = async () => {
  const req = { user: { id: 'user-1' } };
  const json = jest.fn();
  const res = { status: jest.fn(() => ({ json })), json };
  await balanceController(req, res);
  return json.mock.calls[0][0];
};

describe('GET /api/balance — bloco de orçamento', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBalanceEnabled = true;
  });

  it('converte teto e gasto para USD a partir dos tokenCredits', async () => {
    mockSyncBudget.mockResolvedValue({
      limitUsd: 25,
      warnThresholdPct: 80,
      timezone: 'America/Sao_Paulo',
      source: 'tenant',
    });
    /** 25.000.000 de teto, 4.500.000 restantes ⇒ US$ 20,50 gastos. */
    mockFindBalanceByUser.mockResolvedValue({
      _id: 'x',
      tokenCredits: 4_500_000,
      autoRefillEnabled: false,
    });

    const body = await runController();
    expect(body.budget).toMatchObject({
      budgetMode: true,
      limitUsd: 25,
      usedUsd: 20.5,
      warnThresholdPct: 80,
      timezone: 'America/Sao_Paulo',
      source: 'tenant',
    });
    expect(body.budget.renewsAt).toEqual(expect.any(String));
  });

  /**
   * Fail-CLOSED (invertido): sem política em nenhum nível o teto efetivo é 0 e
   * o usuário está bloqueado — budgetMode true, limitUsd 0. Antes isto era
   * "ilimitado" (null); agora o único caminho para budgetMode false é a
   * liberação explícita (unlimited).
   */
  it('sem política em nenhum nível: budgetMode true e teto 0 (bloqueado, fail-closed)', async () => {
    mockSyncBudget.mockResolvedValue({
      limitUsd: 0,
      unlimited: false,
      warnThresholdPct: 80,
      timezone: 'America/Sao_Paulo',
      source: 'none',
    });
    mockFindBalanceByUser.mockResolvedValue({
      _id: 'x',
      tokenCredits: 0,
      autoRefillEnabled: false,
    });

    const body = await runController();
    expect(body.budget.budgetMode).toBe(true);
    expect(body.budget.limitUsd).toBe(0);
    expect(body.tokenCredits).toBe(0);
  });

  /**
   * Liberação explícita (unlimited): budgetMode false e teto null. É o ÚNICO
   * caminho para o modo nativo agora. A aba Crédito não deve mostrar restrição.
   */
  it('usuário unlimited: budgetMode false e teto null (liberado)', async () => {
    mockSyncBudget.mockResolvedValue({
      limitUsd: null,
      unlimited: true,
      warnThresholdPct: 80,
      timezone: 'America/Sao_Paulo',
      source: 'user',
    });
    mockFindBalanceByUser.mockResolvedValue({
      _id: 'x',
      tokenCredits: 1_000,
      autoRefillEnabled: false,
    });

    const body = await runController();
    expect(body.budget.budgetMode).toBe(false);
    expect(body.budget.limitUsd).toBeNull();
    expect(body.budget.renewsAt).toBeNull();
    expect(body.tokenCredits).toBe(1_000);
  });

  /** Teto zero é teto: modo orçamento ligado, 0 de 0 usado. */
  it('teto zero: budgetMode true, limitUsd 0 e usedUsd 0', async () => {
    mockSyncBudget.mockResolvedValue({
      limitUsd: 0,
      warnThresholdPct: 80,
      timezone: 'America/Sao_Paulo',
      source: 'tenant',
    });
    mockFindBalanceByUser.mockResolvedValue({
      _id: 'x',
      tokenCredits: 0,
      autoRefillEnabled: false,
    });

    const body = await runController();
    expect(body.budget.budgetMode).toBe(true);
    expect(body.budget.limitUsd).toBe(0);
    expect(body.budget.usedUsd).toBe(0);
  });

  /** Saldo maior que o teto (Balance legado) não pode virar gasto negativo. */
  it('nunca reporta gasto negativo', async () => {
    mockSyncBudget.mockResolvedValue({
      limitUsd: 10,
      warnThresholdPct: 80,
      timezone: 'America/Sao_Paulo',
      source: 'global',
    });
    mockFindBalanceByUser.mockResolvedValue({
      _id: 'x',
      tokenCredits: 30_000_000,
      autoRefillEnabled: false,
    });

    const body = await runController();
    expect(body.budget.usedUsd).toBe(0);
  });

  /** Falha ao ler política não pode inventar teto: devolve só o saldo. */
  it('degrada para o saldo puro quando a política não pode ser lida', async () => {
    mockSyncBudget.mockRejectedValue(new Error('mongo indisponível'));
    mockFindBalanceByUser.mockResolvedValue({
      _id: 'x',
      tokenCredits: 1_234,
      autoRefillEnabled: false,
    });

    const body = await runController();
    expect(body.budget).toBeUndefined();
    expect(body.tokenCredits).toBe(1_234);
  });

  /**
   * Orçamento DESLIGADO (`balance.enabled: false`).
   *
   * `resolveBudgetBlock` não é uma leitura pura: ela chama `createSyncBudget`,
   * que MATERIALIZA o teto com `$set` absoluto sobre `Balance.tokenCredits`.
   * Um simples `GET /api/balance` — que a aba Crédito dispara sozinha — zerava
   * assim o saldo real de quem não tem política, mesmo com o orçamento
   * desligado.
   *
   * Gatear também a LEITURA (não só a escrita) é o comportamento coerente:
   * desligado, o chokepoint real de gasto não considera orçamento nenhum, então
   * exibir na aba Crédito um teto "ativo" que não bloqueia ninguém seria mentir
   * para o usuário sobre o próprio dinheiro.
   */
  describe('com o orçamento desligado (balance.enabled: false)', () => {
    beforeEach(() => {
      mockBalanceEnabled = false;
    });

    it('não sincroniza nada (não pode escrever no Balance numa rota de leitura)', async () => {
      mockFindBalanceByUser.mockResolvedValue({
        _id: 'x',
        tokenCredits: 7_500_000,
        autoRefillEnabled: false,
      });

      const body = await runController();

      expect(mockSyncBudget).not.toHaveBeenCalled();
      expect(body.tokenCredits).toBe(7_500_000);
    });

    it('devolve o bloco "sem orçamento" em vez de um teto que não bloqueia ninguém', async () => {
      mockFindBalanceByUser.mockResolvedValue({
        _id: 'x',
        tokenCredits: 7_500_000,
        autoRefillEnabled: false,
      });

      const body = await runController();

      expect(body.budget).toEqual({
        budgetMode: false,
        limitUsd: null,
        usedUsd: null,
        warnThresholdPct: null,
        renewsAt: null,
        timezone: null,
        source: 'none',
      });
    });
  });
});
