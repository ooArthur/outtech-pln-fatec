const OpenAI = require('openai');
const createOpenAIImageTools = require('~/app/clients/tools/structured/OpenAIImageTools');

const mockCheckBalance = jest.fn();
/** Admissão do saldo como o `checkBalance` devolve: uma reserva a devolver. */
const mockAdmission = () => ({ release: jest.fn().mockResolvedValue(undefined) });
const mockRecordImageCost = jest.fn();
const mockResolveImagePrice = jest.fn();
const mockRecordPricingFinding = jest.fn();

jest.mock('openai');
jest.mock('@librechat/data-schemas', () => ({
  logger: {
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
  },
  getTenantId: jest.fn(() => 'tnb'),
}));

jest.mock('@librechat/api', () => ({
  logAxiosError: jest.fn(),
  oaiToolkit: {
    image_gen_oai: {
      name: 'image_gen_oai',
      description: 'Generate an image',
      schema: {},
    },
    image_edit_oai: {
      name: 'image_edit_oai',
      description: 'Edit an image',
      schema: {},
    },
  },
  extractBaseURL: jest.fn((url) => url),
  checkBalance: (...args) => mockCheckBalance(...args),
  getBalanceConfig: (config) => config?.balance ?? null,
  getTransactionsConfig: () => null,
  ensureBillingRates: jest.fn().mockResolvedValue(undefined),
  resolveImagePrice: (...args) => mockResolveImagePrice(...args),
  recordImageCost: (...args) => mockRecordImageCost(...args),
  isImageChargeEnabled: () => true,
  FALLBACK_IMAGE_PRICE_USD: 0.25,
  readLiteLLMResponseCost: (headers) => {
    const raw = headers?.get?.('x-litellm-response-cost');
    return raw != null ? Number(raw) : undefined;
  },
  getProxyDispatcher: jest.fn(() => undefined),
  applyAxiosProxyConfig: jest.fn(),
}));

jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(),
}));

jest.mock('~/server/services/PricingReview', () => ({
  recordPricingFinding: (...args) => mockRecordPricingFinding(...args),
}));

jest.mock('~/models', () => ({
  getFiles: jest.fn().mockResolvedValue([]),
  findBalanceByUser: jest.fn(),
  reserveBalance: jest.fn(),
  renewBalanceReservation: jest.fn(),
  releaseBalanceReservation: jest.fn(),
  upsertBalanceFields: jest.fn(),
  createSyncBudget: jest.fn(() => jest.fn()),
  bulkInsertTransactions: jest.fn(),
  updateBalance: jest.fn(),
}));

describe('OpenAIImageTools - IMAGE_GEN_OAI_MODEL environment variable', () => {
  let originalEnv;

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };

    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';

    OpenAI.mockImplementation(() => ({
      images: {
        generate: jest.fn().mockResolvedValue({
          data: [
            {
              b64_json: 'base64-encoded-image-data',
            },
          ],
        }),
      },
    }));
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should use default model "gpt-image-1" when IMAGE_GEN_OAI_MODEL is not set', async () => {
    delete process.env.IMAGE_GEN_OAI_MODEL;

    const [imageGenTool] = createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' } },
    });

    const mockGenerate = jest.fn().mockResolvedValue({
      data: [
        {
          b64_json: 'base64-encoded-image-data',
        },
      ],
    });

    OpenAI.mockImplementation(() => ({
      images: {
        generate: mockGenerate,
      },
    }));

    await imageGenTool.func({ prompt: 'test prompt' });

    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-image-1',
      }),
      expect.any(Object),
    );
  });

  it('should use "gpt-image-1.5" when IMAGE_GEN_OAI_MODEL is set to "gpt-image-1.5"', async () => {
    process.env.IMAGE_GEN_OAI_MODEL = 'gpt-image-1.5';

    const mockGenerate = jest.fn().mockResolvedValue({
      data: [
        {
          b64_json: 'base64-encoded-image-data',
        },
      ],
    });

    OpenAI.mockImplementation(() => ({
      images: {
        generate: mockGenerate,
      },
    }));

    const [imageGenTool] = createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' } },
    });

    await imageGenTool.func({ prompt: 'test prompt' });

    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-image-1.5',
      }),
      expect.any(Object),
    );
  });

  it('should use custom model name from IMAGE_GEN_OAI_MODEL environment variable', async () => {
    process.env.IMAGE_GEN_OAI_MODEL = 'custom-image-model';

    const mockGenerate = jest.fn().mockResolvedValue({
      data: [
        {
          b64_json: 'base64-encoded-image-data',
        },
      ],
    });

    OpenAI.mockImplementation(() => ({
      images: {
        generate: mockGenerate,
      },
    }));

    const [imageGenTool] = createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' } },
    });

    await imageGenTool.func({ prompt: 'test prompt' });

    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'custom-image-model',
      }),
      expect.any(Object),
    );
  });
});

