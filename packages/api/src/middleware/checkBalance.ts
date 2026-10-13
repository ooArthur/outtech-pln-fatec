import { randomUUID } from 'crypto';
import { logger } from '@librechat/data-schemas';
import {
  ErrorTypes,
  ViolationTypes,
  MIN_BALANCE_RESERVATION_TTL_MS,
  DEFAULT_BALANCE_RESERVATION_TTL_MS,
} from 'librechat-data-provider';
import type {
  BalanceReservationRequest,
  BalanceReservationRenewal,
  BalanceReservationRelease,
  BalanceReservationResult,
  IBalanceUpdate,
  BalanceConfig,
  PriceSource,
} from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import type { BudgetResolution } from '~/budget';
import { nextPeriodStart, usdToTokenCredits, USD_TO_TOKEN_CREDITS } from '~/budget';
import { planOutputTokenCap } from '~/budget/outputCap';

interface TxData {
  user: string;
  model?: string;
  endpoint?: string;
  valueKey?: string;
  tokenType?: string;
  amount: number;
  endpointTokenConfig?: unknown;
  generations?: unknown[];
  /**
   * Resposta mínima que o saldo tem que pagar ALÉM do prompt (D13). Sem ela, a
   * pré-checagem só olha o prompt e deixa passar quem não paga resposta nenhuma.
   * Entra na reserva junto com o prompt. Ausente = comportamento de antes.
   */
  minOutputTokens?: number;
  /**
   * Tokens que ESTA mensagem teria num chat novo — só ela, sem o histórico. É o
   * que permite dizer "abra um chat novo" só quando isso de fato resolve.
   * Ausente = o bloqueio nunca sugere chat novo.
   */
  newChatPromptTokens?: number;
}

export interface CheckBalanceDeps {
  getMultiplier: (params: Record<string, unknown>) => number;
  reserveBalance: (request: BalanceReservationRequest) => Promise<BalanceReservationResult | null>;
  renewBalanceReservation: (params: BalanceReservationRenewal) => Promise<void>;
  releaseBalanceReservation: (params: BalanceReservationRelease) => Promise<void>;
  logViolation: (
    req: unknown,
    res: unknown,
    type: string,
    errorMessage: Record<string, unknown>,
    score: number,
  ) => Promise<void>;
  /** Balance config for lazy initialization when no record exists, and the reservation TTL */
  balanceConfig?: BalanceConfig;
  /**
   * Materializa e faz o rollover do orçamento antes da reserva.
   *
   * Precisa rodar ANTES de `reserveBalance`: se a reserva viesse primeiro, o
   * primeiro gasto do mês seria julgado pelo saldo zerado do mês anterior e o
   * usuário seria bloqueado indevidamente. Opcional — sem ela, o comportamento é
   * o antigo.
   */
  syncBudget?: () => Promise<BudgetResolution | void>;
  /**
   * De onde sairia o preço do modelo (`getPriceSource` do `tx.ts`). Com ele, um
   * modelo sem preço confiável — só uma chave GENÉRICA da tabela (`claude-`), ou
   * nada — segue `unpricedModelPolicy`. Opcional: sem ele, nada muda.
   */
  getPriceSource?: (model: string) => PriceSource;
  /**
   * `block` barra o modelo sem preço para quem tem orçamento; `warn` (padrão)
   * deixa passar e avisa no log. Começa em `warn` para o bloqueio só ser ligado
   * depois de a LiteLLM declarar o preço de todos os modelos do catálogo —
   * ligado antes, barraria modelo que hoje funciona.
   */
  unpricedModelPolicy?: UnpricedModelPolicy;
  /**
   * Chamado quando a mensagem é liberada, com o saldo e o custo do prompt que a
   * liberaram. É daqui que sai a trava durante o agente (`checkBudgetRunGuard`) e
   * o limite da primeira resposta (D13).
   */
  onAllowed?: (info: {
    /**
     * Saldo DISPONÍVEL na admissão: o extrato menos o que outros pedidos em
     * andamento reservaram (a reserva desta mensagem ainda não entra). Ilimitado
     * não é julgado pelo saldo: vem `Infinity` (sem teto).
     */
    balance: number;
    tokenCost: number;
    promptTokens: number;
    budget?: BudgetResolution;
    unlimited: boolean;
    /** Créditos por token de prompt e de saída — os mesmos do débito. */
    promptRate: number;
    completionRate: number;
  }) => void;
}

