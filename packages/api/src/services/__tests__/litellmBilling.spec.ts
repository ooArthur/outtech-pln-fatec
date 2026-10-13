import mongoose from 'mongoose';
import { createMethods } from '@librechat/data-schemas';
import {
  _resetBillingState,
  ensureBillingRates,
  getBillingPriceSource,
  refreshBillingRates,
  resolveBillingRate,
  resolveImagePrice,
  resolveModelMaxOutput,
} from '../litellmBilling';
import { matchModelName, findMatchingPattern } from '~/utils/tokens';
import { fetchCatalogSnapshot } from '../litellmCatalog';

/** Cache compartilhado simulado por chave: o catálogo e o último preço conhecido
 * moram no mesmo namespace, com chaves diferentes. */
const mockStore = new Map<string, unknown>();
const mockCacheSet = jest.fn(async (key: string, value: unknown, _ttl?: number) => {
  mockStore.set(key, value);
  return true;
});
jest.mock('~/cache', () => ({
  standardCache: jest.fn().mockImplementation(() => ({
    get: async (key: string) => mockStore.get(key),
    set: mockCacheSet,
  })),
}));

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
/** `fetch` simulado: resolve (ou rejeita) com a resposta dada. */
const fakeFetch = (impl: () => Promise<unknown>) =>
  jest.fn(impl) as unknown as typeof fetch & jest.Mock;
const deps = { baseUrl: 'http://litellm:4000', masterKey: 'sk-test' };
const CATALOG_KEY = 'litellm:catalog-snapshot:v2';
const LAST_KNOWN_KEY = 'litellm:billing-last-known';

/** Preço por token, como a LiteLLM devolve (US$ 5/1M = 0,000005). */
const perToken = (per1M: number) => per1M / 1_000_000;

const opus = {
  model_name: 'TNB-Claude-Opus-6',
  model_info: {
    mode: 'chat',
    input_cost_per_token: perToken(5),
    output_cost_per_token: perToken(25),
    cache_read_input_token_cost: perToken(0.5),
    cache_creation_input_token_cost: perToken(6.25),
  },
};

const gemini = {
  model_name: 'holding-gemini-3.1-pro-preview',
  model_info: {
    mode: 'chat',
    input_cost_per_token: perToken(2),
    output_cost_per_token: perToken(12),
    input_cost_per_token_above_200k_tokens: perToken(4),
    output_cost_per_token_above_200k_tokens: perToken(18),
  },
};

/** O caso GPT-5.6 de setembro: só preço manual do app, que a LiteLLM ignora. */
const onlyManual = {
  model_name: 'tnb-gpt-5.6-terra',
  model_info: {
    mode: 'chat',
    input_cost_per_token: 0,
    output_cost_per_token: 0,
    cost_per_1m_input_usd: 2,
    cost_per_1m_output_usd: 12,
  },
};

const image = {
  model_name: 'tnb-gpt-image-1',
  model_info: { mode: 'image_generation', output_cost_per_image: 0.04 },
};

beforeEach(() => {
  mockStore.clear();
  mockCacheSet.mockClear();
  _resetBillingState();
});

describe('catálogo → preço de cobrança', () => {
  it('lê só os campos nativos, em US$/1M, com cache e faixa >200k', async () => {
    const fetchImpl = fakeFetch(async () => ok({ data: [opus, gemini, onlyManual] }));

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl });

    expect(snapshot?.billing?.['tnb-claude-opus-6']).toEqual({
      mode: 'chat',
      prompt: 5,
      completion: 25,
      read: 0.5,
      write: 6.25,
    });
    expect(snapshot?.billing?.['holding-gemini-3.1-pro-preview']?.premium).toEqual({
      threshold: 200_000,
      prompt: 4,
      completion: 18,
    });
    /* Preço manual NÃO vira preço de cobrança: fica guardado só para a revisão
     * de preço comparar. Zero nativo continua ausente. */
    expect(snapshot?.billing?.['tnb-gpt-5.6-terra']).toEqual({
      mode: 'chat',
      manual: { prompt: 2, completion: 12 },
    });
  });

  it('mesmo model_name em dois deployments: cobra pelo maior preço, campo a campo', async () => {
    const barato = { model_name: 'tnb-claude-opus-6', model_info: { ...opus.model_info } };
    const caro = {
      model_name: 'tnb-claude-opus-6',
      model_info: { ...opus.model_info, input_cost_per_token: perToken(5.5) },
    };
    const fetchImpl = fakeFetch(async () => ok({ data: [caro, barato] }));

    const snapshot = await fetchCatalogSnapshot({ ...deps, fetchImpl });

    expect(snapshot?.billing?.['tnb-claude-opus-6']).toMatchObject({ prompt: 5.5, completion: 25 });
  });
});

