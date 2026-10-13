jest.mock('~/server/services/Config', () => ({
  loadDefaultModels: jest.fn(async () => ({})),
  loadConfigModels: jest.fn(async () => ({
    AcmeAI: ['tnb-claude-sonnet', 'tnb-sem-preco', 'tenantf-claude-haiku'],
  })),
}));

const mockFilter = jest.fn(async () => ({ AcmeAI: ['tnb-claude-sonnet', 'tnb-sem-preco'] }));
const mockFetchCatalog = jest.fn(async () => ({
  'tnb-claude-sonnet': { inputCostPer1MUsd: 3, outputCostPer1MUsd: 15 },
  'tenantf-claude-haiku': { inputCostPer1MUsd: 0.25 },
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createModelAccess: () => ({ filterModelsByAccess: mockFilter }),
  fetchModelCatalogInfo: (...args) => mockFetchCatalog(...args),
}));

const { modelPricingController } = require('../ModelController');

const makeRes = () => {
  const res = { statusCode: 200, body: undefined };
  res.status = jest.fn((code) => {
    res.statusCode = code;
    return res;
  });
  res.send = jest.fn((body) => {
    res.body = body;
    return res;
  });
  return res;
};

const req = () => ({
  user: { id: 'u1', role: 'user', tenantId: 't1' },
  config: { modelSpecs: null },
});

describe('modelPricingController', () => {
  beforeEach(() => {
    mockFilter.mockClear();
    mockFetchCatalog.mockClear();
  });

  it('responds only with pricing for models the access filter left visible', async () => {
    const res = makeRes();

    await modelPricingController(req(), res);

    expect(mockFilter).toHaveBeenCalled();
    expect(res.body).toEqual({
      AcmeAI: { 'tnb-claude-sonnet': { inputCostPer1MUsd: 3, outputCostPer1MUsd: 15 } },
    });
    /** Tem preço cadastrado, mas o filtro de acesso o removeu do catálogo. */
    expect(JSON.stringify(res.body)).not.toContain('tenantf');
  });

  it('responds {} when LiteLLM has no catalog data available', async () => {
    mockFetchCatalog.mockResolvedValueOnce(null);
    const res = makeRes();

    await modelPricingController(req(), res);

    expect(res.body).toEqual({});
    expect(res.status).not.toHaveBeenCalled();
  });

  it('responds {} without throwing when the catalog lookup fails', async () => {
    mockFetchCatalog.mockRejectedValueOnce(new Error('boom'));
    const res = makeRes();

    await expect(modelPricingController(req(), res)).resolves.toBeUndefined();

    expect(res.body).toEqual({});
  });

  it('responds {} without throwing when the access filter itself fails', async () => {
    mockFilter.mockRejectedValueOnce(new Error('acl down'));
    const res = makeRes();

    await expect(modelPricingController(req(), res)).resolves.toBeUndefined();

    expect(res.body).toEqual({});
  });
});
