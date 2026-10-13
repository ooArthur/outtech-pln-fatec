import { resolveBudget, usdToTokenCredits } from './resolve';
import type { BudgetPolicyLike, BudgetResolution } from './resolve';

export interface BudgetSyncDeps {
  findPolicies: (
    userId: string,
    tenantId?: string | null,
  ) => Promise<{
    user?: BudgetPolicyLike | null;
    tenant?: BudgetPolicyLike | null;
    global?: BudgetPolicyLike | null;
  }>;
  findBalance: (userId: string) => Promise<{
    tokenCredits: number;
    periodLimit?: number;
    lastPeriodReset?: Date;
    wasUnlimited?: boolean;
  } | null>;
  /**
   * `upsertBalanceFields` do `@librechat/data-schemas`. O 3º parâmetro são os
   * campos só de criação (`insertOnly`, do upstream), que a sincronização não usa:
   * o que ela grava na criação já é o teto inteiro. O 4º é o controle de
   * concorrência — criação esperada ou troca condicional sobre o saldo observado.
   */
  upsertBalance: (
    userId: string,
    fields: {
      tokenCredits?: number;
      periodLimit?: number;
      lastPeriodReset?: Date;
      wasUnlimited?: boolean;
    },
    insertOnly?: undefined,
    concurrency?:
      | { expectedMissing: true; tenantId?: string | null }
      | {
          expectedMissing?: false;
          expectedTokenCredits: number;
          tokenCreditsDelta: number;
          expectedPeriodLimit?: number;
          expectedLastPeriodReset?: Date;
          expectedWasUnlimited?: boolean;
        },
  ) => Promise<unknown>;
}

const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();

function localPartsFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = dateTimeFormatCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      /* `hourCycle: 'h23'`, não `hour12: false`: com `hour12: false` o ICU do
       * Node resolve para o ciclo h24, que formata a meia-noite local como
       * "hora 24 do dia anterior" em vez de "hora 0 do dia corrente". Como
       * `localParts` alimenta `Date.UTC` com esses números crus, isso desloca
       * todo cálculo de início de período em um dia inteiro. */
      hourCycle: 'h23',
    });
    dateTimeFormatCache.set(timezone, formatter);
  }
  return formatter;
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function localParts(instant: Date, timezone: string): LocalParts {
  const parts = localPartsFormatter(timezone).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/**
 * Deslocamento (em ms) entre o horário local do fuso e UTC, vigente NO
 * INSTANTE dado — não em algum outro instante. `localTime = utcTime + offset`.
 */
function offsetAtInstant(instant: Date, timezone: string): number {
  const { year, month, day, hour, minute, second } = localParts(instant, timezone);
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  return asUtc - instant.getTime();
}

/**
 * Primeiro instante do mês corrente no fuso dado.
 *
 * O fuso é da política, não do servidor: sem isso o reset de um tenant
 * brasileiro cairia às 21h do dia 30, jogando três horas de gasto no mês errado.
 *
 * O deslocamento UTC usado é o vigente NO INÍCIO DO PERÍODO (dia 1º, meia-noite
 * local), não o vigente em `now`. Um fuso com horário de verão pode ter os dois
 * em lados opostos de uma virada de relógio dentro do mesmo mês — usar o
 * offset de `now` erraria o resultado em uma hora nesse caso. Isso não afeta
 * fusos sem DST (todo o Brasil desde 2019), mas `timezone` é campo
 * configurável por política, então a conta precisa valer para qualquer fuso.
 *
 * Sem tabela de offsets: o deslocamento é derivado a partir da formatação do
 * próprio Intl para o fuso, com uma segunda passada para corrigir o caso em
 * que a estimativa inicial (baseada no dia 1º tratado como se já fosse
 * UTC) cai do lado errado de uma virada de DST.
 */
export function periodStart(now: Date, timezone: string): Date {
  const { year, month } = localParts(now, timezone);

  // Chute inicial: trata "dia 1º, 00:00" como se já fosse um instante UTC.
  const naiveUtc = Date.UTC(year, month - 1, 1, 0, 0, 0);

  // Offset vigente perto do chute inicial — já é o offset certo na maioria
  // dos meses (aqueles sem virada de DST entre o dia 1º e o `now`).
  const firstPassOffset = offsetAtInstant(new Date(naiveUtc), timezone);
  const candidate = naiveUtc - firstPassOffset;

  // Segunda passada: confirma o offset já usando o candidato corrigido. Se o
  // offset perto do dia 1º real for diferente do estimado, este passo corrige
  // o resultado; se for igual, é um no-op.
  //
  // A divergência entre as duas passadas não vem só de virada de DST: ela
  // também aparecia todo mês, em qualquer fuso, enquanto o formatter usava
  // `hour12: false` (ciclo h24) e reportava a meia-noite local como hora 24 do
  // dia anterior — `offsetAtInstant` então devolvia um valor 24h fora, e este
  // ramo "corrigia" para a data errada. Com `hourCycle: 'h23'` no formatter, a
  // segunda passada volta a ser o que o nome sugere: uma salvaguarda para os
  // meses com virada de relógio entre o dia 1º e `now`.
  const secondPassOffset = offsetAtInstant(new Date(candidate), timezone);
  if (secondPassOffset === firstPassOffset) {
    return new Date(candidate);
  }
  return new Date(naiveUtc - secondPassOffset);
}

/**
 * Materializa o teto do usuário e faz o rollover mensal. Idempotente: chamável
 * de vários lugares no mesmo request sem efeito duplicado.
 *
 * Sem cron de propósito — o reset acontece na primeira requisição do usuário no
 * mês, e quem não usa não precisa de reset porque não gasta. Isso elimina tanto
 * "o job não rodou" quanto "o job rodou duas vezes".
 */
export async function syncUserBudget(
  deps: BudgetSyncDeps,
  params: { userId: string; tenantId?: string | null; now: Date },
): Promise<BudgetResolution> {
  const policies = await deps.findPolicies(params.userId, params.tenantId);
  const resolution = resolveBudget(policies);
  const balance = await deps.findBalance(params.userId);
  const missingBalanceConcurrency = {
    expectedMissing: true as const,
    ...(params.tenantId != null ? { tenantId: params.tenantId } : {}),
  };

  /* Explicit unlimited access must not materialize a numeric cap. Persist only
   * the transition marker so a later revocation can restore a fresh full cap
   * instead of applying a delta against stale pre-unlimited spending. */
  if (resolution.unlimited) {
    if (!balance?.wasUnlimited) {
      await deps.upsertBalance(
        params.userId,
        { wasUnlimited: true },
        undefined,
        balance ? undefined : missingBalanceConcurrency,
      );
    }
    return resolution;
  }

  const limitCredits = usdToTokenCredits(resolution.limitUsd ?? 0);
  const start = periodStart(params.now, resolution.timezone);

  const needsFirstMaterialization = !balance;
  const needsUnlimitedRevocation = !!balance?.wasUnlimited;
  const needsRollover = !!balance && (!balance.lastPeriodReset || balance.lastPeriodReset < start);
  const limitChanged = !!balance && balance.periodLimit !== limitCredits;

  if (!needsFirstMaterialization && !needsUnlimitedRevocation && !needsRollover && !limitChanged) {
    return resolution;
  }

  let tokenCredits: number;
  if (needsFirstMaterialization || needsUnlimitedRevocation || needsRollover) {
    /* Replenish the full cap for first materialization, monthly rollover, or
     * unlimited revocation. Spending accumulated while unlimited is discarded
     * by product decision; only a truly concurrent debit is preserved by CAS. */
    tokenCredits = limitCredits;
  } else {
    /* Só o teto mudou, sem rollover: ajusta pela DIFERENÇA para preservar o que
     * já foi gasto no período. Repor o teto inteiro aqui (como o rascunho original
     * fazia) transformaria toda edição de política num reabastecimento grátis —
     * um admin poderia zerar o consumo de todo mundo só alternando o valor.
     *
     * O delta pode ser negativo (teto reduzido) e o resultado pode legitimamente
     * ficar negativo se o usuário já gastou mais que o novo teto — isso NÃO é
     * zerado aqui, porque zerar devolveria crédito a quem está estourado.
     *
     * `periodLimit` pode estar ausente num Balance legado (anterior a este
     * campo). Nesse caso, usa o próprio `tokenCredits` armazenado como teto
     * anterior: o delta zera e o resultado vira o teto novo inteiro — equivale
     * a uma materialização inicial, em vez de somar o teto novo a um saldo que
     * nunca foi rastreado por este sistema (o que seria um windfall). */
    const previousLimit = balance!.periodLimit ?? balance!.tokenCredits;
    tokenCredits = balance!.tokenCredits + (limitCredits - previousLimit);
  }

  await deps.upsertBalance(
    params.userId,
    {
      tokenCredits,
      periodLimit: limitCredits,
      lastPeriodReset:
        needsRollover || needsFirstMaterialization || needsUnlimitedRevocation
          ? start
          : balance?.lastPeriodReset,
      ...(needsUnlimitedRevocation ? { wasUnlimited: false } : {}),
    },
    undefined,
    balance
      ? {
          expectedTokenCredits: balance.tokenCredits,
          tokenCreditsDelta: tokenCredits - balance.tokenCredits,
          expectedPeriodLimit: balance.periodLimit,
          expectedLastPeriodReset: balance.lastPeriodReset,
          expectedWasUnlimited: balance.wasUnlimited,
        }
      : missingBalanceConcurrency,
  );

  return resolution;
}

/**
 * Primeiro instante do PRÓXIMO período — a data em que o teto do usuário é
 * reposto. É isso que a mensagem de bloqueio mostra ("renova em 1º de
 * setembro").
 *
 * Derivado de `periodStart`, nunca de aritmética de mês feita à mão: o começo
 * do mês corrente somado de 32 dias cai sempre DENTRO do mês seguinte
 * (fevereiro com 28 dias → dia 5; mês de 31 dias → dia 2), e `periodStart`
 * desse instante devolve o dia 1º do mês seguinte já corrigido pelo fuso da
 * política, incluindo virada de horário de verão. Somar "1 mês" no fuso do
 * servidor erraria o dia inteiro para quem está em outro fuso.
 */
export function nextPeriodStart(now: Date, timezone: string): Date {
  const start = periodStart(now, timezone);
  const insideNextMonth = new Date(start.getTime() + 32 * 24 * 60 * 60 * 1000);
  return periodStart(insideNextMonth, timezone);
}