export type UnpricedModelPolicy = 'block' | 'warn';

/** Lê a política do ambiente (`BUDGET_UNPRICED_MODEL_POLICY`); qualquer outro valor é `warn`. */
export function getUnpricedModelPolicy(
  value: string | undefined = process.env.BUDGET_UNPRICED_MODEL_POLICY,
): UnpricedModelPolicy {
  return value?.trim().toLowerCase() === 'block' ? 'block' : 'warn';
}

/** Modelos já avisados neste processo, para não repetir o aviso a cada mensagem. */
const unpricedWarned = new Set<string>();

/** Só para testes. */
export function _resetUnpricedWarnings(): void {
  unpricedWarned.clear();
}

/**
 * `true` quando o modelo deve ser barrado por não ter preço confiável.
 *
 * `table-generic` conta como sem preço de propósito: é exatamente o modo de
 * falha do `claude-opus-5` — casou `claude-` e foi cobrado ~10× abaixo, sem
 * erro nenhum. Só a LiteLLM ou a chave EXATA do modelo na tabela valem.
 */
function isUnpricedBlocked(
  model: string | undefined,
  budget: BudgetResolution | undefined,
  deps: CheckBalanceDeps,
): boolean {
  if (!model || !deps.getPriceSource || budget?.unlimited === true) {
    return false;
  }
  const source = deps.getPriceSource(model);
  if (source !== 'table-generic' && source !== 'none') {
    return false;
  }
  const policy = deps.unpricedModelPolicy ?? 'warn';
  if (!unpricedWarned.has(model)) {
    unpricedWarned.add(model);
    logger.warn(
      `[PricingReview] modelo "${model}" sem preço confiável (${source}): a LiteLLM não o ` +
        `precifica e a tabela do código não tem a chave exata. Política: ${policy}. ` +
        'Declare input_cost_per_token/output_cost_per_token no model_list da LiteLLM.',
    );
  }
  return policy === 'block';
}

/**
 * Credits held for an admitted request until its usage has been recorded. The reservation is
 * renewed every half TTL until released, so only a reservation whose process stopped expires.
 */
export interface BalanceReservation {
  /** Idempotent; stops renewal. A failed release is logged and left to expire. */
  release: () => Promise<void>;
}

/** The balance reservations admitted during one turn. */
export interface BalanceReservations {
  /** Tracks an admission that may still be pending; returns the same promise. */
  track: <T extends BalanceReservation | undefined>(admission: Promise<T>) => Promise<T>;
  /** Keeps the turn's reservations held until `work` settles, such as a run continuing in the background. */
  holdUntil: (work: Promise<unknown>) => void;
  /**
   * Releases every tracked reservation, first waiting for admissions still pending so a
   * reservation that settles after its turn failed is released too, and for work passed to
   * `holdUntil`. Failed admissions hold nothing.
   */
  release: () => Promise<void>;
}

const noReservation = (): undefined => undefined;

/** Admissão que não segura crédito nenhum (usuário ilimitado). */
const unheldReservation: BalanceReservation = { release: () => Promise.resolve() };

export function createBalanceReservations(): BalanceReservations {
  let admissions: Promise<BalanceReservation | undefined>[] = [];
  return {
    track: (admission) => {
      admissions.push(admission.catch(() => undefined));
      return admission;
    },
    holdUntil: (work) => {
      admissions.push(work.then(noReservation, noReservation));
    },
    release: async () => {
      const pending = admissions;
      admissions = [];
      const reservations = await Promise.all(pending);
      await Promise.all(reservations.map((reservation) => reservation?.release()));
    },
  };
}

