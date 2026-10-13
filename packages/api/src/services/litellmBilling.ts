import { Time, CacheKeys } from 'librechat-data-provider';
import { logger } from '@librechat/data-schemas';
import type { BillingRate } from '@librechat/data-schemas';
import type { CatalogBillingEntry, LiteLLMCatalogDeps } from './litellmCatalog';
import { fetchCatalogSnapshot, normalizeModelName } from './litellmCatalog';
import { standardCache } from '~/cache';

/**
 * Preço de COBRANÇA vindo da LiteLLM, disponível de forma síncrona para o
 * `getMultiplier` (`packages/data-schemas/src/methods/tx.ts`).
 *
 * Por que a LiteLLM, e não a tabela do código: é o mesmo número que ela usa para
 * calcular o custo real. Com o preço num lugar só, cadastrar ou trocar um modelo
 * no `values` do chart basta — o débito, a pré-checagem e Análises passam a
 * cobrar certo sem deploy de código. A tabela do código continua como reserva
 * para o que a LiteLLM não precifica.
 *
 * Três camadas, na ordem:
 * 1. mapa em memória, renovado do catálogo a cada 5 min (o catálogo já é
 *    cacheado e é o dono único do `GET /model/info`);
 * 2. último preço conhecido, no cache compartilhado por 7 dias — um pod que sobe
 *    com o `/model/info` fora do ar não volta a cobrar pela tabela;
 * 3. nada: `resolveBillingRate` devolve `undefined` e o `tx.ts` cai na tabela.
 */

const LAST_KNOWN_KEY = 'litellm:billing-last-known';
const LAST_KNOWN_TTL_MS = 7 * Time.ONE_DAY;
const REFRESH_MS = Time.FIVE_MINUTES;
/** Falha ao renovar: tenta de novo antes, mas sem martelar a LiteLLM a cada request. */
const RETRY_MS = Time.ONE_MINUTE;

type BillingOrigin = 'none' | 'live' | 'last-known';

const state: {
  rates: Map<string, CatalogBillingEntry>;
  origin: BillingOrigin;
  nextRefreshAt: number;
  inflight: Promise<void> | null;
} = {
  rates: new Map(),
  origin: 'none',
  nextRefreshAt: 0,
  inflight: null,
};

function isPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function loadRates(billing: Record<string, CatalogBillingEntry>, origin: BillingOrigin): void {
  state.rates = new Map(Object.entries(billing));
  state.origin = origin;
}

async function readLastKnown(): Promise<Record<string, CatalogBillingEntry> | null> {
  try {
    const cache = standardCache(CacheKeys.MODEL_QUERIES);
    const cached = (await cache.get(LAST_KNOWN_KEY)) as
      | Record<string, CatalogBillingEntry>
      | undefined;
    return cached && typeof cached === 'object' && Object.keys(cached).length > 0 ? cached : null;
  } catch (err) {
    logger.warn('[litellmBilling] falha ao ler o último preço conhecido', err);
    return null;
  }
}

async function writeLastKnown(billing: Record<string, CatalogBillingEntry>): Promise<void> {
  try {
    const cache = standardCache(CacheKeys.MODEL_QUERIES);
    await cache.set(LAST_KNOWN_KEY, billing, LAST_KNOWN_TTL_MS);
  } catch (err) {
    logger.warn('[litellmBilling] falha ao gravar o último preço conhecido', err);
  }
}

async function doRefresh(deps: LiteLLMCatalogDeps): Promise<void> {
  const snapshot = await fetchCatalogSnapshot(deps);
  const billing = snapshot?.billing;
  if (billing && Object.keys(billing).length > 0) {
    loadRates(billing, 'live');
    state.nextRefreshAt = Date.now() + REFRESH_MS;
    await writeLastKnown(billing);
    return;
  }

  state.nextRefreshAt = Date.now() + RETRY_MS;
  /* Catálogo indisponível AGORA. Um mapa já carregado continua valendo — preço
   * de 5 minutos atrás é melhor que a tabela. Só um pod sem mapa nenhum recorre
   * ao último preço conhecido. */
  if (state.rates.size > 0) {
    return;
  }
  const lastKnown = await readLastKnown();
  if (lastKnown) {
    loadRates(lastKnown, 'last-known');
    logger.warn(
      '[litellmBilling] catálogo da LiteLLM indisponível; cobrando pelo último preço conhecido',
    );
  }
}

/**
 * Renova o mapa agora. Chamadas concorrentes compartilham a mesma renovação.
 * Nunca lança.
 */