describe('OpenAIImageTools - modelo por tool_options do agente', () => {
  let originalEnv;

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };
    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  const comGenerate = () => {
    const mockGenerate = jest.fn().mockResolvedValue({
      data: [{ b64_json: 'base64-encoded-image-data' }],
    });
    OpenAI.mockImplementation(() => ({ images: { generate: mockGenerate } }));
    return mockGenerate;
  };

  /**
   * O modelo vinha SÓ de env global, sem override por agente. Num deploy
   * multi-empresa isso significa que toda imagem, de qualquer empresa, é cobrada
   * de quem estiver apontado na env — e criar um agente por empresa daria
   * aparência de segmentação sem segmentar nada.
   */
  it('usa o modelo do tool_options quando presente', async () => {
    process.env.IMAGE_GEN_OAI_MODEL = 'holding-nano-banana-flash';
    const mockGenerate = comGenerate();

    const [imageGenTool] = createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' } },
      toolOptions: { image_gen_oai: { model: 'tnb-nano-banana-flash' } },
    });

    await imageGenTool.func({ prompt: 'test prompt' });

    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'tnb-nano-banana-flash' }),
      expect.any(Object),
    );
  });

  it('cai na env quando o tool_options não define modelo', async () => {
    process.env.IMAGE_GEN_OAI_MODEL = 'holding-nano-banana-flash';
    const mockGenerate = comGenerate();

    const [imageGenTool] = createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' } },
      toolOptions: { image_gen_oai: {} },
    });

    await imageGenTool.func({ prompt: 'test prompt' });

    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'holding-nano-banana-flash' }),
      expect.any(Object),
    );
  });
});

/**
 * D8. A geração de imagem saía de graça para o saldo: nenhuma referência a uso,
 * transação ou saldo nesta ferramenta.
 */
