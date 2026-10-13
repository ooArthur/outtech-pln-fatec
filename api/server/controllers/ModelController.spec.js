const mockLoadDefaultModels = jest.fn();
const mockLoadConfigModels = jest.fn();
const mockFilterModelsByAccess = jest.fn(async (models) => models);

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    error: jest.fn(),
  },
}));

jest.mock('~/server/services/Config', () => ({
  loadDefaultModels: (...args) => mockLoadDefaultModels(...args),
  loadConfigModels: (...args) => mockLoadConfigModels(...args),
}));

/**
 * AI Hub: o `loadModels` recorta pelas modelSpecs e pelo ACL de modelos depois de juntar
 * os catálogos (ver `__tests__/ModelController.access.test.js`). Aqui os dois recortes são
 * neutros: este teste só cobre a carga em paralelo e a precedência do catálogo do YAML.
 */
jest.mock('@librechat/api', () => ({
  createModelAccess: () => ({
    filterModelsByAccess: (...args) => mockFilterModelsByAccess(...args),
  }),
  restrictModelsToSpecs: (models) => models,
  fetchModelCatalogInfo: jest.fn(),
  buildModelPricingResponse: jest.fn(),
}));

jest.mock('~/models', () => ({}));

const { loadModels } = require('./ModelController');

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('loadModels', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('loads default and configured models concurrently while preserving custom precedence', async () => {
    const defaultModels = deferred();
    const configuredModels = deferred();
    const req = { user: { id: 'user-1' } };
    mockLoadDefaultModels.mockReturnValue(defaultModels.promise);
    mockLoadConfigModels.mockReturnValue(configuredModels.promise);

    const resultPromise = loadModels(req);

    expect(mockLoadDefaultModels).toHaveBeenCalledWith(req);
    expect(mockLoadConfigModels).toHaveBeenCalledWith(req);

    configuredModels.resolve({
      openAI: ['configured-model'],
      custom: ['custom-model'],
    });
    defaultModels.resolve({
      openAI: ['default-model'],
      anthropic: ['default-anthropic'],
    });

    await expect(resultPromise).resolves.toEqual({
      openAI: ['configured-model'],
      anthropic: ['default-anthropic'],
      custom: ['custom-model'],
    });
    expect(mockFilterModelsByAccess).toHaveBeenCalledWith(
      {
        openAI: ['configured-model'],
        anthropic: ['default-anthropic'],
        custom: ['custom-model'],
      },
      { id: 'user-1', role: undefined, tenantId: undefined },
    );
  });
});