export function refreshBillingRates(deps: LiteLLMCatalogDeps = {}): Promise<void> {
  if (!state.inflight) {
    state.inflight = doRefresh(deps)
      .catch((err) => {
        state.nextRefreshAt = Date.now() + RETRY_MS;
        logger.warn('[litellmBilling] falha ao renovar o preço de cobrança', err);
      })
      .finally(() => {
        state.inflight = null;
      });
  }
  return state.inflight;
}

/**
 * Garante que o mapa foi carregado ao menos uma vez antes de uma decisão de
 * cobrança (pré-checagem de saldo). Depois da primeira carga não espera: a
 * renovação periódica corre em segundo plano.
 */
export async function ensureBillingRates(deps: LiteLLMCatalogDeps = {}): Promise<void> {
  if (state.origin === 'none' && state.nextRefreshAt === 0) {
    await refreshBillingRates(deps);
    return;
  }
  if (Date.now() >= state.nextRefreshAt) {
    void refreshBillingRates(deps);
  }
}

function entryFor(model: string): CatalogBillingEntry | undefined {
  if (!model || typeof model !== 'string') {
    return undefined;
  }
  /* Síncrono: não dá para esperar a renovação aqui. Dispara em segundo plano
   * (inclusive a primeira carga, para quem cobra sem ter passado pela
   * pré-checagem) e responde com o que já está em memória. */
  if (Date.now() >= state.nextRefreshAt) {
    void refreshBillingRates();
  }
  return state.rates.get(normalizeModelName(model));
}

/**
 * Preço de cobrança do modelo, no formato do `tx.ts`, ou `undefined` quando a
 * LiteLLM não o precifica (entrada E saída são exigidas: meio preço cobraria a
 * outra metade pela tabela, misturando fontes).
 *
 * Síncrono de propósito — é chamado de dentro do `getMultiplier`.
 */
export function resolveBillingRate(model: string): BillingRate | undefined {
  const entry = entryFor(model);
  if (!entry || !isPrice(entry.prompt) || !isPrice(entry.completion)) {
    return undefined;
  }
  const rate: BillingRate = { prompt: entry.prompt, completion: entry.completion };
  if (isPrice(entry.write)) {
    rate.write = entry.write;
  }
  if (isPrice(entry.read)) {
    rate.read = entry.read;
  }
  if (entry.premium && (isPrice(entry.premium.prompt) || isPrice(entry.premium.completion))) {
    rate.premium = { threshold: entry.premium.threshold };
    if (isPrice(entry.premium.prompt)) {
      rate.premium.prompt = entry.premium.prompt;
    }
    if (isPrice(entry.premium.completion)) {
      rate.premium.completion = entry.premium.completion;
    }
  }
  return rate;
}

/** Preço por imagem gerada (US$), quando a LiteLLM o declara. */
export function resolveImagePrice(model: string): number | undefined {
  const perImage = entryFor(model)?.perImage;
  return isPrice(perImage) && perImage > 0 ? perImage : undefined;
}

/** Máximo de tokens de saída do modelo no catálogo da LiteLLM, quando declarado. */
export function resolveModelMaxOutput(model: string): number | undefined {
  const maxOutput = entryFor(model)?.maxOutput;
  return typeof maxOutput === 'number' && Number.isFinite(maxOutput) && maxOutput > 0
    ? maxOutput
    : undefined;
}

/**
 * Quem vence para modelo que a tabela do código conhece pela chave EXATA
 * (`BUDGET_BILLING_PRICE_SOURCE`):
 *
 * - `table-first` (padrão): a tabela, cujo preço foi conferido na fatura. A
 *   LiteLLM cobra só os modelos que a tabela não conhece exatamente — modelo novo
 *   continua cobrável sem deploy.
 * - `litellm`: a LiteLLM sempre. Ligar depois de a Fase 0 conferir o preço dela
 *   contra a fatura (o nativo pode ser a tarifa regional, ~10% acima).
 */
export type BillingPriceSource = 'table-first' | 'litellm';

export function getBillingPriceSource(
  value: string | undefined = process.env.BUDGET_BILLING_PRICE_SOURCE,
): BillingPriceSource {
  return value?.trim().toLowerCase() === 'litellm' ? 'litellm' : 'table-first';
}

/** Cópia do mapa atual, para a revisão de preço. */
export function getBillingSnapshot(): {
  origin: BillingOrigin;
  rates: Record<string, CatalogBillingEntry>;
} {
  return { origin: state.origin, rates: Object.fromEntries(state.rates) };
}

/** Só para testes. */
export function _resetBillingState(): void {
  state.rates = new Map();
  state.origin = 'none';
  state.nextRefreshAt = 0;
  state.inflight = null;
}