describe('OpenAIImageTools — cobrança pelo orçamento (D8)', () => {
  let originalEnv;
  const budgetReq = {
    user: { id: 'user-1' },
    config: { balance: { enabled: true } },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };
    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';
    process.env.IMAGE_GEN_OAI_MODEL = 'tnb-gpt-image-1';
    mockCheckBalance.mockReset().mockResolvedValue(mockAdmission());
    mockRecordImageCost.mockReset().mockResolvedValue({ source: 'litellm', costUsd: 0.04 });
    mockResolveImagePrice.mockReset().mockReturnValue(0.04);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  /** `images.generate` do SDK: promessa com `withResponse` que expõe os headers. */
  const withHeaders = (cost) => {
    const body = { data: [{ b64_json: 'base64-encoded-image-data' }] };
    const headers = new Map(cost != null ? [['x-litellm-response-cost', String(cost)]] : []);
    const generate = jest.fn(() => {
      const pending = Promise.resolve(body);
      pending.withResponse = async () => ({ data: body, response: { headers } });
      return pending;
    });
    OpenAI.mockImplementation(() => ({ images: { generate } }));
    return generate;
  };

  it('debita pelo custo que a LiteLLM devolve no header', async () => {
    withHeaders(0.0421);
    const [imageGenTool] = createOpenAIImageTools({ isAgent: true, req: budgetReq });

    await imageGenTool.func({ prompt: 'um gato' }, undefined, {
      configurable: { thread_id: 'conv-1' },
    });

    expect(mockRecordImageCost).toHaveBeenCalledTimes(1);
    expect(mockRecordImageCost.mock.calls[0][0]).toMatchObject({
      user: 'user-1',
      model: 'tnb-gpt-image-1',
      conversationId: 'conv-1',
      images: 1,
      headerCostUsd: 0.0421,
      perImageUsd: undefined,
      balance: { enabled: true },
    });
  });

  it('sem o header, debita pelo preço por imagem do catálogo', async () => {
    withHeaders(null);
    const [imageGenTool] = createOpenAIImageTools({ isAgent: true, req: budgetReq });

    await imageGenTool.func({ prompt: 'um gato' });

    expect(mockRecordImageCost.mock.calls[0][0]).toMatchObject({
      headerCostUsd: undefined,
      perImageUsd: 0.04,
    });
  });

  it('sem saldo, não gera — e não chama o provedor', async () => {
    const generate = withHeaders(0.04);
    mockCheckBalance.mockRejectedValue(new Error('{"type":"token_balance"}'));
    const [imageGenTool] = createOpenAIImageTools({ isAgent: true, req: budgetReq });

    const [message] = await imageGenTool.func({ prompt: 'um gato', n: 2 });

    expect(message).toContain('saldo do orçamento');
    expect(generate).not.toHaveBeenCalled();
    expect(mockRecordImageCost).not.toHaveBeenCalled();
    /* O custo da pré-checagem é o preço de catálogo × imagens pedidas. */
    const [{ txData }, deps] = mockCheckBalance.mock.calls[0];
    expect(txData).toMatchObject({ user: 'user-1', amount: 2 });
    expect(deps.getMultiplier()).toBe(40_000);
  });

  it('sem orçamento ligado, não consulta saldo', async () => {
    withHeaders(0.04);
    const [imageGenTool] = createOpenAIImageTools({
      isAgent: true,
      req: { user: { id: 'user-1' } },
    });

    await imageGenTool.func({ prompt: 'um gato' });

    expect(mockCheckBalance).not.toHaveBeenCalled();
  });

  it('imagem sem preço nenhum: cobrada pelo preço de segurança e vira recomendação ao suporte', async () => {
    withHeaders(null);
    mockResolveImagePrice.mockReturnValue(undefined);
    mockRecordImageCost.mockResolvedValue({ source: 'fallback', costUsd: 0.25 });
    mockRecordPricingFinding.mockReset();
    const [imageGenTool] = createOpenAIImageTools({ isAgent: true, req: budgetReq });

    await imageGenTool.func({ prompt: 'um gato' });

    expect(mockRecordPricingFinding).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'no_litellm_price',
        model: 'tnb-gpt-image-1',
        detail: expect.stringContaining('preço de segurança'),
      }),
    );
  });

  it('imagem com preço (header ou catálogo) não gera recomendação', async () => {
    withHeaders(0.04);
    mockRecordPricingFinding.mockReset();
    const [imageGenTool] = createOpenAIImageTools({ isAgent: true, req: budgetReq });

    await imageGenTool.func({ prompt: 'um gato' });

    expect(mockRecordPricingFinding).not.toHaveBeenCalled();
  });

  it('sem preço de catálogo, a pré-checagem exige o preço de segurança, não 1 crédito', async () => {
    withHeaders(null);
    mockResolveImagePrice.mockReturnValue(undefined);
    const [imageGenTool] = createOpenAIImageTools({ isAgent: true, req: budgetReq });

    await imageGenTool.func({ prompt: 'um gato' });

    const [, deps] = mockCheckBalance.mock.calls[0];
    expect(deps.getMultiplier()).toBe(250_000);
  });

  /** Resposta do provedor com o corpo dado (ex.: sem imagem). */
  const withBody = (body, cost) => {
    const headers = new Map(cost != null ? [['x-litellm-response-cost', String(cost)]] : []);
    const generate = jest.fn(() => {
      const pending = Promise.resolve(body);
      pending.withResponse = async () => ({ data: body, response: { headers } });
      return pending;
    });
    OpenAI.mockImplementation(() => ({ images: { generate } }));
  };

  it('resposta sem imagem e sem custo informado: nada é debitado, nem pelo preço de segurança', async () => {
    withBody({ data: [{ revised_prompt: 'um gato' }] }, null);
    mockResolveImagePrice.mockReturnValue(undefined);
    mockRecordPricingFinding.mockReset();
    const [imageGenTool] = createOpenAIImageTools({ isAgent: true, req: budgetReq });

    await imageGenTool.func({ prompt: 'um gato' });

    expect(mockRecordImageCost).not.toHaveBeenCalled();
    expect(mockRecordPricingFinding).not.toHaveBeenCalled();
  });

  it('resposta sem imagem, mas com custo no header: debita o que a LiteLLM cobrou', async () => {
    withBody({ data: [] }, 0.02);
    const [imageGenTool] = createOpenAIImageTools({ isAgent: true, req: budgetReq });

    await imageGenTool.func({ prompt: 'um gato' }).catch(() => undefined);

    expect(mockRecordImageCost).toHaveBeenCalledTimes(1);
    expect(mockRecordImageCost.mock.calls[0][0]).toMatchObject({ images: 0, headerCostUsd: 0.02 });
  });

  it('conta só as imagens que vieram na resposta', async () => {
    withBody({ data: [{ b64_json: 'a' }, { revised_prompt: 'x' }, { b64_json: 'b' }] }, null);
    const [imageGenTool] = createOpenAIImageTools({ isAgent: true, req: budgetReq });

    await imageGenTool.func({ prompt: 'um gato', n: 3 });

    expect(mockRecordImageCost.mock.calls[0][0]).toMatchObject({ images: 2, perImageUsd: 0.04 });
  });

  it('falha ao registrar o custo não derruba a imagem já gerada', async () => {
    withHeaders(0.04);
    mockRecordImageCost.mockRejectedValue(new Error('mongo fora'));
    const [imageGenTool] = createOpenAIImageTools({ isAgent: true, req: budgetReq });

    const [, artifact] = await imageGenTool.func({ prompt: 'um gato' });

    expect(artifact.content[0].image_url.url).toContain('base64-encoded-image-data');
  });
});

