import { logger } from '@librechat/data-schemas';
import type { BillingRate } from '@librechat/data-schemas';
import type { SpendLogEntry } from './litellmSpend';
import { fetchSpendLogByRequestId } from './litellmSpend';

/**
 * Reconciliação do custo real da LiteLLM com o que o app debitou.
 *
 * Por que existe: o débito do saldo é uma ESTIMATIVA do app — tokens contados
 * antes da execução e só o texto visível da resposta, sem as rodadas
 * intermediárias de um agente com ferramentas. O custo que a LiteLLM registra
 * no spend log é o que a fatura cobra. Este serviço:
 *
 * 1. soma o custo de TODAS as chamadas da mensagem (não só a última);
 * 2. confere se o custo é coerente com os tokens e o preço que a própria
 *    LiteLLM declara — custo 0 com tokens, ou fora de [0,1×; 1,3×], é preço
 *    errado na LiteLLM, não gasto;
 * 3. quando coerente, grava o custo real (Análises) e cobra a diferença no
 *    saldo — só a mais, nunca devolve (D2);
 * 4. quando incoerente, não mexe no saldo e gera uma recomendação de revisão
 *    de preço (D12).
 *
 * Toda dúvida sobre a mensagem (parte dela já reconciliada, id da LiteLLM em
 * mais de um usuário, linha nova chegando no meio) resolve para NÃO cobrar:
 * perder um acerto é recuperável na fatura; cobrar duas vezes, não.
 *
 * Puro: o acesso a Mongo e à LiteLLM entra por `ReconcileDeps`.
 */

export type ReconcileStatus = 'ok' | 'zero_cost' | 'price_mismatch' | 'unverified' | 'shared_id';

/**
 * `off`: não calcula acerto. `shadow` (padrão): calcula e registra em
 * `balanceTrueUpShadowCredits`, sem tocar o saldo. `apply`: cobra.
 */
export type TrueUpMode = 'off' | 'shadow' | 'apply';

/** As linhas pendentes de UMA mensagem: todas compartilham o mesmo `litellmRequestId`. */
export interface PendingGroup {
  /** `litellmRequestId` das linhas (id da última chamada da mensagem). */
  key: string;
  /** Ids de todas as chamadas a somar. Nunca vazio. */
  requestIds: string[];
  user: string;
  model?: string;
  /** Soma de |tokenValue| das linhas, em créditos (1.000.000 = US$ 1). */
  estimateCredits: number;
  /** Quantas linhas pendentes o grupo tinha na leitura. */
  rows: number;
  /** TODAS as linhas tiveram a estimativa descontada do saldo. */
  allDebited: boolean;
  /** Linha que recebe o custo real: a de `completion`, quando existe. */
  anchorId: string;
  attempts: number;
  /** `createdAt` mais recente do grupo. */
  createdAt: Date;
}

/** Todas as linhas da chave, reconciliadas ou não — para saber se o grupo é a mensagem inteira. */
export interface KeyShape {
  total: number;
  users: number;
}

export interface ReconcileOutcome {
  status: ReconcileStatus;
  /** Soma do que a LiteLLM cobrou, mesmo incoerente (diagnóstico). */
  litellmCostUsd?: number;
  /** Custo real para Análises. Ausente quando incoerente ou não atribuível. */
  realCostUsd?: number;
  reconciledAt: Date;
}

export type TrueUpRecord = 'shadow' | 'pending' | 'applied' | 'skipped';

export type PricingFindingKind =
  | 'zero_cost'
  | 'price_mismatch'
  | 'no_litellm_price'
  | 'manual_vs_litellm'
  | 'price_differs_across_companies';

/** Recomendação de revisão de preço para o suporte. */
export interface PricingFinding {
  kind: PricingFindingKind;
  model: string;
  /** Texto pt-BR, para o Audit Log e o log. */
  detail: string;
  observed?: Record<string, number>;
  /** Preço sugerido (US$ por 1M tokens), quando há uma fonte. */
  suggested?: { prompt?: number; completion?: number; source: string };
}

