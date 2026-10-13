import {
  fetchModelCatalogInfo,
  lookupModelCatalogInfo,
  buildModelPricingResponse,
} from '../litellmModelInfo';

/** O mock do jest não tem `preconnect`; para o código basta ser chamável como fetch. */
const asFetch = (mock: jest.Mock): typeof fetch => mock as unknown as typeof fetch;

const mockCacheGet = jest.fn().mockResolvedValue(undefined);
const mockCacheSet = jest.fn().mockResolvedValue(true);
jest.mock('~/cache', () => ({
  standardCache: jest.fn().mockImplementation(() => ({
    get: mockCacheGet,
    set: mockCacheSet,
  })),
}));

const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const row = (modelName: string, modelInfo: Record<string, unknown>) => ({
  model_name: modelName,
  model_info: modelInfo,
});

describe('fetchModelCatalogInfo', () => {
  const deps = { baseUrl: 'http://litellm:4000', masterKey: 'sk-test' };

  beforeEach(() => {
    mockCacheGet.mockReset().mockResolvedValue(undefined);
    mockCacheSet.mockReset().mockResolvedValue(true);
  });

  it('maps the three catalog fields from /model/info', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          row('tnb-claude-sonnet', {
            cost_per_1m_input_usd: 3,
            cost_per_1m_output_usd: 15,
            usage_guidance: 'Análise longa e raciocínio.',
          }),
        ],
      }),
    );

    const map = await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(map).toEqual({
      'tnb-claude-sonnet': {
        inputCostPer1MUsd: 3,
        outputCostPer1MUsd: 15,
        priceSource: 'manual',
        usageGuidance: 'Análise longa e raciocínio.',
      },
    });
    const url = fetchImpl.mock.calls[0][0] as string;
    expect(url).toBe('http://litellm:4000/model/info');
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
  });

  it('never leaks non-allowlisted model_info fields (aws role, api base, keys)', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          {
            model_name: 'tnb-claude-sonnet',
            litellm_params: {
              aws_role_name: 'arn:aws:iam::123456789012:role/secret-role',
              api_key: 'sk-super-secret',
            },
            model_info: {
              cost_per_1m_input_usd: 3,
              aws_role_name: 'arn:aws:iam::123456789012:role/secret-role',
              api_base: 'http://internal.svc.cluster.local:4000',
              api_key: 'sk-super-secret',
              db_model: true,
            },
          },
        ],
      }),
    );

    const map = await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(map).toEqual({
      'tnb-claude-sonnet': { inputCostPer1MUsd: 3, priceSource: 'manual' },
    });
    const serialized = JSON.stringify(map);
    expect(serialized).not.toContain('arn:aws:iam');
    expect(serialized).not.toContain('sk-super-secret');
    expect(serialized).not.toContain('internal.svc.cluster.local');
    expect(serialized).not.toContain('db_model');
  });

  it('omits models with no catalog fields, and accepts partial registration', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          row('sem-preco', { mode: 'image_generation' }),
          row('sem-model-info', {}),
          { model_name: 'model-info-ausente' },
          row('so-orientacao', { usage_guidance: 'Rascunho rápido.' }),
          row('so-entrada', { cost_per_1m_input_usd: 0.5 }),
        ],
      }),
    );

    const map = await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(map).toEqual({
      'so-orientacao': { usageGuidance: 'Rascunho rápido.' },
      'so-entrada': { inputCostPer1MUsd: 0.5, priceSource: 'manual' },
    });
  });

  it('normalizes model names for case-insensitive lookup', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(ok({ data: [row('  TNB-GPT-5.6  ', { cost_per_1m_input_usd: 1 })] }));

    const map = await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(map).toEqual({ 'tnb-gpt-5.6': { inputCostPer1MUsd: 1, priceSource: 'manual' } });
    expect(lookupModelCatalogInfo(map, 'TNB-GPT-5.6')).toEqual({
      inputCostPer1MUsd: 1,
      priceSource: 'manual',
    });
  });

  it('rejects malformed prices instead of surfacing them', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          row('negativo', { cost_per_1m_input_usd: -3 }),
          row('nao-numerico', { cost_per_1m_output_usd: 'grátis' }),
          row('infinito', { cost_per_1m_input_usd: Infinity }),
          row('orientacao-vazia', { usage_guidance: '   ' }),
          row('orientacao-nao-string', { usage_guidance: { pt: 'x' } }),
          row('numerico-em-string', { cost_per_1m_output_usd: '7.5' }),
        ],
      }),
    );

    const map = await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(map).toEqual({
      'numerico-em-string': { outputCostPer1MUsd: 7.5, priceSource: 'manual' },
    });
  });

  it('accepts a bare array payload as well as { data: [...] }', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(ok([row('modelo', { cost_per_1m_input_usd: 2 })]));

    expect(await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) })).toEqual({
      modelo: { inputCostPer1MUsd: 2, priceSource: 'manual' },
    });
  });

  it('returns an empty map when models exist but none has pricing registered', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(ok({ data: [row('modelo-a', {}), row('modelo-b', { mode: 'chat' })] }));
    expect(await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) })).toEqual({});
  });

  /**
   * Catálogo vazio é "não verificado", não "nenhum preço": uma LiteLLM que
   * responde 200 sem modelo nenhum é indistinguível de erro de configuração.
   */
  it('returns null when the catalog itself comes back empty', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(ok({ data: [] }));
    expect(await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) })).toBeNull();
  });

  it('returns null when misconfigured (no baseUrl/masterKey), without calling out', async () => {
    const fetchImpl = jest.fn();
    expect(await fetchModelCatalogInfo({ fetchImpl: asFetch(fetchImpl) })).toBeNull();
    expect(
      await fetchModelCatalogInfo({ baseUrl: 'http://x', fetchImpl: asFetch(fetchImpl) }),
    ).toBeNull();
    expect(
      await fetchModelCatalogInfo({ masterKey: 'sk', fetchImpl: asFetch(fetchImpl) }),
    ).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns null on non-ok HTTP (401 from the wrong credential) without throwing', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
    await expect(
      fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) }),
    ).resolves.toBeNull();
  });

  it('returns null on network failure without throwing', async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(
      fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) }),
    ).resolves.toBeNull();
  });

  it('returns null on an unexpected payload shape without throwing', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(ok({ detail: 'nope' }));
    await expect(
      fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) }),
    ).resolves.toBeNull();
  });

  describe('cache', () => {
    it('serves from cache without calling LiteLLM', async () => {
      mockCacheGet.mockResolvedValue({
        names: ['modelo'],
        pricing: { modelo: { inputCostPer1MUsd: 9 } },
      });
      const fetchImpl = jest.fn();

      expect(await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) })).toEqual({
        modelo: { inputCostPer1MUsd: 9 },
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    /**
     * Um único cache serve preço e nomes. Duas entradas independentes deixavam o
     * painel marcar um modelo como órfão enquanto o chat ainda mostrava preço
     * dele — duas visões divergentes da mesma verdade upstream.
     */
    it('shares one cache entry with the live-names view', async () => {
      const fetchImpl = jest
        .fn()
        .mockResolvedValue(ok({ data: [row('modelo', { cost_per_1m_input_usd: 2 })] }));

      await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) });

      expect(mockCacheSet).toHaveBeenCalledWith(
        'litellm:catalog-snapshot:v2',
        {
          names: ['modelo'],
          pricing: { modelo: { inputCostPer1MUsd: 2, priceSource: 'manual' } },
          /* O preço de cobrança mora na MESMA entrada. O manual fica só como
           * referência da revisão de preço — não é preço de cobrança. */
          billing: { modelo: { manual: { prompt: 2 } } },
          owners: {},
        },
        expect.any(Number),
      );
    });

    it('caches a catalog whose models have no pricing at all', async () => {
      const fetchImpl = jest.fn().mockResolvedValue(ok({ data: [row('sem-preco', {})] }));

      await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) });

      expect(mockCacheSet).toHaveBeenCalledWith(
        'litellm:catalog-snapshot:v2',
        { names: ['sem-preco'], pricing: {}, billing: { 'sem-preco': {} }, owners: {} },
        expect.any(Number),
      );
    });

    it('does not cache a failure', async () => {
      const fetchImpl = jest
        .fn()
        .mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });

      await fetchModelCatalogInfo({ ...deps, fetchImpl: asFetch(fetchImpl) });

      expect(mockCacheSet).not.toHaveBeenCalled();
    });
  });
});