describe('resolveBillingRate', () => {
  it('devolve o preço da LiteLLM, sem olhar caixa', async () => {
    const fetchImpl = fakeFetch(async () => ok({ data: [opus, gemini] }));
    await ensureBillingRates({ ...deps, fetchImpl });

    expect(resolveBillingRate('tnb-claude-opus-6')).toEqual({
      prompt: 5,
      completion: 25,
      read: 0.5,
      write: 6.25,
    });
    expect(resolveBillingRate('  TNB-CLAUDE-OPUS-6 ')).toMatchObject({ prompt: 5 });
    expect(resolveBillingRate('holding-gemini-3.1-pro-preview')?.premium).toEqual({
      threshold: 200_000,
      prompt: 4,
      completion: 18,
    });
  });

  it('modelo só com preço manual NÃO tem preço de cobrança', async () => {
    const fetchImpl = fakeFetch(async () => ok({ data: [onlyManual] }));
    await ensureBillingRates({ ...deps, fetchImpl });

    expect(resolveBillingRate('tnb-gpt-5.6-terra')).toBeUndefined();
  });

  it('modelo desconhecido ou nome inválido devolve undefined', async () => {
    const fetchImpl = fakeFetch(async () => ok({ data: [opus] }));
    await ensureBillingRates({ ...deps, fetchImpl });

    expect(resolveBillingRate('modelo-que-nao-existe')).toBeUndefined();
    expect(resolveBillingRate('')).toBeUndefined();
  });

  it('preço por imagem sai do catálogo', async () => {
    const fetchImpl = fakeFetch(async () => ok({ data: [image, opus] }));
    await ensureBillingRates({ ...deps, fetchImpl });

    expect(resolveImagePrice('tnb-gpt-image-1')).toBe(0.04);
    expect(resolveImagePrice('tnb-claude-opus-6')).toBeUndefined();
  });
});

describe('último preço conhecido', () => {
  it('grava o preço por 7 dias a cada renovação bem-sucedida', async () => {
    const fetchImpl = fakeFetch(async () => ok({ data: [opus] }));
    await ensureBillingRates({ ...deps, fetchImpl });

    const call = mockCacheSet.mock.calls.find(([key]) => key === LAST_KNOWN_KEY);
    expect(call?.[2]).toBe(7 * 24 * 60 * 60 * 1000);
    expect(mockStore.get(LAST_KNOWN_KEY)).toMatchObject({ 'tnb-claude-opus-6': { prompt: 5 } });
  });

  it('pod novo com a LiteLLM fora do ar cobra pelo último preço conhecido', async () => {
    mockStore.set(LAST_KNOWN_KEY, {
      'tnb-claude-opus-6': { mode: 'chat', prompt: 5, completion: 25 },
    });
    const fetchImpl = fakeFetch(async () => {
      throw new Error('ECONNREFUSED');
    });

    await ensureBillingRates({ ...deps, fetchImpl });

    expect(resolveBillingRate('tnb-claude-opus-6')).toEqual({ prompt: 5, completion: 25 });
  });

  it('com o mapa já carregado, uma falha de renovação mantém o preço vivo', async () => {
    const fetchImpl = fakeFetch(async () => ok({ data: [opus] }));
    await ensureBillingRates({ ...deps, fetchImpl });
    /* último conhecido desatualizado, com outro preço: não pode sobrepor o vivo */
    mockStore.set(LAST_KNOWN_KEY, { 'tnb-claude-opus-6': { prompt: 1, completion: 1 } });
    mockStore.delete(CATALOG_KEY);

    await refreshBillingRates({
      ...deps,
      fetchImpl: fakeFetch(async () => {
        throw new Error('x');
      }),
    });

    expect(resolveBillingRate('tnb-claude-opus-6')).toMatchObject({ prompt: 5, completion: 25 });
  });

  it('snapshot antigo no cache, sem preço de cobrança, conta como indisponível', async () => {
    mockStore.set(CATALOG_KEY, { names: ['tnb-claude-opus-6'], pricing: {} });
    const fetchImpl = fakeFetch(async () => ok({}));

    await ensureBillingRates({ ...deps, fetchImpl });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(resolveBillingRate('tnb-claude-opus-6')).toBeUndefined();
  });
});