/** Runs one turn and releases whatever balance reservations it admitted once it settles. */
export async function withBalanceReservations<T>(
  run: (reservations: BalanceReservations) => Promise<T>,
): Promise<T> {
  const reservations = createBalanceReservations();
  try {
    return await run(reservations);
  } finally {
    await reservations.release();
  }
}

/** Node clamps a timer delay above a signed 32-bit millisecond count to 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Keeps an admitted reservation alive until it is released: renews it at half of its stored
 * expiry, measured from the expiry rather than from when the write that stored it settled, so a
 * slow admission or renewal write cannot let the hold expire before the next renewal. A failed
 * renewal retries well within the remaining half so a transient failure does not let it expire.
 */
function holdReservation(
  {
    user,
    reservationId,
    amount,
    ttlMs,
    expiresAt,
  }: { user: string; reservationId: string; amount: number; ttlMs: number; expiresAt: Date },
  deps: Pick<CheckBalanceDeps, 'renewBalanceReservation' | 'releaseBalanceReservation'>,
): BalanceReservation {
  const retryEveryMs = Math.min(ttlMs / 20, 5_000);
  let timer: NodeJS.Timeout | undefined;
  let released: Promise<void> | undefined;

  const schedule = (delayMs: number) => {
    timer = setTimeout(renew, Math.min(delayMs, MAX_TIMER_DELAY_MS));
    timer.unref();
  };

  const scheduleFrom = (storedExpiry: Date) =>
    schedule(Math.max(0, storedExpiry.getTime() - ttlMs / 2 - Date.now()));

  function renew() {
    const renewedExpiry = new Date(Date.now() + ttlMs);
    deps.renewBalanceReservation({ user, reservationId, expiresAt: renewedExpiry }).then(
      () => (released ? undefined : scheduleFrom(renewedExpiry)),
      (error) => {
        logger.error('[Balance.check] Failed to renew balance reservation', { user, error });
        if (!released) {
          schedule(retryEveryMs);
        }
      },
    );
  }

  if (amount > 0) {
    scheduleFrom(expiresAt);
  }

  return {
    release: () => {
      clearTimeout(timer);
      released ??= deps
        .releaseBalanceReservation({ user, reservationId, amount })
        .catch((error) => {
          logger.error('[Balance.check] Failed to release balance reservation', { user, error });
        });
      return released;
    },
  };
}

let warnedInvalidReservationTtl = false;

function getReservationTtlMs(config?: BalanceConfig): number {
  const ttl = config?.reservationTtlMs;
  if (ttl == null) {
    return DEFAULT_BALANCE_RESERVATION_TTL_MS;
  }
  const valid = Number.isFinite(ttl) && ttl > 0;
  const effective = valid
    ? Math.max(ttl, MIN_BALANCE_RESERVATION_TTL_MS)
    : DEFAULT_BALANCE_RESERVATION_TTL_MS;
  if (effective !== ttl && !warnedInvalidReservationTtl) {
    warnedInvalidReservationTtl = true;
    logger.warn('[Balance.check] Adjusting balance.reservationTtlMs', {
      reservationTtlMs: ttl,
      effectiveMs: effective,
      minimumMs: MIN_BALANCE_RESERVATION_TTL_MS,
    });
  }
  return effective;
}

