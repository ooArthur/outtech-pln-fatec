import type { TModelPricing, TModelPricingConfig } from 'librechat-data-provider';
import { fetchCatalogSnapshot, normalizeModelName } from './litellmCatalog';
import type { LiteLLMCatalogDeps } from './litellmCatalog';

/**
 * Preço/orientação de catálogo por modelo, cadastrado manualmente em `model_info`
 * de cada entrada do `model_list` da LiteLLM.
 *
 * ⚠️ Esta é uma fonte de dado DELIBERADAMENTE SEPARADA do custo real.
 * Preço de catálogo é declarado à mão pelo admin (quanto o modelo custa por 1M
 * de tokens); custo real é reconciliado pós-fato por requisição em
 * `RealCostReconciler`/`litellmSpend.ts` a partir de `/spend/logs`. As duas não
 * se comunicam: nada aqui lê, escreve ou substitui `realCostUsd` nem qualquer
 * dado consumido pelos painéis de Análises. Não junte as duas.
 *
 * A leitura do `/model/info` em si é de `litellmCatalog.ts`, dono único daquela
 * chamada — este módulo é só a projeção de preço que o chat consome.
 */
export type ModelCatalogInfo = TModelPricing;

/** Mapa `model_name` normalizado -> metadado de catálogo. */
export type ModelCatalogInfoMap = Record<string, ModelCatalogInfo>;

export type { LiteLLMCatalogDeps as LiteLLMModelInfoDeps };

/**
 * Preços/orientações cadastrados no catálogo vivo.
 *
 * Retorna `null` quando o catálogo não pôde ser lido (desconfigurado, rede,
 * credencial, resposta inesperada) — o chamador trata como "sem legenda", jamais
 * como erro que bloqueie o uso do modelo. Um mapa vazio é resposta legítima:
 * a LiteLLM respondeu e nenhum modelo tem preço cadastrado ainda.
 *
 * Nunca lança.
 */
export async function fetchModelCatalogInfo(
  deps: LiteLLMCatalogDeps = {},
): Promise<ModelCatalogInfoMap | null> {
  const snapshot = await fetchCatalogSnapshot(deps);
  return snapshot ? snapshot.pricing : null;
}

/**
 * Lookup insensível a caixa no mapa devolvido por `fetchModelCatalogInfo`.
 *
 * `Object.hasOwn` em vez de acesso direto: `model_name` vem do YAML da LiteLLM e
 * um id como `constructor` ou `toString` acharia o membro herdado de
 * `Object.prototype` e o trataria como entrada de preço.
 */
export function lookupModelCatalogInfo(
  map: ModelCatalogInfoMap | null,
  modelId: string,
): ModelCatalogInfo | null {
  if (!map || !modelId) {
    return null;
  }
  const key = normalizeModelName(modelId);
  /* `Object.prototype.hasOwnProperty.call`, e não `Object.hasOwn`: o `lib` deste
   * pacote é es2017 + libs granulares, e `Object.hasOwn` exige es2022. Acrescentar
   * `ES2022.Object` ao `lib` resolve este erro e cria outro em
   * `src/cache/cacheFactory.ts` (a união de tipos do redis passa a não casar), então
   * a troca não paga. As duas formas são equivalentes, inclusive para objeto sem
   * protótipo, que é o motivo de existir o `.call`. */
  return Object.prototype.hasOwnProperty.call(map, key) ? (map[key] ?? null) : null;
}

/** `endpoint -> modelId -> metadado`, só com os modelos que têm dado cadastrado. */
export type ModelPricingResponse = TModelPricingConfig;

/**
 * Cruza o catálogo de preço com o catálogo de modelos QUE O USUÁRIO JÁ PODE VER.
 *
 * ⚠️ A autorização aqui não é nova: `modelsConfig` tem que chegar já recortado
 * pelo mesmo caminho de sempre (`restrictModelsToSpecs` + `filterModelsByAccess`).
 * O conjunto de chaves da resposta é derivado exclusivamente dele, então um
 * modelo invisível para o usuário não tem como aparecer — nenhuma regra de
 * acesso é reimplementada e, portanto, nenhuma pode divergir da original.
 */
export function buildModelPricingResponse(
  modelsConfig: Record<string, string[]> | null | undefined,
  catalog: ModelCatalogInfoMap | null,
): ModelPricingResponse {
  if (!modelsConfig || !catalog) {
    return {};
  }
  const result: ModelPricingResponse = {};
  for (const [endpoint, list] of Object.entries(modelsConfig)) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const modelId of list) {
      if (typeof modelId !== 'string' || !modelId) {
        continue;
      }
      const entry = lookupModelCatalogInfo(catalog, modelId);
      if (!entry) {
        continue;
      }
      if (!result[endpoint]) {
        result[endpoint] = {};
      }
      result[endpoint][modelId] = entry;
    }
  }
  return result;
}
