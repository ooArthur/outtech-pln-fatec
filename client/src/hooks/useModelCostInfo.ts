import { useMemo } from 'react';
import type { TModelPricing, TModelPricingConfig } from 'librechat-data-provider';
import { useGetModelPricingQuery } from '~/data-provider';

export type ModelCostTier = 'low' | 'medium' | 'high';

export interface ModelCostInfo {
  endpoint: string;
  modelId: string;
  /**
   * `null` quando não há base para calibrar (ver `MIN_MODELS_TO_CALIBRATE`). Nesse caso a
   * UI mostra o preço, mas não o semáforo — dizer "custo alto" sem comparação seria
   * afirmação vazia.
   */
  tier: ModelCostTier | null;
  inputCostPer1MUsd?: number;
  outputCostPer1MUsd?: number;
  /** `manual` = admin cadastrou; `litellm` = veio da base da própria LiteLLM. */
  priceSource?: 'manual' | 'litellm';
  /** Orientação cadastrada à mão pelo admin, quando existe. */
  usageGuidance?: string;
  /** Fatos declarados pela LiteLLM — não precisam de cadastro e não são gerados. */
  provider?: string;
  maxInputTokens?: number;
  supportsVision?: boolean;
  supportsFunctionCalling?: boolean;
}

/**
 * Abaixo disso não há amostra para chamar um modelo de "caro" ou "barato": com dois
 * modelos cadastrados, um deles seria sempre o vermelho, o que não informa nada.
 */
const MIN_MODELS_TO_CALIBRATE = 3;

/**
 * Fronteiras de faixa em **posição no catálogo**, não em múltiplo de preço: terço mais
 * barato é verde, terço mais caro é vermelho, o meio é amarelo.
 */
const LOW_QUANTILE = 1 / 3;
const HIGH_QUANTILE = 2 / 3;

/**
 * Sem esta diferença entre o mais caro e o mais barato, a posição no catálogo não
 * significa nada: pintar de vermelho o topo de um catálogo homogêneo sugeriria uma
 * diferença de custo que não existe. Abaixo disso, nenhuma faixa.
 */
const MIN_SPREAD = 1.5;

/**
 * Preço comparável de um modelo: entrada + saída por 1M de tokens.
 *
 * É um proxy, e assumido como tal — a proporção real entre entrada e saída varia por
 * conversa, e não temos essa informação aqui. Somar os dois é estável e não privilegia um
 * padrão de uso inventado. Modelo com só um dos dois cadastrado entra com o que tem.
 */
function comparableCost(pricing: TModelPricing): number | null {
  const input = typeof pricing.inputCostPer1MUsd === 'number' ? pricing.inputCostPer1MUsd : null;
  const output = typeof pricing.outputCostPer1MUsd === 'number' ? pricing.outputCostPer1MUsd : null;
  if (input === null && output === null) {
    return null;
  }
  return (input ?? 0) + (output ?? 0);
}

/**
 * Posição relativa do custo dentro do catálogo, em [0, 1).
 *
 * Usa **midrank** para empate: as 4 variantes de Opus de uma empresa custam o mesmo, e
 * contar só as estritamente menores jogaria todas para a posição da primeira — a mais
 * baixa das quatro. Somando metade dos empates, as quatro ficam na posição que o bloco
 * ocupa de fato.
 */
function percentileOf(cost: number, catalogCosts: number[]): number {
  let below = 0;
  let ties = 0;
  for (const value of catalogCosts) {
    if (value < cost) {
      below++;
      continue;
    }
    if (value === cost) {
      ties++;
    }
  }
  return (below + (ties > 0 ? (ties - 1) / 2 : 0)) / catalogCosts.length;
}

/**
 * Faixa de custo **relativa ao catálogo que este usuário enxerga**, não a um valor
 * absoluto fixo no código.
 *
 * Absoluto envelheceria: preço de modelo cai com o tempo e o que hoje é caro vira barato,
 * e nenhum admin ia lembrar de reajustar um limite hardcoded. Relativo se auto-calibra e
 * responde à pergunta que o usuário realmente tem — "isto é caro *entre as opções que eu
 * tenho*?".
 *
 * ⚠️ A pergunta é de **posição**, não de razão. A primeira versão comparava o custo contra
 * múltiplos da mediana, e isso falha quando o catálogo que o usuário enxerga é pequeno e
 * concentrado no topo: a mediana encosta no teto e o modelo mais caro não alcança `2 ×`
 * mediana.
 *
 * Medido em produção (2026-09-13): no catálogo COMPLETO de uma empresa — 16 modelos
 * precificados, mediana 14, Opus a 33 — a regra da mediana classificava certo. O defeito
 * aparecia no recorte que o usuário recebe de fato (`restrictModelsToSpecs` entrega só o
 * que as `modelSpecs` da empresa expõem): num catálogo como `17,5 · 19,8 · 33` a mediana
 * é 19,8, o limiar vira 39,6 e o Opus cai em `medium`.
 *
 * Por posição isso não acontece: o terço mais caro é vermelho qualquer que seja o tamanho
 * ou a concentração da amostra.
 */