function buildInitialBalance(user: string, config?: BalanceConfig): IBalanceUpdate | undefined {
  if (config?.startBalance == null) {
    return undefined;
  }
  /* `initialTokenCredits` (AI Hub): base com que a sincronização de orçamento
   * preserva o gasto se a primeira materialização perder a corrida de criação. */
  const fields: IBalanceUpdate = {
    user,
    tokenCredits: config.startBalance,
    initialTokenCredits: config.startBalance,
  };
  if (
    config.autoRefillEnabled &&
    config.refillIntervalValue != null &&
    config.refillIntervalUnit != null &&
    config.refillAmount != null
  ) {
    fields.autoRefillEnabled = config.autoRefillEnabled;
    fields.refillIntervalValue = config.refillIntervalValue;
    fields.refillIntervalUnit = config.refillIntervalUnit;
    fields.refillAmount = config.refillAmount;
    fields.lastRefill = new Date();
  }
  return fields;
}

/**
 * Admits a request against the user's balance and holds its token cost until the returned
 * reservation is released, so concurrent requests are admitted only against credits that no
 * other in-flight request holds. A missing balance record is created from `startBalance`.
 * Throws with the balance info if the credits are insufficient.
 *
 * AI Hub: o orçamento é sincronizado antes da reserva; quem tem liberação
 * explícita (`unlimited`) não é julgado pelo saldo nem reserva nada; a reserva é o
 * prompt MAIS a resposta mínima (D13); e o modelo sem preço confiável é barrado
 * depois do saldo (a reserva é devolvida).
 */
