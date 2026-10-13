import {
  fetchLiveModelNames,
  checkGovernedModelId,
  checkModelSpecsModelIds,
  fetchCatalogSnapshot,
} from '../litellmCatalog';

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

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

const deps = { baseUrl: 'http://litellm:4000', masterKey: 'sk-test' };

beforeEach(() => {
  mockCacheGet.mockReset().mockResolvedValue(undefined);
  mockCacheSet.mockReset().mockResolvedValue(true);
});

describe('fetchLiveModelNames', () => {
  it('collects normalized model_name values from /model/info', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          { model_name: 'tenante-claude-sonnet-5' },
          { model_name: '  TNB-GPT-5.6  ' },
          { model_name: 'tenantf-nano-banana-pro' },
        ],
      }),
    );

    const names = await fetchLiveModelNames({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(names).toEqual(
      new Set(['tenante-claude-sonnet-5', 'tnb-gpt-5.6', 'tenantf-nano-banana-pro']),
    );
    expect(fetchImpl.mock.calls[0][0]).toBe('http://litellm:4000/model/info');
  });

  it('ignores litellm_params.model — governance never references the provider ARN', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          {
            model_name: 'tenante-claude-sonnet-5',
            litellm_params: {
              model: 'bedrock/converse/arn:aws:bedrock:us-east-1:444455556666:inference-profile/x',
            },
          },
        ],
      }),
    );

    const names = await fetchLiveModelNames({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(names).toEqual(new Set(['tenante-claude-sonnet-5']));
    expect([...(names ?? [])].some((n) => n.includes('bedrock/converse'))).toBe(false);
    expect([...(names ?? [])].some((n) => n.includes('arn:aws:bedrock'))).toBe(false);
  });

  it('returns null (unverified) when misconfigured, without calling out', async () => {
    const fetchImpl = jest.fn();
    await expect(fetchLiveModelNames({ fetchImpl: asFetch(fetchImpl) })).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['non-ok HTTP', { ok: false, status: 401, json: async () => ({}) }],
    ['unexpected payload', ok({ detail: 'nope' })],
  ])('returns null (unverified) on %s', async (_label, response) => {
    const fetchImpl = jest.fn().mockResolvedValue(response);
    await expect(
      fetchLiveModelNames({ ...deps, fetchImpl: asFetch(fetchImpl) }),
    ).resolves.toBeNull();
  });

  it('returns null (unverified) on network failure without throwing', async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(
      fetchLiveModelNames({ ...deps, fetchImpl: asFetch(fetchImpl) }),
    ).resolves.toBeNull();
  });

  it('treats an empty catalog as unverified, not as "everything is orphaned"', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(ok({ data: [] }));
    await expect(
      fetchLiveModelNames({ ...deps, fetchImpl: asFetch(fetchImpl) }),
    ).resolves.toBeNull();
    expect(mockCacheSet).not.toHaveBeenCalled();
  });

  it('serves from cache without calling LiteLLM', async () => {
    mockCacheGet.mockResolvedValue({ names: ['modelo-cacheado'], pricing: {} });
    const fetchImpl = jest.fn();

    await expect(fetchLiveModelNames({ ...deps, fetchImpl: asFetch(fetchImpl) })).resolves.toEqual(
      new Set(['modelo-cacheado']),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not cache a failed lookup', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });

    await fetchLiveModelNames({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(mockCacheSet).not.toHaveBeenCalled();
  });
});

describe('checkGovernedModelId', () => {
  const live = new Set(['tenante-claude-sonnet-5', 'tnb-gpt-5.6']);

  it('returns no warning for a modelId present in the live catalog', () => {
    expect(
      checkGovernedModelId({ resourceType: 'model', modelId: 'tenante-claude-sonnet-5' }, live),
    ).toBeNull();
  });

  it('warns for a modelId missing from the live catalog', () => {
    const warning = checkGovernedModelId({ resourceType: 'model', modelId: 'Lua' }, live);

    expect(warning).toContain('Lua');
    expect(warning).toContain('catálogo vivo');
  });

  it('matches case-insensitively, since governance itself does', () => {
    expect(
      checkGovernedModelId({ resourceType: 'model', modelId: 'TNB-GPT-5.6' }, live),
    ).toBeNull();
    expect(
      checkGovernedModelId({ resourceType: 'model', modelId: '  tenante-claude-sonnet-5 ' }, live),
    ).toBeNull();
  });

  it('never warns when the catalog could not be verified', () => {
    /**
     * "Não verificado agora" e "confirmado órfão" são coisas diferentes. Se a
     * LiteLLM piscar, a governança inteira não pode ficar vermelha.
     */
    expect(checkGovernedModelId({ resourceType: 'model', modelId: 'Lua' }, null)).toBeNull();
  });

  it('ignores endpoint-level entries, which have no modelId', () => {
    expect(checkGovernedModelId({ resourceType: 'endpoint' }, live)).toBeNull();
    expect(checkGovernedModelId({ resourceType: 'endpoint', modelId: 'Lua' }, live)).toBeNull();
  });

  it('ignores a model entry with no modelId at all', () => {
    expect(checkGovernedModelId({ resourceType: 'model' }, live)).toBeNull();
    expect(checkGovernedModelId({ resourceType: 'model', modelId: '' }, live)).toBeNull();
  });
});

/**
 * Medido ao vivo em 2026-09-13: a LiteLLM já conhece 81 dos 96 modelos da TNA e devolve
 * preço, contexto e capacidade sem cadastro nenhum. Os 15 que faltam são nomes de
 * deployment do Azure, que a base dela não casa e vêm com custo 0.
 */
describe('preço nativo da LiteLLM', () => {
  const deps = { baseUrl: 'http://litellm:4000', masterKey: 'sk-test' };
  const nativo = (extra: Record<string, unknown> = {}) => ({
    model_name: 'tenante-claude-opus-5',
    model_info: {
      input_cost_per_token: 0.0000055,
      output_cost_per_token: 0.0000275,
      max_input_tokens: 1000000,
      litellm_provider: 'bedrock',
      supports_vision: true,
      supports_function_calling: true,
      ...extra,
    },
  });

  it('converte preço por token em preço por 1M e marca a origem', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(ok({ data: [nativo()] }));

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(snapshot?.pricing['tenante-claude-opus-5']).toEqual({
      inputCostPer1MUsd: 5.5,
      outputCostPer1MUsd: 27.5,
      priceSource: 'litellm',
      maxInputTokens: 1000000,
      provider: 'bedrock',
      supportsVision: true,
      supportsFunctionCalling: true,
    });
  });

  it('cadastro manual sobrepõe o nativo, campo a campo', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(ok({ data: [nativo({ cost_per_1m_input_usd: 99 })] }));

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(snapshot?.pricing['tenante-claude-opus-5']).toMatchObject({
      /** manual venceu na entrada, nativo permaneceu na saída */
      inputCostPer1MUsd: 99,
      outputCostPer1MUsd: 27.5,
      priceSource: 'manual',
    });
  });

  /**
   * O caso dos 15 `azure_ai/<deployment>`: a LiteLLM devolve 0, que não é "de graça". Tratar
   * como ausente evita colocar o modelo na faixa verde por engano.
   */
  it('trata custo nativo zero como ausente, não como grátis', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          {
            model_name: 'tenante-gpt-5.6-luna',
            model_info: {
              input_cost_per_token: 0,
              output_cost_per_token: 0,
              litellm_provider: 'azure_ai',
            },
          },
        ],
      }),
    );

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(snapshot?.pricing['tenante-gpt-5.6-luna']).toEqual({ provider: 'azure_ai' });
    expect(snapshot?.pricing['tenante-gpt-5.6-luna'].priceSource).toBeUndefined();
  });

  it('preço manual resgata o modelo que a LiteLLM não conhece', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          {
            model_name: 'tenante-gpt-5.6-luna',
            model_info: {
              input_cost_per_token: 0,
              cost_per_1m_input_usd: 2,
              cost_per_1m_output_usd: 8,
            },
          },
        ],
      }),
    );

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(snapshot?.pricing['tenante-gpt-5.6-luna']).toEqual({
      inputCostPer1MUsd: 2,
      outputCostPer1MUsd: 8,
      priceSource: 'manual',
    });
  });

  /**
   * `/model/info` devolve 129 chaves por modelo. A allowlist é o que impede identificador
   * interno e credencial de provedor de chegarem ao cliente e ao cache compartilhado.
   */
  it('não deixa passar identificador interno nem credencial entre as 129 chaves', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          {
            model_name: 'tenante-claude-opus-5',
            litellm_params: {
              model: 'bedrock/us.anthropic.claude-opus-5',
              model_id: 'arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/x',
              aws_role_name: 'arn:aws:iam::123456789012:role/litellm-bedrock-Acme',
            },
            model_info: {
              input_cost_per_token: 0.0000055,
              id: 'interno-123',
              db_model: false,
              access_via_team_ids: ['team-1'],
              direct_access: true,
              api_key: 'sk-secreta',
            },
          },
        ],
      }),
    );

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl: asFetch(fetchImpl) });

    const serializado = JSON.stringify(snapshot);
    for (const proibido of [
      'arn:aws:iam',
      'application-inference-profile',
      'interno-123',
      'db_model',
      'access_via_team_ids',
      'direct_access',
      'sk-secreta',
    ]) {
      expect(serializado).not.toContain(proibido);
    }
    expect(snapshot?.pricing['tenante-claude-opus-5']).toEqual({
      inputCostPer1MUsd: 5.5,
      priceSource: 'litellm',
    });
  });

  it('ignora capacidade e contexto malformados em vez de repassar', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          nativo({
            max_input_tokens: 0,
            supports_vision: 'sim',
            litellm_provider: '   ',
          }),
        ],
      }),
    );

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl: asFetch(fetchImpl) });
    const entry = snapshot?.pricing['tenante-claude-opus-5'];

    expect(entry?.maxInputTokens).toBeUndefined();
    expect(entry?.supportsVision).toBeUndefined();
    expect(entry?.provider).toBeUndefined();
    expect(entry?.supportsFunctionCalling).toBe(true);
  });
});