export function resolveTier(cost: number, catalogCosts: number[]): ModelCostTier | null {
  if (catalogCosts.length < MIN_MODELS_TO_CALIBRATE) {
    return null;
  }
  let min = Infinity;
  let max = -Infinity;
  for (const value of catalogCosts) {
    if (value < min) {
      min = value;
    }
    if (value > max) {
      max = value;
    }
  }
  if (!(min > 0) || max < min * MIN_SPREAD) {
    return null;
  }
  const position = percentileOf(cost, catalogCosts);
  if (position >= HIGH_QUANTILE) {
    return 'high';
  }
  if (position < LOW_QUANTILE) {
    return 'low';
  }
  return 'medium';
}

/** Case-insensitive: o id do modelo na conversa pode divergir do catálogo na caixa. */
/**
 * Lookup insensível a caixa de um modelo no catálogo de preço.
 *
 * Exportado porque o gate de capacidade de anexo lê o mesmo catálogo
 * (`supportsDocumentInput`): duas buscas diferentes sobre o mesmo mapa poderiam divergir
 * na normalização e classificar o mesmo modelo de dois jeitos.
 */
export function findEntry(
  pricingConfig: TModelPricingConfig | undefined,
  endpoint?: string | null,
  model?: string | null,
): { endpointKey: string; modelKey: string; pricing: TModelPricing } | null {
  if (!pricingConfig || !endpoint || !model) {
    return null;
  }
  const endpointKey = Object.keys(pricingConfig).find(
    (key) => key.toLowerCase() === endpoint.toLowerCase(),
  );
  if (endpointKey == null) {
    return null;
  }
  const models = pricingConfig[endpointKey] ?? {};
  const modelKey = Object.keys(models).find((key) => key.toLowerCase() === model.toLowerCase());
  if (modelKey == null) {
    return null;
  }
  const pricing = models[modelKey];
  return pricing ? { endpointKey, modelKey, pricing } : null;
}

/**
 * Custo de catálogo do modelo ativo, já com a faixa resolvida.
 *
 * ⚠️ Preço de CATÁLOGO, cadastrado à mão pelo admin em `model_info` na LiteLLM. Não é
 * custo real: o gasto reconciliado por requisição que alimenta os painéis de Análises vem
 * de outro caminho e não passa por aqui.
 *
 * Retorna `null` quando o modelo não tem dado cadastrado (o caso comum, o cadastro é
 * incremental), quando a query falha, ou quando não há modelo ativo. Nada aqui bloqueia a
 * seleção ou o uso de um modelo.
 */
export default function useModelCostInfo({
  endpoint,
  model,
  skip = false,
}: {
  endpoint?: string | null;
  model?: string | null;
  /** Conversas de agent/assistant têm descrição própria; a faixa de custo não se aplica. */
  skip?: boolean;
}): ModelCostInfo | null {
  const { data: pricingConfig } = useGetModelPricingQuery();

  return useMemo(() => {
    if (skip) {
      return null;
    }
    const found = findEntry(pricingConfig, endpoint, model);
    if (!found) {
      return null;
    }
    const cost = comparableCost(found.pricing);

    /**
     * Base de comparação: todos os modelos com preço que este usuário pode ver, em todos
     * os endpoints. O recorte por empresa já foi feito no servidor, então isto é o
     * catálogo da empresa dele.
     */
    const catalogCosts = Object.values(pricingConfig ?? {})
      .flatMap((models) => Object.values(models ?? {}))
      .map(comparableCost)
      .filter((value): value is number => value !== null);

    return {
      endpoint: found.endpointKey,
      modelId: found.modelKey,
      tier: cost === null ? null : resolveTier(cost, catalogCosts),
      inputCostPer1MUsd: found.pricing.inputCostPer1MUsd,
      outputCostPer1MUsd: found.pricing.outputCostPer1MUsd,
      priceSource: found.pricing.priceSource,
      usageGuidance: found.pricing.usageGuidance,
      provider: found.pricing.provider,
      maxInputTokens: found.pricing.maxInputTokens,
      supportsVision: found.pricing.supportsVision,
      supportsFunctionCalling: found.pricing.supportsFunctionCalling,
    };
  }, [pricingConfig, endpoint, model, skip]);
}