export async function checkBalance(
  { req, res, txData }: { req: ServerRequest; res: Response; txData: TxData },
  deps: CheckBalanceDeps,
): Promise<BalanceReservation> {
  const { user, model, endpoint, valueKey, tokenType, amount, endpointTokenConfig } = txData;
  /* `inputTokenCount`: o débito escolhe a faixa de preço (acima de 200k tokens,
   * por exemplo) pelo tamanho do prompt; a pré-checagem tem que usar a mesma. */
  const multiplier = deps.getMultiplier({
    valueKey,
    tokenType,
    model,
    endpoint,
    endpointTokenConfig,
    inputTokenCount: amount,
  });
  const tokenCost = amount * multiplier;
  /* Mesmo preço de saída do débito: é com ele que a resposta vai ser cobrada. */
  const completionRate = Math.abs(
    deps.getMultiplier({
      tokenType: 'completion',
      model,
      endpoint,
      endpointTokenConfig,
      inputTokenCount: amount,
    }),
  );
  const minOutput = txData.minOutputTokens ?? 0;
  const reserve = minOutput > 0 ? minOutput * completionRate : 0;
  /* D13: o envio só passa se o saldo pagar o prompt E uma resposta mínima. Sem a
   * reserva, passava quem não pagava resposta nenhuma — e o saldo ia a zero com
   * o excesso de graça. É também o que fica reservado enquanto o pedido roda:
   * pedidos simultâneos só são admitidos contra o que os outros não seguram. */
  const required = tokenCost + reserve;

  let budget: BudgetResolution | undefined;
  if (deps.syncBudget) {
    try {
      budget = (await deps.syncBudget()) || undefined;
    } catch (error) {
      /* Falha de sincronização não pode barrar quem já tem saldo: seria trocar
       * um problema de infraestrutura por um bloqueio ao usuário. */
      logger.warn(
        '[Balance.check] falha ao sincronizar orçamento; seguindo com o saldo atual',
        error,
      );
    }
  }

  const allow = (balance: number): void =>
    deps.onAllowed?.({
      balance,
      tokenCost,
      promptTokens: amount,
      budget,
      unlimited: budget?.unlimited === true,
      promptRate: multiplier,
      completionRate,
    });

  /* Liberação explícita não consulta saldo nem reserva. `unlimited` significa
   * AUSÊNCIA de teto, e quem não tem teto não pode ser julgado pelo valor
   * materializado.
   *
   * ⚠️ Sem isto a liberação não libera nada. O caminho fail-closed materializa
   * `tokenCredits: 0` para quem está sem política; conceder `unlimited` depois
   * NÃO reescreve esse valor, porque `syncUserBudget` retorna cedo e não grava
   * para usuário liberado. O zero velho permanece e continuaria bloqueando — e a
   * mensagem que o usuário veria é a genérica, porque `limitUsd === null` suprime
   * o marcador de `budgetMode`. Desbloquear alguém é a única razão de existir do
   * `unlimited`. O débito no fim do turno continua normal. */
  if (budget?.unlimited === true) {
    allow(Number.POSITIVE_INFINITY);
    return unheldReservation;
  }

  const reservationId = randomUUID();
  const ttlMs = getReservationTtlMs(deps.balanceConfig);

  logger.debug('[Balance.check] Reserving token cost', {
    user,
    model,
    endpoint,
    valueKey,
    tokenType,
    amount,
    multiplier,
    tokenCost,
    reserve,
    endpointTokenConfig: !!endpointTokenConfig,
  });

  const expiresAt = new Date(Date.now() + ttlMs);
  const result = await deps.reserveBalance({
    user,
    reservationId,
    amount: required,
    expiresAt,
    initialBalance: buildInitialBalance(user, deps.balanceConfig),
  });

  if (result?.reserved) {
    const reservation = holdReservation(
      { user, reservationId, amount: required, ttlMs, expiresAt },
      deps,
    );
    try {
      /* Só depois do saldo: a quem não pode gastar, a mensagem útil é a do limite.
       * Não é violação — o usuário não fez nada de errado; falta um cadastro. */
      if (isUnpricedBlocked(model, budget, deps)) {
        throw new Error(JSON.stringify({ type: ErrorTypes.UNPRICED_MODEL }));
      }
      allow(result.balance);
    } catch (error) {
      /* Quem recebe o erro não recebe a reserva: ela é devolvida aqui, senão a
       * renovação a manteria presa enquanto o processo vivesse. */
      await reservation.release();
      throw error;
    }
    return reservation;
  }

  if (!result) {
    logger.debug('[Balance.check] No balance record found for user', { user });
  }

  /* Nunca abaixo de zero: o saldo disponível fica negativo quando as reservas
   * passam do extrato, ou quando um teto reduzido deixou o extrato negativo. */
  const balance = Math.max(0, result?.balance ?? 0);
  const errorMessage = buildTokenBalancePayload({
    balance,
    tokenCost,
    promptTokens: amount,
    budget,
    generations: txData.generations,
  });
  /* Cada envio é julgado pelo custo DELE. Numa conversa longa, o histórico e os
   * anexos entram no prompt de cada envio: esta pode não caber enquanto a mesma
   * mensagem, num chat novo, ainda cabe no mesmo saldo. Dizer "atingiu o limite"
   * a quem ainda tem saldo seria mentira; o cliente orienta a abrir um chat novo.
   * Só quando o chat novo de fato cabe — nunca a quem já está num chat novo. */
  if (reserve > 0 && fitsInNewChat(txData, deps, balance)) {
    errorMessage.blockReason = 'conversation_too_long';
  }

  await deps.logViolation(req, res, ViolationTypes.TOKEN_BALANCE, errorMessage, 0);
  throw new Error(JSON.stringify(errorMessage));
}

/**
 * A mesma mensagem, sem o histórico, caberia no saldo? Mesmo cálculo da
 * pré-checagem — prompt mais a resposta mínima —, com a faixa de preço do
 * tamanho do chat novo.
 */
function fitsInNewChat(txData: TxData, deps: CheckBalanceDeps, balance: number): boolean {
  const tokens = txData.newChatPromptTokens;
  if (typeof tokens !== 'number' || !(tokens > 0) || !(tokens < txData.amount)) {
    return false;
  }
  const { model, endpoint, endpointTokenConfig, valueKey } = txData;
  const rate = (tokenType: string) =>
    Math.abs(
      deps.getMultiplier({
        valueKey,
        tokenType,
        model,
        endpoint,
        endpointTokenConfig,
        inputTokenCount: tokens,
      }),
    );
  const cost =
    tokens * rate(txData.tokenType ?? 'prompt') +
    (txData.minOutputTokens ?? 0) * rate('completion');
  return Number.isFinite(cost) && balance >= cost;
}