/**
 * Posse do modelo (C-D5 / Fase 5).
 *
 * `model_info.tenant_id` é semeado no `litellm.modelList` pelo deploy. O snapshot passa
 * a carregá-lo porque a Exibição por empresa precisa agrupar o catálogo por DONO, e o
 * prefixo do nome é convenção, não dado — derivar dono dele acertaria hoje e erraria no
 * primeiro modelo fora do padrão, mandando custo para a conta errada.
 */
describe('posse do modelo', () => {
  it('lê tenant_id de model_info, com a mesma normalização do nome', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          { model_name: 'TNB-Claude-Sonnet-5', model_info: { tenant_id: 'tnb' } },
          { model_name: 'holding-gpt-5.6-sol', model_info: { tenant_id: 'tna' } },
        ],
      }),
    );

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(snapshot?.owners).toEqual({
      'tnb-claude-sonnet-5': 'tnb',
      'holding-gpt-5.6-sol': 'tna',
    });
  });

  /* Sem dono é estado VÁLIDO: o modelo de embedding do RAG serve todas as empresas. */
  it('modelo sem tenant_id fica fora do mapa, não vira string vazia', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          { model_name: 'embed-titan-v2', model_info: { mode: 'embedding' } },
          { model_name: 'tnb-claude-sonnet-5', model_info: { tenant_id: 'tnb' } },
        ],
      }),
    );

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(snapshot?.owners).toEqual({ 'tnb-claude-sonnet-5': 'tnb' });
    expect(snapshot?.names).toContain('embed-titan-v2');
  });

  /* Dono malformado no values não pode virar dono: custo iria para conta inexistente. */
  it.each([
    ['vazio', ''],
    ['só espaço', '   '],
    ['número', 42],
    ['objeto', { id: 'tnb' }],
    ['nulo', null],
  ])('tenant_id %s não produz dono', async (_rotulo, valor) => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(
        ok({ data: [{ model_name: 'x-modelo', model_info: { tenant_id: valor } }] }),
      );

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(snapshot?.owners).toEqual({});
  });

  /* A allowlist de preço não pode passar a carregar posse, nem o contrário: são
   * perguntas diferentes e consumidores diferentes. */
  it('posse não contamina o mapa de preço', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      ok({
        data: [
          {
            model_name: 'tnb-claude-sonnet-5',
            model_info: { tenant_id: 'tnb', cost_per_1m_input_usd: 3 },
          },
        ],
      }),
    );

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(snapshot?.pricing['tnb-claude-sonnet-5']).not.toHaveProperty('tenant_id');
    expect(snapshot?.pricing['tnb-claude-sonnet-5']?.inputCostPer1MUsd).toBe(3);
    expect(snapshot?.owners['tnb-claude-sonnet-5']).toBe('tnb');
  });

  /* O formato do snapshot mudou; a chave de cache foi versionada para que o pod novo
   * não leia o antigo e conclua que a semente falhou. */
  it('usa chave de cache versionada', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(ok({ data: [{ model_name: 'tnb-x', model_info: { tenant_id: 'tnb' } }] }));

    await fetchCatalogSnapshot({ ...deps, fetchImpl: asFetch(fetchImpl) });

    expect(mockCacheSet.mock.calls[0][0]).toBe('litellm:catalog-snapshot:v2');
  });
});