/**
 * Ponta a ponta até o débito: é ESTA a propriedade que o caso `claude-opus-5`
 * quebrou. Um modelo novo que a tabela do código só casa por chave genérica
 * (`tnb-claude-opus-6` → `claude-`) precisa ser cobrado pelo preço da LiteLLM.
 */
describe('getMultiplier com o preço da LiteLLM injetado', () => {
  it('modelo novo cobra o preço da LiteLLM, não o da chave genérica da tabela', async () => {
    const fetchImpl = fakeFetch(async () => ok({ data: [opus] }));
    await ensureBillingRates({ ...deps, fetchImpl });
    /* As mesmas funções que `api/models/index.js` injeta; os wrappers só
     * ajustam a assinatura (tipo do endpoint, `null` × `undefined`). */
    const methods = createMethods(mongoose, {
      matchModelName: (model) => matchModelName(model),
      findMatchingPattern: (model, values) =>
        findMatchingPattern(model, values as Record<string, number>) ?? undefined,
      resolveBillingRate,
    });

    expect(methods.getMultiplier({ model: 'tnb-claude-opus-6', tokenType: 'prompt' })).toBe(5);
    expect(methods.getMultiplier({ model: 'tnb-claude-opus-6', tokenType: 'completion' })).toBe(25);
    expect(methods.getCacheMultiplier({ model: 'tnb-claude-opus-6', cacheType: 'read' })).toBe(0.5);
    expect(methods.getPriceSource('tnb-claude-opus-6')).toBe('billing');
  });
});

describe('getBillingPriceSource (BUDGET_BILLING_PRICE_SOURCE)', () => {
  it('padrão: tabela conferida primeiro; só `litellm` liga a LiteLLM para tudo', () => {
    expect(getBillingPriceSource(undefined)).toBe('table-first');
    expect(getBillingPriceSource('LiteLLM ')).toBe('litellm');
    expect(getBillingPriceSource('litelm')).toBe('table-first');
  });
});

/**
 * D13: o limite de resposta pelo saldo não pode mandar `max_tokens` acima do que
 * o modelo aceita. O máximo só vale quando o catálogo o declara de verdade.
 */
describe('máximo de saída do modelo (D13)', () => {
  it('vem de `max_output_tokens`; o `max_tokens` legado (pode ser o contexto) não conta', async () => {
    const comSaida = {
      model_name: 'tnb-claude-opus-6',
      model_info: { ...opus.model_info, max_output_tokens: 64_000, max_tokens: 64_000 },
    };
    const soLegado = {
      model_name: 'holding-gemini-3.1-pro-preview',
      model_info: { ...gemini.model_info, max_tokens: 1_048_576 },
    };
    await ensureBillingRates({
      ...deps,
      fetchImpl: fakeFetch(async () => ok({ data: [comSaida, soLegado] })),
    });

    expect(resolveModelMaxOutput('tnb-claude-opus-6')).toBe(64_000);
    expect(resolveModelMaxOutput('holding-gemini-3.1-pro-preview')).toBeUndefined();
    expect(resolveModelMaxOutput('modelo-que-nao-existe')).toBeUndefined();
  });

  it('mesmo model_name em dois deployments: vale o MENOR; um sem máximo deixa desconhecido', async () => {
    const com = (max?: number) => ({
      model_name: 'tnb-claude-opus-6',
      model_info: { ...opus.model_info, ...(max ? { max_output_tokens: max } : {}) },
    });
    await ensureBillingRates({
      ...deps,
      fetchImpl: fakeFetch(async () => ok({ data: [com(64_000), com(32_000)] })),
    });
    expect(resolveModelMaxOutput('tnb-claude-opus-6')).toBe(32_000);

    _resetBillingState();
    mockStore.clear();
    await ensureBillingRates({
      ...deps,
      fetchImpl: fakeFetch(async () => ok({ data: [com(64_000), com()] })),
    });
    expect(resolveModelMaxOutput('tnb-claude-opus-6')).toBeUndefined();
  });
});
