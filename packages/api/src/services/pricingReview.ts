import type { CatalogBillingEntry } from './litellmCatalog';
import type { PricingFinding } from './reconcileRealCost';

/**
 * Revisão de preço do CATÁLOGO da LiteLLM (D12): o que dá para saber só lendo o
 * `/model/info`, antes de qualquer mensagem ser cobrada errado.
 *
 * - modelo de chat sem preço na LiteLLM → o custo real dele sai zero;
 * - preço manual do app (`cost_per_1m_*`) divergindo do da LiteLLM → o chat
 *   mostra um preço e a fatura cobra outro;
 * - o mesmo modelo com preço diferente entre empresas.
 *
 * Pura: quem chama decide onde a recomendação vai (Audit Log + log).
 */

/** Divergência tolerada entre o preço manual e o da LiteLLM. */
export const MANUAL_DIVERGENCE_TOLERANCE = 0.1;

export interface CatalogReviewDeps {
  /** Preço exato da tabela do código para o modelo, quando existe (sugestão). */
  suggestFromTable?: (model: string) => { prompt: number; completion: number } | undefined;
}

function isChat(entry: CatalogBillingEntry): boolean {
  /* A LiteLLM omite `mode` em muitos deployments de chat; o script de
   * diagnóstico trata ausência como chat, e aqui também. */
  return entry.mode === undefined || entry.mode === 'chat' || entry.mode === 'responses';
}

/** Imagem sem preço por imagem nem por token sai sem débito (D8 cai no "nada a cobrar"). */
function isUnpricedImage(entry: CatalogBillingEntry): boolean {
  return (
    entry.mode === 'image_generation' &&
    entry.perImage === undefined &&
    (entry.prompt === undefined || entry.completion === undefined)
  );
}

function fmt(value: number | undefined): string {
  return value === undefined ? '—' : String(Math.round(value * 10000) / 10000);
}

function diverges(manual: number | undefined, litellm: number | undefined): boolean {
  if (manual === undefined || litellm === undefined || litellm <= 0) {
    return false;
  }
  return Math.abs(manual - litellm) / litellm > MANUAL_DIVERGENCE_TOLERANCE;
}

/**
 * `empresa-a-claude-opus-5` → `['empresa-a', 'claude-opus-5']`. Heurística, não cadastro: só
 * vira "o mesmo modelo em empresas diferentes" quando o MESMO resto aparece sob
 * dois ou mais prefixos. Evita fixar no código o nome das empresas do cliente.
 */
function splitPrefix(name: string): [string, string] | null {
  const idx = name.indexOf('-');
  if (idx <= 0 || idx >= name.length - 1) {
    return null;
  }
  return [name.slice(0, idx), name.slice(idx + 1)];
}

/**
 * Preço a sugerir para um modelo sem preço na LiteLLM: o manual do app (quem
 * cadastrou já pensou nele), senão a chave exata da tabela do código.
 */
function suggestPrice(
  model: string,
  entry: CatalogBillingEntry,
  deps: CatalogReviewDeps,
): PricingFinding['suggested'] {
  const manual = entry.manual;
  if (manual?.prompt !== undefined && manual?.completion !== undefined) {
    return { prompt: manual.prompt, completion: manual.completion, source: 'preço manual do app' };
  }
  const fromTable = deps.suggestFromTable?.(model);
  return fromTable ? { ...fromTable, source: 'tabela do código' } : undefined;
}

export function reviewCatalogPricing(
  billing: Record<string, CatalogBillingEntry>,
  deps: CatalogReviewDeps = {},
): PricingFinding[] {
  const findings: PricingFinding[] = [];

  for (const [model, entry] of Object.entries(billing)) {
    if (isUnpricedImage(entry)) {
      findings.push({
        kind: 'no_litellm_price',
        model,
        detail:
          `O modelo de imagem "${model}" não tem preço na LiteLLM (nem output_cost_per_image, ` +
          'nem por token): sem o custo no header da resposta, a imagem sai sem débito do ' +
          'orçamento. Declare o preço por imagem no model_list.',
      });
      continue;
    }
    if (!isChat(entry)) {
      continue;
    }
    const hasLiteLLMPrice = entry.prompt !== undefined && entry.completion !== undefined;
    if (!hasLiteLLMPrice) {
      const suggested = suggestPrice(model, entry, deps);
      findings.push({
        kind: 'no_litellm_price',
        model,
        detail:
          `O modelo de chat "${model}" não tem preço na LiteLLM: o custo real dele sai zero e o ` +
          'orçamento não consegue conferir o débito. Declare input_cost_per_token/' +
          'output_cost_per_token no model_list' +
          (suggested
            ? ` (sugestão, US$ por 1M: ${fmt(suggested.prompt)}/${fmt(suggested.completion)}, ` +
              `fonte: ${suggested.source}; confira na fatura).`
            : '; não há fonte de preço para sugerir — confira na fatura.'),
        ...(suggested ? { suggested } : {}),
      });
      continue;
    }

    if (
      diverges(entry.manual?.prompt, entry.prompt) ||
      diverges(entry.manual?.completion, entry.completion)
    ) {
      findings.push({
        kind: 'manual_vs_litellm',
        model,
        detail:
          `O preço manual do app para "${model}" (${fmt(entry.manual?.prompt)}/` +
          `${fmt(entry.manual?.completion)}) diverge mais de 10% do que a LiteLLM usa para ` +
          `cobrar (${fmt(entry.prompt)}/${fmt(entry.completion)}, US$ por 1M). O chat mostra um ` +
          'preço e a fatura cobra outro: remova o cost_per_1m_* ou alinhe os dois.',
        observed: {
          ...(entry.manual?.prompt !== undefined ? { manualPrompt: entry.manual.prompt } : {}),
          ...(entry.manual?.completion !== undefined
            ? { manualCompletion: entry.manual.completion }
            : {}),
          litellmPrompt: entry.prompt as number,
          litellmCompletion: entry.completion as number,
        },
      });
    }
  }

  const byBase = new Map<string, Array<{ prefix: string; entry: CatalogBillingEntry }>>();
  for (const [model, entry] of Object.entries(billing)) {
    const split = splitPrefix(model);
    if (!split || !isChat(entry) || entry.prompt === undefined || entry.completion === undefined) {
      continue;
    }
    const [prefix, base] = split;
    const list = byBase.get(base) ?? [];
    list.push({ prefix, entry });
    byBase.set(base, list);
  }
  for (const [base, list] of byBase) {
    const prefixes = new Set(list.map((item) => item.prefix));
    if (prefixes.size < 2) {
      continue;
    }
    const signatures = new Set(list.map(({ entry }) => `${entry.prompt}|${entry.completion}`));
    if (signatures.size < 2) {
      continue;
    }
    const prices = list
      .map(({ prefix, entry }) => `${prefix} ${fmt(entry.prompt)}/${fmt(entry.completion)}`)
      .sort()
      .join(', ');
    findings.push({
      kind: 'price_differs_across_companies',
      model: base,
      detail:
        `O modelo "${base}" tem preço diferente entre empresas na LiteLLM (US$ por 1M: ` +
        `${prices}). Se a tarifa da fatura é a mesma, uma das declarações está errada.`,
    });
  }

  return findings;
}