describe('checkModelSpecsModelIds', () => {
  const live = new Set(['tenante-claude-sonnet-5', 'tnb-gpt-5.6']);
  const specs = (...models: string[]) => ({
    list: models.map((model) => ({ name: model, preset: { endpoint: 'AcmeAI', model } })),
  });

  it('returns no warning when every spec points at a live model', () => {
    expect(checkModelSpecsModelIds(specs('tenante-claude-sonnet-5'), live)).toBeNull();
  });

  it('names every spec whose model is missing from the catalog', () => {
    const warning = checkModelSpecsModelIds(specs('Lua', 'Luna', 'tnb-gpt-5.6'), live);

    expect(warning).toContain('Lua');
    expect(warning).toContain('Luna');
    /** O que existe não entra no aviso, senão o admin não sabe o que corrigir. */
    expect(warning).not.toContain('tnb-gpt-5.6');
  });

  it('matches the catalog without case sensitivity, like the rest of the module', () => {
    expect(checkModelSpecsModelIds(specs('TENANTE-Claude-Sonnet-5'), live)).toBeNull();
  });

  it('does not repeat a model that appears in two specs', () => {
    const warning = checkModelSpecsModelIds(specs('Lua', 'Lua'), live) ?? '';

    expect(warning.match(/Lua/g)).toHaveLength(1);
  });

  /**
   * `null` é "não foi possível verificar", nunca "inválido": o painel não pode ficar
   * refém da disponibilidade do gateway.
   */
  it('stays silent when the live catalog could not be read', () => {
    expect(checkModelSpecsModelIds(specs('Lua'), null)).toBeNull();
  });

  it('tolerates every shape a client can send', () => {
    expect(checkModelSpecsModelIds(undefined, live)).toBeNull();
    expect(checkModelSpecsModelIds(null, live)).toBeNull();
    expect(checkModelSpecsModelIds({}, live)).toBeNull();
    expect(checkModelSpecsModelIds({ list: 'nope' }, live)).toBeNull();
    expect(checkModelSpecsModelIds({ list: [null, {}, { preset: {} }] }, live)).toBeNull();
    expect(checkModelSpecsModelIds({ list: [{ preset: { model: '   ' } }] }, live)).toBeNull();
  });

  /** Spec de agente não tem `preset.model`, e não pode ser lida como órfã. */
  it('ignores a spec without a model, like the image-agent specs', () => {
    expect(
      checkModelSpecsModelIds(
        { list: [{ name: 'gerar-imagem', preset: { endpoint: 'agents' } }] },
        live,
      ),
    ).toBeNull();
  });
});
