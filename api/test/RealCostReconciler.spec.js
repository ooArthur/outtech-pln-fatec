const mockReconcile = jest.fn();
const mockEnsure = jest.fn();
const mockMode = { trueUp: 'shadow', priceSource: 'table-first' };

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  runAsSystem: (fn) => fn(),
}));
jest.mock('@librechat/api', () => ({
  isLeader: jest.fn(),
  getTrueUpMode: () => mockMode.trueUp,
  getBillingPriceSource: () => mockMode.priceSource,
  getBillingSnapshot: () => ({ origin: 'live', rates: {} }),
  ensureBillingRates: (...args) => mockEnsure(...args),
  resolveBillingRate: jest.fn(),
  createRealCostStore: () => ({}),
  fetchSpendLogByRequestId: jest.fn(),
  reconcileRecentTransactions: (...args) => mockReconcile(...args),
}));
jest.mock('~/server/services/PricingReview', () => ({ recordPricingFinding: jest.fn() }));

const {
  createReconcilerCycle,
  buildReconcilerDeps,
  effectiveTrueUpMode,
} = require('~/server/services/RealCostReconciler');

const RESULT = { scanned: 1, reconciled: 1, deferred: 0, trueUps: 0, shadowTrueUps: 1 };

beforeEach(() => {
  mockReconcile.mockReset().mockResolvedValue(RESULT);
  mockEnsure.mockReset().mockResolvedValue(undefined);
});

describe('RealCostReconciler — ciclo', () => {
  it('só o líder reconcilia', async () => {
    const runOnce = createReconcilerCycle({ deps: {}, leader: async () => false });

    await expect(runOnce()).resolves.toBeNull();
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it('o líder carrega o preço e reconcilia no modo configurado', async () => {
    const runOnce = createReconcilerCycle({
      deps: { marker: true },
      leader: async () => true,
      mode: () => 'apply',
    });

    await expect(runOnce()).resolves.toEqual(RESULT);
    expect(mockEnsure).toHaveBeenCalled();
    expect(mockReconcile).toHaveBeenCalledWith({ marker: true }, { trueUpMode: 'apply' });
  });

  it('um ciclo lento não se sobrepõe ao próximo', async () => {
    let release;
    mockReconcile.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const runOnce = createReconcilerCycle({ deps: {}, leader: async () => true });

    const first = runOnce();
    await new Promise((resolve) => setImmediate(resolve));
    await expect(runOnce()).resolves.toBeNull();
    release(RESULT);
    await expect(first).resolves.toEqual(RESULT);
    expect(mockReconcile).toHaveBeenCalledTimes(1);
  });

  it('erro no ciclo não derruba o processo e libera o próximo', async () => {
    mockReconcile.mockRejectedValueOnce(new Error('mongo fora'));
    const runOnce = createReconcilerCycle({ deps: {}, leader: async () => true });

    await expect(runOnce()).resolves.toBeNull();
    await expect(runOnce()).resolves.toEqual(RESULT);
  });

  it('o preço de cobrança só conta como pronto quando carregado', () => {
    const deps = buildReconcilerDeps({ Transaction: {}, Balance: {} });

    expect(deps.isRateSourceReady()).toBe(true);
    expect(typeof deps.onPricingFinding).toBe('function');
  });
});

/**
 * Em `table-first` o débito sai do preço conferido na fatura; acertar pelo custo
 * da LiteLLM cobraria a diferença de tarifa que o `table-first` evita.
 */
describe('RealCostReconciler — modo efetivo do acerto', () => {
  afterEach(() => {
    mockMode.trueUp = 'shadow';
    mockMode.priceSource = 'table-first';
  });

  it('apply com a tabela primeiro vira sombra', () => {
    mockMode.trueUp = 'apply';
    mockMode.priceSource = 'table-first';

    expect(effectiveTrueUpMode()).toBe('shadow');
  });

  it('apply com o preço da LiteLLM vale', () => {
    mockMode.trueUp = 'apply';
    mockMode.priceSource = 'litellm';

    expect(effectiveTrueUpMode()).toBe('apply');
  });

  it('off e sombra passam como estão', () => {
    mockMode.trueUp = 'off';
    expect(effectiveTrueUpMode()).toBe('off');
    mockMode.trueUp = 'shadow';
    expect(effectiveTrueUpMode()).toBe('shadow');
  });
});