export interface ReconcileDeps {
  findPending: (params: { since: Date; now: Date; limit: number }) => Promise<PendingGroup[]>;
  /** Busca sem resposta: soma uma tentativa e agenda a próxima. */
  deferGroup: (group: PendingGroup, nextAt: Date) => Promise<void>;
  /** Todas as linhas e donos da chave. Sem isto, o grupo é tratado como a mensagem inteira. */
  describeKey?: (group: PendingGroup) => Promise<KeyShape>;
  /**
   * Grava o resultado em todas as linhas ainda não reconciliadas do grupo.
   * Devolve quantas linhas ESTA chamada gravou — a trava contra acerto duplo.
   */
  finalizeGroup: (group: PendingGroup, outcome: ReconcileOutcome) => Promise<number>;
  /** Cobra `credits` do saldo, com piso em zero. `false` = não aplicado. */
  applyTrueUp: (group: PendingGroup, credits: number) => Promise<boolean>;
  /** Trilha do acerto na linha âncora: sombra, pendente, aplicado ou descartado. */
  recordTrueUp: (group: PendingGroup, credits: number, record: TrueUpRecord) => Promise<void>;
  /** Preço de cobrança da LiteLLM para o modelo (o mesmo do débito). */
  resolveRate: (model: string) => BillingRate | undefined;
  /** O preço já foi carregado? Sem ele nada é classificável: o ciclo espera. */
  isRateSourceReady?: () => boolean;
  lookupSpend?: (requestId: string) => Promise<SpendLogEntry | null>;
  onPricingFinding?: (finding: PricingFinding) => void | Promise<void>;
}

export interface ReconcileOpts {
  sinceMs?: number;
  limit?: number;
  /** Teto de buscas à LiteLLM por ciclo. */
  maxLookups?: number;
  trueUpMode?: TrueUpMode;
  now?: Date;
}

export interface ReconcileResult {
  scanned: number;
  reconciled: number;
  deferred: number;
  trueUps: number;
  shadowTrueUps: number;
  skipped?: boolean;
}

const CREDITS_PER_USD = 1_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A LiteLLM retém spend logs por dias; uma hora deixava metade sem custo real. */
const DEFAULT_SINCE_MS = 7 * DAY_MS;
const DEFAULT_LIMIT = 500;
const DEFAULT_MAX_LOOKUPS = 500;

/** Faixa coerente de custo ÷ (tokens × preço declarado). Cache lê 0,1×, grava 1,25×. */
export const COHERENT_MIN_RATIO = 0.1;
export const COHERENT_MAX_RATIO = 1.3;

const RETRY_BASE_MINUTES = 2;
const RETRY_MAX_MINUTES = 6 * 60;

/** Lê o modo do acerto (`BUDGET_TRUE_UP_MODE`). Qualquer valor desconhecido é `shadow`. */
export function getTrueUpMode(
  value: string | undefined = process.env.BUDGET_TRUE_UP_MODE,
): 'apply' | 'off' | 'shadow' {
  const mode = value?.trim().toLowerCase();
  return mode === 'apply' || mode === 'off' ? mode : 'shadow';
}

/**
 * Espaçamento da próxima busca de um id que ainda não apareceu no spend log:
 * 2, 4, 8… minutos, até 6 h. Sem isto, um id que nunca aparece seria buscado a
 * cada ciclo por 7 dias e tomaria o lugar dos novos no limite do ciclo.
 */
export function nextAttemptAt(now: Date, attempts: number): Date {
  const minutes = Math.min(RETRY_BASE_MINUTES * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MINUTES);
  return new Date(now.getTime() + minutes * 60 * 1000);
}

const SEVERITY: Record<ReconcileStatus, number> = {
  ok: 0,
  unverified: 1,
  zero_cost: 2,
  price_mismatch: 2,
  shared_id: 3,
};

export interface EntryAssessment {
  status: ReconcileStatus;
  expectedUsd?: number;
  ratio?: number;
}

function ratioOf(spend: number, expectedUsd: number): number | undefined {
  return expectedUsd > 0 ? spend / expectedUsd : undefined;
}