/**
 * A pré-checagem é comum às ferramentas de imagem, mas o preço de segurança é do
 * DÉBITO do `image_gen_oai`. A rota Pro (Gemini) debita por tokens: exigir dela
 * US$ 0,25 barraria quem tem saldo para o custo real da imagem.
 */
describe('precheckImageBudget — preço de segurança só de quem debita por ele', () => {
  const { precheckImageBudget } = require('~/app/clients/tools/structured/imageBudget');
  const budgetReq = { user: { id: 'user-1' }, config: { balance: { enabled: true } } };

  beforeEach(() => {
    mockCheckBalance.mockReset().mockResolvedValue(mockAdmission());
    mockResolveImagePrice.mockReset().mockReturnValue(undefined);
  });

  it('a pré-checagem só admite: devolve a reserva logo em seguida', async () => {
    /* O custo da imagem é debitado assim que ela é gerada; presa, a reserva
     * seguraria o crédito enquanto o processo vivesse. */
    const admission = mockAdmission();
    mockCheckBalance.mockResolvedValue(admission);

    await expect(
      precheckImageBudget({ req: budgetReq, model: 'tnb-gpt-image-1', images: 1 }),
    ).resolves.toBe(true);

    expect(admission.release).toHaveBeenCalledTimes(1);
    const [, deps] = mockCheckBalance.mock.calls[0];
    const db = require('~/models');
    expect(deps).toMatchObject({
      reserveBalance: db.reserveBalance,
      renewBalanceReservation: db.renewBalanceReservation,
      releaseBalanceReservation: db.releaseBalanceReservation,
    });
    expect(deps.syncBudget).toBeDefined();
  });

  it('sem preço de catálogo e sem preço de segurança do chamador: basta haver saldo', async () => {
    await precheckImageBudget({ req: budgetReq, model: 'gemini-3-pro-image', images: 1 });

    const [, deps] = mockCheckBalance.mock.calls[0];
    expect(deps.getMultiplier()).toBe(1);
  });

  it('com o preço de segurança do chamador, exige ele', async () => {
    await precheckImageBudget({
      req: budgetReq,
      model: 'tnb-gpt-image-1',
      images: 1,
      fallbackPriceUsd: 0.25,
    });

    const [, deps] = mockCheckBalance.mock.calls[0];
    expect(deps.getMultiplier()).toBe(250_000);
  });
});