describe('lookupModelCatalogInfo', () => {
  it('returns null for a null map, empty id, or unknown model', () => {
    expect(lookupModelCatalogInfo(null, 'modelo')).toBeNull();
    expect(lookupModelCatalogInfo({ modelo: { inputCostPer1MUsd: 1 } }, '')).toBeNull();
    expect(lookupModelCatalogInfo({ modelo: { inputCostPer1MUsd: 1 } }, 'outro')).toBeNull();
  });

  it('does not resolve inherited Object.prototype members as pricing entries', () => {
    const map = { modelo: { inputCostPer1MUsd: 1 } };

    expect(lookupModelCatalogInfo(map, 'constructor')).toBeNull();
    expect(lookupModelCatalogInfo(map, 'toString')).toBeNull();
    expect(lookupModelCatalogInfo(map, '__proto__')).toBeNull();
    expect(lookupModelCatalogInfo(map, 'hasOwnProperty')).toBeNull();
  });
});

describe('buildModelPricingResponse', () => {
  const catalog = {
    'tnb-claude-sonnet': { inputCostPer1MUsd: 3, outputCostPer1MUsd: 15 },
    'tnb-gpt-5.6': { usageGuidance: 'Rascunho rápido.' },
    'tenantf-claude-haiku': { inputCostPer1MUsd: 0.25 },
  };

  it('returns only the models present in the (already filtered) catalog', () => {
    const allowed = { AcmeAI: ['tnb-claude-sonnet', 'tnb-gpt-5.6', 'tnb-sem-preco'] };

    expect(buildModelPricingResponse(allowed, catalog)).toEqual({
      AcmeAI: {
        'tnb-claude-sonnet': { inputCostPer1MUsd: 3, outputCostPer1MUsd: 15 },
        'tnb-gpt-5.6': { usageGuidance: 'Rascunho rápido.' },
      },
    });
  });

  it('never exposes a model absent from the filtered catalog, even if it has pricing', () => {
    /**
     * Coração da garantia de autorização: `tenantf-claude-haiku` tem preço
     * cadastrado, mas o usuário não o vê no catálogo recortado — então não pode
     * aparecer na legenda.
     */
    const allowed = { AcmeAI: ['tnb-claude-sonnet'] };

    const result = buildModelPricingResponse(allowed, catalog);

    expect(result.AcmeAI['tenantf-claude-haiku']).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('tenantf');
  });

  it('omits an endpoint entirely when none of its visible models have pricing', () => {
    expect(buildModelPricingResponse({ AcmeAI: ['sem-preco'] }, catalog)).toEqual({});
  });

  it('keeps endpoints separate so visibility per endpoint is respected', () => {
    const allowed = { EndpointA: ['tnb-claude-sonnet'], EndpointB: ['tnb-gpt-5.6'] };

    expect(buildModelPricingResponse(allowed, catalog)).toEqual({
      EndpointA: { 'tnb-claude-sonnet': { inputCostPer1MUsd: 3, outputCostPer1MUsd: 15 } },
      EndpointB: { 'tnb-gpt-5.6': { usageGuidance: 'Rascunho rápido.' } },
    });
  });

  it('returns an empty object when the catalog is unavailable or the config is empty', () => {
    expect(buildModelPricingResponse({ AcmeAI: ['tnb-claude-sonnet'] }, null)).toEqual({});
    expect(buildModelPricingResponse(null, catalog)).toEqual({});
    expect(buildModelPricingResponse(undefined, catalog)).toEqual({});
    expect(buildModelPricingResponse({}, catalog)).toEqual({});
  });

  it('tolerates a malformed models config without throwing', () => {
    const allowed = { AcmeAI: null, Other: ['tnb-claude-sonnet', '', 42] } as unknown as Record<
      string,
      string[]
    >;

    expect(buildModelPricingResponse(allowed, catalog)).toEqual({
      Other: { 'tnb-claude-sonnet': { inputCostPer1MUsd: 3, outputCostPer1MUsd: 15 } },
    });
  });
});