/**
 * Payload do bloqueio por saldo (`token_balance`), o mesmo na pré-checagem e na
 * trava durante o agente — o cliente renderiza os dois pela mesma mensagem.
 */
export function buildTokenBalancePayload({
  balance,
  tokenCost,
  promptTokens,
  budget,
  generations,
}: {
  balance: number;
  tokenCost: number;
  promptTokens: number;
  budget?: BudgetResolution;
  generations?: unknown[];
}): Record<string, unknown> {
  const errorMessage: Record<string, unknown> = {
    type: ViolationTypes.TOKEN_BALANCE,
    balance,
    tokenCost,
    promptTokens,
  };

  /**
   * Marcador de modo orçamento.
   *
   * `budgetMode` é o que separa os DOIS caminhos de renderização no cliente:
   * com ele, o usuário vê "você atingiu seu limite mensal de US$ X, renova em
   * <data>"; sem ele, o deploy continua vendo a mensagem nativa do Balance do
   * upstream (saldo/custo em tokenCredits). Deploys que nunca adotaram
   * orçamento não têm política, `syncBudget` devolve `limitUsd: null` e o
   * marcador não é emitido — nada muda para eles.
   *
   * `limitUsd === null` significa ILIMITADO, jamais zero: um usuário sem teto
   * em nenhum nível da cascata não está em modo orçamento e não pode ser
   * descrito como "estourou o limite". Um teto de 0 (número), por outro lado,
   * é modo orçamento legítimo — é o caso de quem ainda não recebeu verba — e
   * precisa do marcador para receber a mensagem certa.
   */
  if (budget && budget.limitUsd !== null) {
    errorMessage.budgetMode = true;
    errorMessage.periodLimitUsd = budget.limitUsd;
    errorMessage.renewsAt = nextPeriodStart(new Date(), budget.timezone).toISOString();
    errorMessage.timezone = budget.timezone;
    /**
     * Gasto do período, em USD, para a mensagem poder dizer QUANTO do teto foi
     * consumido.
     *
     * Vai como valor absoluto, não como percentual já calculado: o
     * arredondamento honesto (nunca subir 99,6% para 100%) mora numa função
     * só no cliente, compartilhada com a faixa de aviso. Dois lugares
     * arredondando dariam dois números para o mesmo gasto.
     *
     * Nunca negativo: um `Balance` legado com saldo acima do teto viraria
     * "usou -US$ 3,00".
     *
     * Nota de honestidade: o bloqueio NÃO significa 100% consumido. O
     * `checkBalance` barra quando o saldo disponível não cobre o custo ESTIMADO
     * desta mensagem — alguém em 97% com um prompt grande é bloqueado igual. Por
     * isso o percentual é medido, não presumido. O saldo disponível já desconta
     * o que outros pedidos em andamento reservaram: esse crédito está
     * comprometido.
     */
    errorMessage.usedUsd = Math.max(
      0,
      (usdToTokenCredits(budget.limitUsd) - balance) / USD_TO_TOKEN_CREDITS,
    );
  }

  if (generations && generations.length > 0) {
    errorMessage.generations = generations;
  }

  return errorMessage;
}

/**
 * Estado da trava durante o agente (D7 + D13), preenchido quando a pré-checagem
 * libera a mensagem.
 */
export interface BudgetRunGuard {
  /**
   * Saldo disponível no início da mensagem, em créditos: o extrato menos o que
   * outros pedidos em andamento reservavam na admissão.
   */
  startBalance: number;
  /** Custo do prompt inicial, em créditos — o que CADA chamada reenvia, no mínimo. */
  promptCost: number;
  promptTokens: number;
  /** Créditos por token de prompt; ausente = `promptCost ÷ promptTokens`. */
  promptRate?: number;
  /** Créditos por token de saída; ausente = saída não entra na conta. */
  completionRate?: number;
  /** D13: a próxima chamada precisa pagar ao menos esta resposta, senão o run para. */
  minOutputTokens?: number;
  /** D13: máximo de saída do modelo (catálogo), quando conhecido. */
  modelMaxOutput?: number;
  budget?: BudgetResolution;
  /** Chamadas ao modelo já concluídas nesta mensagem. */
  calls?: number;
  /** Limite INFERIOR do que já foi gasto nesta mensagem, em créditos. */
  spent?: number;
  /** Tokens de saída já gerados nesta mensagem. */
  outputTokens?: number;
}

