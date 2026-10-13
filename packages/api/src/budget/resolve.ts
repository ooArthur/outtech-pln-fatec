/** 1000 tokenCredits = 1 mill = US$ 0,001 — logo US$ 1 = 1.000.000 tokenCredits. */
export const USD_TO_TOKEN_CREDITS = 1_000_000;

export function usdToTokenCredits(usd: number): number {
  return Math.round(usd * USD_TO_TOKEN_CREDITS);
}

export interface BudgetPolicyLike {
  scope: 'global' | 'tenant' | 'user' | 'group';
  monthlyLimitUsd: number;
  warnThresholdPct: number;
  timezone: string;
  enabled: boolean;
  /** Liberação explícita de teto (Opção B). Usuário e grupo por ora. Quando
   * `true`, o teto é ignorado e o usuário nunca é bloqueado. */
  unlimited?: boolean;
}

export interface BudgetResolution {
  /** `null` = ilimitado, e SÓ quando `unlimited === true`. Sem política em
   * nenhum nível NÃO é mais `null` (ilimitado): é `0` (bloqueado) — ver abaixo. */
  limitUsd: number | null;
  /** `true` = liberação explícita, sem teto: o único caminho para não bloquear
   * sem crédito. Padrão `false`. */
  unlimited: boolean;
  warnThresholdPct: number;
  timezone: string;
  source: 'user' | 'group' | 'tenant' | 'global' | 'none';
}

const DEFAULT_WARN_PCT = 80;
const DEFAULT_TIMEZONE = 'America/Sao_Paulo';

/**
 * Cascata: política do usuário → do grupo → da empresa → global → sem política.
 *
 * Uma política desabilitada é tratada como inexistente e a busca continua no
 * nível seguinte — desligar a global não pode desligar o teto de quem tem
 * política própria, e vice-versa.
 *
 * Uma política com `unlimited: true` (usuário ou grupo) resolve como ILIMITADO
 * explícito: `limitUsd: null, unlimited: true`. É o ÚNICO jeito de um usuário
 * não ter teto.
 *
 * The group level sits between user and tenant. This ordering is intentional
 * and product-confirmed: an individual policy always wins, even when the group
 * policy is `unlimited` or otherwise more generous. When a user belongs to
 * multiple groups, the caller resolves the most generous group policy first
 * (see `findBudgetPolicies`), so this cascade receives at most one group policy.
 *
 * Falha FECHADA: sem política em nenhum nível, o teto efetivo é `0` (bloqueado).
 */
export function resolveBudget(policies: {
  user?: BudgetPolicyLike | null;
  group?: BudgetPolicyLike | null;
  tenant?: BudgetPolicyLike | null;
  global?: BudgetPolicyLike | null;
}): BudgetResolution {
  const ordered: Array<[BudgetResolution['source'], BudgetPolicyLike | null | undefined]> = [
    ['user', policies.user],
    ['group', policies.group],
    ['tenant', policies.tenant],
    ['global', policies.global],
  ];

  for (const [source, policy] of ordered) {
    if (policy && policy.enabled) {
      if (policy.unlimited) {
        return {
          limitUsd: null,
          unlimited: true,
          warnThresholdPct: policy.warnThresholdPct,
          timezone: policy.timezone,
          source,
        };
      }
      return {
        limitUsd: policy.monthlyLimitUsd,
        unlimited: false,
        warnThresholdPct: policy.warnThresholdPct,
        timezone: policy.timezone,
        source,
      };
    }
  }

  /* Sem política em nenhum nível: bloqueado (teto efetivo 0), NÃO ilimitado.
   * `unlimited: false` garante que nenhum consumidor confunda esta ausência com
   * a liberação explícita. */
  return {
    limitUsd: 0,
    unlimited: false,
    warnThresholdPct: DEFAULT_WARN_PCT,
    timezone: DEFAULT_TIMEZONE,
    source: 'none',
  };
}
