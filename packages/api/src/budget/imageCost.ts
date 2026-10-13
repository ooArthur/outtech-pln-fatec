import type { TransactionData } from '@librechat/data-schemas';
import type { BulkWriteDeps, PreparedEntry } from '~/agents/transactions';
import { bulkWriteTransactions } from '~/agents/transactions';

/**
 * Cobrança da geração de imagem (D8).
 *
 * As ferramentas de imagem chamam a LiteLLM por fora do run do agente, então
 * nada do débito por tokens as alcança — a geração saía de graça para o saldo e
 * cheia para a fatura. Aqui:
 *
 * - o custo sai do header `x-litellm-response-cost`, que é o custo real que a
 *   própria LiteLLM calculou (a transação já nasce reconciliada);
 * - sem o header, do preço por imagem do catálogo (`output_cost_per_image`);
 * - sem nenhum dos dois, do PREÇO DE SEGURANÇA — nenhuma imagem sai de graça.
 *   Quem chama registra a revisão de preço para o suporte declarar o real.
 */

export const LITELLM_RESPONSE_COST_HEADER = 'x-litellm-response-cost';

/**
 * Preço por imagem quando nem a LiteLLM nem o catálogo dizem o custo: o da
 * imagem mais cara que os modelos atuais geram (4K, ~US$ 0,24). Cobrar a mais
 * até o preço ser declarado é o erro seguro; cobrar zero era o do caso Fabio.
 */
export const FALLBACK_IMAGE_PRICE_USD = 0.25;

const CREDITS_PER_USD = 1_000_000;

/** `BUDGET_IMAGE_CHARGE=off` desliga pré-checagem e débito de imagem (interruptor de operação). */
export function isImageChargeEnabled(
  value: string | undefined = process.env.BUDGET_IMAGE_CHARGE,
): boolean {
  return value?.trim().toLowerCase() !== 'off';
}

/**
 * Zero é AUSENTE, como no catálogo (`litellmCatalog.ts`): uma LiteLLM que não
 * precifica a imagem manda 0, e gravar 0 como custo real pularia o preço de
 * catálogo e deixaria a imagem de graça.
 */
function toCost(raw: unknown): number | undefined {
  const num = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  return typeof num === 'number' && Number.isFinite(num) && num > 0 ? num : undefined;
}

/** Aceita `Headers` (fetch/SDK OpenAI) e objeto simples (axios). */
export function readLiteLLMResponseCost(headers: unknown): number | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === 'function') {
    return toCost((headers as Headers).get(LITELLM_RESPONSE_COST_HEADER));
  }
  return toCost((headers as Record<string, unknown>)[LITELLM_RESPONSE_COST_HEADER]);
}

export interface ImageCostParams {
  user: string;
  model: string;
  conversationId: string;
  messageId?: string;
  /** Imagens devolvidas (o preço de catálogo é por imagem). */
  images: number;
  /** Custo do header da LiteLLM, quando veio. */
  headerCostUsd?: number;
  /** Preço por imagem do catálogo, quando declarado. */
  perImageUsd?: number;
  balance?: { enabled?: boolean } | null;
  transactions?: { enabled?: boolean } | null;
}

export type ImageCostSource = 'litellm' | 'catalog' | 'fallback';

/** Monta a transação da imagem: header, senão catálogo, senão o preço de segurança. */
export function buildImageCostEntry(
  params: ImageCostParams,
  now: Date = new Date(),
): { entry: PreparedEntry; source: ImageCostSource; costUsd: number } {
  const images = Math.max(1, params.images);
  const fromHeader = params.headerCostUsd !== undefined;
  let source: ImageCostSource = 'fallback';
  let costUsd = FALLBACK_IMAGE_PRICE_USD * images;
  if (fromHeader) {
    source = 'litellm';
    costUsd = params.headerCostUsd as number;
  } else if (params.perImageUsd !== undefined) {
    source = 'catalog';
    costUsd = params.perImageUsd * images;
  }
  const credits = Math.round(costUsd * CREDITS_PER_USD);
  const doc: TransactionData = {
    user: params.user,
    conversationId: params.conversationId,
    model: params.model,
    context: 'image_generation',
    /* `credits`, não `completion`: imagem não é token, e contá-la como token
     * inflaria os totais de tokens de Análises. O custo entra igual. */
    tokenType: 'credits',
    rawAmount: -credits,
    tokenValue: -credits,
    rate: 1,
    ...(params.messageId ? { messageId: params.messageId } : {}),
    /* O header É o custo real: a linha nasce reconciliada e o reconciliador não
     * precisa (nem deve) buscá-la de novo. */
    ...(fromHeader
      ? {
          realCostUsd: costUsd,
          litellmCostUsd: costUsd,
          costReconcileStatus: 'ok' as const,
          costReconciledAt: now,
        }
      : {}),
  };
  return {
    entry: { doc, tokenValue: -credits, balance: params.balance ?? undefined },
    source,
    costUsd,
  };
}

/**
 * Grava a transação e debita o saldo (orçamento ligado). Devolve o que foi
 * cobrado e de onde veio o preço, ou `null` quando as transações estão desligadas.
 */
export async function recordImageCost(
  params: ImageCostParams,
  deps: BulkWriteDeps,
): Promise<{ source: ImageCostSource; costUsd: number } | null> {
  if (params.transactions?.enabled === false) {
    return null;
  }
  const built = buildImageCostEntry(params);
  await bulkWriteTransactions({ user: params.user, docs: [built.entry] }, deps);
  return { source: built.source, costUsd: built.costUsd };
}
