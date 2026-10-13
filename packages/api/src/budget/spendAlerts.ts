/**
 * Alerta de consumo fora do normal (D10).
 *
 * Existe porque nada avisou os US$ 129 de setembro: o gasto só apareceu na
 * fatura. Aqui a regra é pura; o job horário (só no líder) lê o gasto das
 * últimas 24 h, chama esta função e grava o alerta no Audit Log da empresa do
 * usuário.
 */

/** Fração do teto mensal gasta em 24 h que já é anormal. */
export const SPEND_ALERT_CAP_SHARE = 0.5;
/** Gasto absoluto em 24 h que merece atenção, com ou sem teto (inclui ilimitados). */
export const SPEND_ALERT_ABSOLUTE_USD = 10;

export interface SpendSample {
  user: string;
  /** Gasto das últimas 24 h, em USD (custo real quando reconciliado). */
  spendUsd: number;
  /** Teto mensal materializado, em USD. `null`/ausente = sem teto conhecido. */
  periodLimitUsd?: number | null;
  /** Usuário liberado (sem teto): só a regra absoluta vale. */
  unlimited?: boolean;
}

export type SpendAlertRule = 'cap_share' | 'absolute';

export interface SpendAlert {
  user: string;
  spendUsd: number;
  periodLimitUsd?: number;
  rule: SpendAlertRule;
}

export interface SpendAlertThresholds {
  capShare?: number;
  absoluteUsd?: number;
}

/** No máximo um alerta por usuário; a regra do teto tem precedência na descrição. */
export function evaluateSpendAlerts(
  samples: SpendSample[],
  thresholds: SpendAlertThresholds = {},
): SpendAlert[] {
  const capShare = thresholds.capShare ?? SPEND_ALERT_CAP_SHARE;
  const absoluteUsd = thresholds.absoluteUsd ?? SPEND_ALERT_ABSOLUTE_USD;
  const alerts: SpendAlert[] = [];

  for (const sample of samples) {
    if (!(sample.spendUsd > 0)) {
      continue;
    }
    const cap = sample.periodLimitUsd;
    /* Teto zero não entra na regra proporcional: é "sem verba", e metade de zero
     * transformaria qualquer centavo em alerta. A regra absoluta ainda vale. */
    const hasCap = !sample.unlimited && typeof cap === 'number' && cap > 0;
    if (hasCap && sample.spendUsd > capShare * (cap as number)) {
      alerts.push({
        user: sample.user,
        spendUsd: sample.spendUsd,
        periodLimitUsd: cap as number,
        rule: 'cap_share',
      });
      continue;
    }
    if (sample.spendUsd > absoluteUsd) {
      alerts.push({
        user: sample.user,
        spendUsd: sample.spendUsd,
        ...(hasCap ? { periodLimitUsd: cap as number } : {}),
        rule: 'absolute',
      });
    }
  }

  return alerts;
}