function isCoherent(ratio: number | undefined): boolean {
  return ratio !== undefined && ratio >= COHERENT_MIN_RATIO && ratio <= COHERENT_MAX_RATIO;
}

/**
 * Coerência de UMA chamada: o custo que a LiteLLM gravou bate com os tokens
 * DELA × o preço que ela declara?
 *
 * Com tokens de cache registrados, a conta usa os preços de cache. Como não é
 * garantido se `prompt_tokens` já inclui os de cache (varia por provedor), as
 * duas leituras são testadas: coerente em qualquer uma é coerente. Sem isso, a
 * escrita de cache do system dos modelos Claude viraria "preço errado" falso.
 */
export function assessSpendEntry(
  entry: SpendLogEntry,
  rate: BillingRate | undefined,
): EntryAssessment {
  const tokens = entry.promptTokens + entry.completionTokens;
  if (entry.spend === 0) {
    /* Zero com tokens é "ela não sabe o preço", nunca "saiu de graça" — a menos
     * que a resposta tenha vindo do cache dela. */
    return { status: tokens > 0 && !entry.cacheHit ? 'zero_cost' : 'ok', expectedUsd: 0 };
  }
  if (!rate) {
    return { status: 'unverified' };
  }
  const premium =
    rate.premium && entry.promptTokens > rate.premium.threshold ? rate.premium : undefined;
  const promptRate = premium?.prompt ?? rate.prompt;
  const completionRate = premium?.completion ?? rate.completion;
  const completionUsd = entry.completionTokens * completionRate;

  const plainUsd = (entry.promptTokens * promptRate + completionUsd) / CREDITS_PER_USD;
  const plainRatio = ratioOf(entry.spend, plainUsd);
  const read = entry.cacheReadTokens ?? 0;
  const write = entry.cacheWriteTokens ?? 0;
  if (isCoherent(plainRatio) || read + write === 0) {
    return {
      status: isCoherent(plainRatio) ? 'ok' : 'price_mismatch',
      expectedUsd: plainUsd,
      ratio: plainRatio,
    };
  }

  const cacheUsd = read * (rate.read ?? promptRate) + write * (rate.write ?? promptRate);
  const excludedUsd =
    (entry.promptTokens * promptRate + cacheUsd + completionUsd) / CREDITS_PER_USD;
  /* Mais tokens de cache que de prompt: `prompt_tokens` não pode incluí-los. */
  const candidates = [excludedUsd];
  if (read + write <= entry.promptTokens) {
    const uncached = entry.promptTokens - read - write;
    candidates.unshift((uncached * promptRate + cacheUsd + completionUsd) / CREDITS_PER_USD);
  }
  for (const expectedUsd of candidates) {
    const ratio = ratioOf(entry.spend, expectedUsd);
    if (isCoherent(ratio)) {
      return { status: 'ok', expectedUsd, ratio };
    }
  }
  return { status: 'price_mismatch', expectedUsd: plainUsd, ratio: plainRatio };
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function findingFor(
  entry: SpendLogEntry,
  model: string,
  assessment: EntryAssessment,
  hasDeclaredPrice: boolean,
): PricingFinding | null {
  const tokens = { promptTokens: entry.promptTokens, completionTokens: entry.completionTokens };
  if (assessment.status === 'zero_cost') {
    /* Com preço declarado no catálogo, o problema é outro: a LiteLLM mostra o
     * preço no /model/info mas não o usa no cálculo do custo. Mandar declarar de
     * novo não resolveria nada. */
    const cause = hasDeclaredPrice
      ? 'o catálogo declara preço para ele, mas a LiteLLM não o aplicou ao custo (override ' +
        'não refletido no cálculo — confira onde o preço foi declarado).'
      : 'ela não tem o preço dele. Declare input_cost_per_token/output_cost_per_token no ' +
        'model_list da LiteLLM.';
    return {
      kind: 'zero_cost',
      model,
      detail:
        `A LiteLLM calculou custo zero para ${entry.promptTokens + entry.completionTokens} ` +
        `tokens do modelo "${model}": ${cause} O saldo não foi acertado e Análises usa a ` +
        'estimativa do app.',
      observed: tokens,
    };
  }
  if (assessment.status === 'price_mismatch') {
    return {
      kind: 'price_mismatch',
      model,
      detail:
        `O custo que a LiteLLM gravou para o modelo "${model}" (US$ ${round(entry.spend, 6)}) ` +
        `é ${assessment.ratio != null ? `${round(assessment.ratio, 2)}×` : 'incompatível com'} ` +
        'o que os tokens dela × o preço que ela declara dariam ' +
        `(US$ ${round(assessment.expectedUsd ?? 0, 6)}). O saldo não foi acertado. ` +
        'Confira o preço declarado no model_list e se o override está sendo aplicado.',
      observed: {
        ...tokens,
        spendUsd: entry.spend,
        expectedUsd: assessment.expectedUsd ?? 0,
        ...(assessment.ratio != null ? { ratio: round(assessment.ratio, 4) } : {}),
      },
    };
  }
  if (assessment.status === 'unverified') {
    return {
      kind: 'no_litellm_price',
      model,
      detail:
        `O modelo "${model}" teve custo registrado, mas o catálogo da LiteLLM (/model/info) ` +
        'não declara preço para ele: não dá para conferir o custo, e o saldo não foi acertado.',
      observed: { ...tokens, spendUsd: entry.spend },
    };
  }
  return null;
}

async function settleTrueUp(
  deps: ReconcileDeps,
  group: PendingGroup,
  credits: number,
  mode: TrueUpMode,
  result: ReconcileResult,
  litellmCostUsd: number,
): Promise<void> {
  const real = Math.round(litellmCostUsd * CREDITS_PER_USD);
  if (mode === 'shadow') {
    await deps.recordTrueUp(group, credits, 'shadow');
    result.shadowTrueUps += 1;
    logger.info(
      `[RealCostTrueUp] sombra user=${group.user} key=${group.key} ` +
        `estimado=${group.estimateCredits} real=${real} diferença=${credits}`,
    );
    return;
  }
  if (mode !== 'apply') {
    return;
  }
  /* Pendente ANTES de cobrar: se o processo cair entre a cobrança e o registro,
   * a linha mostra o que foi decidido. Trocado por aplicado (ou descartado)
   * logo depois. */
  await deps.recordTrueUp(group, credits, 'pending');
  const applied = await deps.applyTrueUp(group, credits);
  if (!applied) {
    await deps.recordTrueUp(group, 0, 'skipped');
    return;
  }
  await deps.recordTrueUp(group, credits, 'applied');
  result.trueUps += 1;
  logger.info(
    `[RealCostTrueUp] aplicado user=${group.user} key=${group.key} ` +
      `estimado=${group.estimateCredits} real=${real} diferença=${credits}`,
  );
}

/**
 * Reconcilia as mensagens pendentes: soma, confere, grava e acerta o saldo.
 * Nunca lança por causa de um grupo — o erro de um não para os outros.
 */
export async function reconcileRecentTransactions(
  deps: ReconcileDeps,
  opts: ReconcileOpts = {},
): Promise<ReconcileResult> {
  const result: ReconcileResult = {
    scanned: 0,
    reconciled: 0,
    deferred: 0,
    trueUps: 0,
    shadowTrueUps: 0,
  };
  if (deps.isRateSourceReady && !deps.isRateSourceReady()) {
    /* Sem preço carregado, todo grupo sairia `unverified` para sempre e perderia
     * o acerto. Esperar o próximo ciclo não custa nada. */
    return { ...result, skipped: true };
  }

  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - (opts.sinceMs ?? DEFAULT_SINCE_MS));
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const maxLookups = opts.maxLookups ?? DEFAULT_MAX_LOOKUPS;
  const mode = opts.trueUpMode ?? 'shadow';
  const lookup = deps.lookupSpend ?? ((id: string) => fetchSpendLogByRequestId(id));

  const groups = await deps.findPending({ since, now, limit });
  result.scanned = groups.length;
  let lookups = 0;

  for (const group of groups) {
    if (lookups > 0 && lookups + group.requestIds.length > maxLookups) {
      break;
    }
    try {
      const shape = deps.describeKey ? await deps.describeKey(group) : undefined;
      if (shape && shape.users > 1) {
        /* O mesmo id da LiteLLM em mais de um usuário (resposta servida do cache
         * dela reaproveita o id?): o custo do spend log não é atribuível a
         * nenhum dos dois. Encerra sem custo real e sem acerto. */
        logger.warn(`[reconcileRealCost] id ${group.key} aparece em ${shape.users} usuários`);
        if ((await deps.finalizeGroup(group, { status: 'shared_id', reconciledAt: now })) > 0) {
          result.reconciled += 1;
        }
        continue;
      }
      /* Parte da mensagem já reconciliada (queda no meio de um ciclo, pod antigo
       * no rollout): o grupo não é a mensagem inteira. Custo real e acerto
       * contariam a mesma mensagem duas vezes. */
      const partial = shape !== undefined && shape.total !== group.rows;

      const entries: SpendLogEntry[] = [];
      let missing = false;
      for (const requestId of group.requestIds) {
        lookups += 1;
        const entry = await lookup(requestId);
        if (!entry) {
          missing = true;
          break;
        }
        entries.push(entry);
      }

      if (missing) {
        /* A gravação do spend log é assíncrona. Custo parcial subestimaria a
         * mensagem, então espera todas as chamadas aparecerem. */
        await deps.deferGroup(group, nextAttemptAt(now, group.attempts + 1));
        result.deferred += 1;
        continue;
      }

      let status: ReconcileStatus = 'ok';
      let litellmCostUsd = 0;
      const findings: PricingFinding[] = [];
      for (const entry of entries) {
        litellmCostUsd += entry.spend;
        const model = entry.model ?? group.model ?? 'desconhecido';
        const rate = deps.resolveRate(model);
        const assessment = assessSpendEntry(entry, rate);
        if (SEVERITY[assessment.status] > SEVERITY[status]) {
          status = assessment.status;
        }
        const finding = findingFor(entry, model, assessment, rate !== undefined);
        if (finding) {
          findings.push(finding);
        }
      }

      const trustCost = !partial && (status === 'ok' || status === 'unverified');
      const written = await deps.finalizeGroup(group, {
        status,
        litellmCostUsd,
        realCostUsd: trustCost ? litellmCostUsd : undefined,
        reconciledAt: now,
      });
      if (written === 0) {
        continue; // outro processo reconciliou antes
      }
      result.reconciled += 1;

      const trueUpCredits =
        mode !== 'off' && status === 'ok' && group.allDebited && !partial
          ? Math.max(0, Math.round(litellmCostUsd * CREDITS_PER_USD - group.estimateCredits))
          : 0;
      if (partial && status === 'ok') {
        logger.warn(
          `[RealCostTrueUp] sem acerto para ${group.key}: ${group.rows} de ${shape?.total} ` +
            'linhas pendentes (mensagem já reconciliada em parte)',
        );
      }
      if (trueUpCredits > 0) {
        /* Só cobra quando ESTA chamada gravou exatamente as linhas lidas. Menos
         * = corrida com outro processo; mais = linha nova da mesma mensagem
         * chegou depois da leitura e a estimativa dela ficou de fora. Nos dois
         * casos, não cobrar é o lado seguro. */
        if (written !== group.rows) {
          logger.warn(
            `[RealCostTrueUp] acerto não aplicado para ${group.key}: gravou ${written} de ${group.rows} linhas`,
          );
        } else {
          await settleTrueUp(deps, group, trueUpCredits, mode, result, litellmCostUsd);
        }
      }

      for (const finding of findings) {
        await deps.onPricingFinding?.(finding);
      }
    } catch (err) {
      logger.warn(`[reconcileRealCost] falha ao reconciliar ${group.key}`, err);
    }
  }

  return result;
}