export interface RunGuardDecision {
  /** Payload `token_balance` (JSON) quando o run tem que parar agora; senão `null`. */
  stop: string | null;
  /** D13: `max_tokens` para a PRÓXIMA chamada, quando o saldo não paga a mais longa. */
  nextMaxTokens?: number;
  /** O `nextMaxTokens` é o que o saldo paga (e não o valor seguro do modelo sem máximo). */
  nextCapBudgetBound?: boolean;
  /**
   * Custo do prompt da próxima chamada SEM o resultado das ferramentas que esta
   * pediu — base de `checkBudgetAfterTools`, quando o resultado chegar.
   */
  nextPromptCost?: number;
}

/** Payload do bloqueio quando a trava interrompe o run. */
function runStopPayload(guard: BudgetRunGuard): string {
  /* `balance` é o saldo disponível na admissão da mensagem, não o estimado depois
   * das chamadas: com 0 aqui, o cliente diria "utilizou 100% do limite", e o
   * extrato não confirmaria — duas telas com números diferentes. O cliente usa
   * `runStopped` para dizer o que de fato aconteceu. */
  return JSON.stringify({
    ...buildTokenBalancePayload({
      balance: guard.startBalance,
      tokenCost: guard.promptCost,
      promptTokens: guard.promptTokens,
      budget: guard.budget,
    }),
    runStopped: true,
    modelCalls: guard.calls,
  });
}

/**
 * Decide a próxima chamada a partir do que resta: para o run se nem o prompt
 * dela mais a resposta mínima cabem; senão devolve o teto de resposta dela.
 */
function decideNextCall(
  guard: BudgetRunGuard,
  {
    start,
    nextPromptCost,
    completionRate,
  }: { start: number; nextPromptCost: number; completionRate: number },
): RunGuardDecision {
  const spent = guard.spent ?? 0;
  const available = start - spent - nextPromptCost;
  const minOutputCost = (guard.minOutputTokens ?? 0) * completionRate;
  if (available < minOutputCost || spent >= start) {
    return { stop: runStopPayload(guard) };
  }
  if (!guard.minOutputTokens || !(completionRate > 0)) {
    return { stop: null, nextPromptCost };
  }
  const plan = planOutputTokenCap({
    balance: start - spent,
    promptCost: nextPromptCost,
    completionRate,
    modelMaxOutput: guard.modelMaxOutput,
  });
  return plan.maxTokens === undefined
    ? { stop: null, nextPromptCost }
    : {
        stop: null,
        nextPromptCost,
        nextMaxTokens: plan.maxTokens,
        nextCapBudgetBound: plan.budgetBound,
      };
}

function guardRates(guard: BudgetRunGuard): { promptRate: number; completionRate: number } {
  return {
    promptRate: guard.promptRate ?? guard.promptCost / Math.max(1, guard.promptTokens),
    completionRate: guard.completionRate ?? 0,
  };
}

/**
 * Conta uma chamada ao modelo e decide se a próxima pode acontecer — e com quanto.
 *
 * O que já foi gasto é estimado por baixo: cada chamada reenvia o prompt inicial
 * mais tudo o que o run já produziu (respostas e resultados de ferramenta), e
 * paga a própria saída. O resultado da ferramenta que ESTA chamada pediu só
 * existe depois — entra na conta da chamada seguinte. Por isso é um limite
 * INFERIOR honesto.
 *
 * Regra do dono: a próxima chamada só acontece se couber no que resta. Se nem o
 * prompt dela mais a resposta mínima cabem, o run para agora; se cabem, ela vai
 * com `max_tokens` limitado ao que resta.
 *
 * Só decide quando o run ia CONTINUAR (`willContinue`, a resposta pediu
 * ferramenta): a última resposta já foi gerada e paga, e cortá-la não
 * economizaria nada.
 */
