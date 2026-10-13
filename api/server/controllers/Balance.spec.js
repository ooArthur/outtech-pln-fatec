jest.mock('~/models', () => ({
  findBalanceByUser: jest.fn(),
  upsertBalanceFields: jest.fn(),
  /* AI Hub: com o saldo ligado o controller sincroniza o orçamento antes de ler. */
  createSyncBudget: jest.fn(),
}));

const { findBalanceByUser, createSyncBudget } = require('~/models');
const balanceController = require('./Balance');

describe('balanceController', () => {
  const createResponse = () => ({
    locals: {},
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    sendStatus: jest.fn().mockReturnThis(),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    /* Padrão determinístico: sincronização sem política legível (não lança). */
    createSyncBudget.mockReturnValue(async () => null);
  });

  it('returns no content without reading balance when balance config is disabled', async () => {
    const req = {
      user: { id: 'user-1' },
    };
    const res = createResponse();
    res.locals.balanceConfigEnabled = false;

    await balanceController(req, res);

    expect(findBalanceByUser).not.toHaveBeenCalled();
    expect(res.sendStatus).toHaveBeenCalledWith(204);
    expect(res.status).not.toHaveBeenCalled();
  });

  /* AI Hub: o reuso dos locals vale quando o orçamento NÃO foi sincronizado (aqui, a
   * leitura da política falha). Com sincronização, o caso de baixo: relê. */
  it('uses balance data attached by middleware without a second read', async () => {
    createSyncBudget.mockReturnValue(async () => {
      throw new Error('política ilegível');
    });
    const req = {
      user: { id: 'user-1' },
    };
    const res = createResponse();
    res.locals.balanceConfigEnabled = true;
    res.locals.balanceData = {
      _id: 'balance-1',
      user: 'user-1',
      tokenCredits: 100,
      autoRefillEnabled: false,
    };

    await balanceController(req, res);

    expect(findBalanceByUser).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      user: 'user-1',
      tokenCredits: 100,
      autoRefillEnabled: false,
    });
  });

  it('returns not found when balance is enabled and no record exists', async () => {
    findBalanceByUser.mockResolvedValue(null);
    const req = {
      user: { id: 'user-1' },
    };
    const res = createResponse();
    res.locals.balanceConfigEnabled = true;

    await balanceController(req, res);

    expect(findBalanceByUser).toHaveBeenCalledWith('user-1');
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Balance not found' });
  });

  /* AI Hub: a sincronização reescreve `tokenCredits` depois do middleware; o
   * `balanceData` dos locals está velho e o gasto do período sairia errado. */
  it('re-reads the balance after a successful budget sync instead of reusing locals', async () => {
    createSyncBudget.mockReturnValue(async () => ({
      limitUsd: 10,
      warnThresholdPct: 80,
      timezone: 'America/Sao_Paulo',
      source: 'user',
    }));
    findBalanceByUser.mockResolvedValue({
      _id: 'balance-1',
      user: 'user-1',
      tokenCredits: 4_000_000,
      autoRefillEnabled: false,
    });
    const req = { user: { id: 'user-1' } };
    const res = createResponse();
    res.locals.balanceConfigEnabled = true;
    res.locals.balanceData = { _id: 'old', user: 'user-1', tokenCredits: 9_999_999 };

    await balanceController(req, res);

    expect(findBalanceByUser).toHaveBeenCalledWith('user-1');
    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.tokenCredits).toBe(4_000_000);
    expect(body.budget).toMatchObject({ budgetMode: true, limitUsd: 10, usedUsd: 6 });
  });
});