export function checkBudgetRunGuard(
  guard: BudgetRunGuard | undefined | null,
  {
    willContinue,
    outputTokens = 0,
    contextTokens,
  }: {
    willContinue: boolean;
    /** Tokens que o modelo escreveu nesta chamada. */
    outputTokens?: number;
    /**
     * Tokens que o run já tinha produzido ANTES desta chamada (respostas e
     * resultados de ferramenta) — o que ela reenviou além do prompt inicial.
     * Ausente = só as saídas somadas aqui, sem os resultados de ferramenta.
     */
    contextTokens?: number;
  },
): RunGuardDecision {
  if (!guard || !(guard.promptCost > 0) || !Number.isFinite(guard.startBalance)) {
    return { stop: null };
  }
  const { promptRate, completionRate } = guardRates(guard);
  const output = Math.max(0, outputTokens);
  const context = Math.max(0, contextTokens ?? guard.outputTokens ?? 0);

  guard.calls = (guard.calls ?? 0) + 1;
  guard.spent =
    (guard.spent ?? 0) + guard.promptCost + context * promptRate + output * completionRate;
  guard.outputTokens = (guard.outputTokens ?? 0) + output;

  if (!willContinue) {
    return { stop: null };
  }

  return decideNextCall(guard, {
    start: guard.startBalance,
    nextPromptCost: guard.promptCost + (context + output) * promptRate,
    completionRate,
  });
}

/**
 * Refaz a decisão da trava quando as ferramentas pedidas pela última chamada
 * devolvem o resultado, ANTES da chamada seguinte — que vai reenviá-lo inteiro.
 * `checkBudgetRunGuard` decide sem ele (ainda não existe); sem este segundo
 * passo, uma busca grande entrava de graça no prompt da chamada seguinte e ela
 * podia passar do saldo.
 *
 * `currentBalance` é o saldo do extrato AGORA: pega o que foi debitado durante o
 * run (imagem gerada, outra aba do mesmo usuário). Vale o menor entre ele e o
 * saldo do início — as chamadas de texto deste run só são debitadas no fim.
 */
export function checkBudgetAfterTools(
  guard: BudgetRunGuard | undefined | null,
  {
    nextPromptCost,
    resultTokens = 0,
    currentBalance,
  }: {
    /** `RunGuardDecision.nextPromptCost` da decisão do fim da chamada que pediu as ferramentas. */
    nextPromptCost: number;
    /** Tokens do resultado das ferramentas. */
    resultTokens?: number;
    currentBalance?: number | null;
  },
): RunGuardDecision {
  if (
    !guard ||
    !(guard.promptCost > 0) ||
    !Number.isFinite(guard.startBalance) ||
    !Number.isFinite(nextPromptCost)
  ) {
    return { stop: null };
  }
  const { promptRate, completionRate } = guardRates(guard);
  const start =
    typeof currentBalance === 'number' && Number.isFinite(currentBalance)
      ? Math.min(guard.startBalance, currentBalance)
      : guard.startBalance;
  return decideNextCall(guard, {
    start,
    nextPromptCost: nextPromptCost + Math.max(0, resultTokens) * promptRate,
    completionRate,
  });
}

/** `BUDGET_AGENT_RUN_GUARD=off` desliga a trava do agente (interruptor de operação). */
export function isAgentRunGuardEnabled(
  value: string | undefined = process.env.BUDGET_AGENT_RUN_GUARD,
): boolean {
  return value?.trim().toLowerCase() !== 'off';
}
