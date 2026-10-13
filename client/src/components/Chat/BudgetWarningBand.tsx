import React, { useCallback, useMemo, useState } from 'react';
import { X, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TBudgetState } from 'librechat-data-provider';
import { useGetStartupConfig, useGetUserBalance } from '~/data-provider';
import { formatUsdAmount, budgetUsagePct, formatUsagePct } from '~/utils/budget';
import { useAuthContext, useLocalize } from '~/hooks';

/** Onde a dispensa fica registrada. Um item só, sobrescrito. */
export const BUDGET_WARN_DISMISS_KEY = 'budgetWarningDismissed';

/**
 * Faixas de reaviso.
 *
 * A dispensa NÃO vale para o mês inteiro, e também não expira por tempo. Ela
 * vale **para a faixa de consumo em que foi dada, dentro do período corrente**.
 *
 * Duas razões, nas duas direções:
 *
 * - por tempo (ex.: "24 h") a faixa voltaria sozinha sem nada ter mudado, que é
 *   exatamente o comportamento que a torna ruído — e ruído dispensado por
 *   reflexo não avisa ninguém de nada;
 * - por período inteiro ("dispensou, some até o dia 1º") a pessoa que dispensa
 *   a 82% nunca mais é avisada, e descobre o problema batendo no bloqueio.
 *
 * Então: dispensou a 82%, silêncio até 90%; dispensou a 90%, silêncio até
 * 100%. Cada reaparecimento carrega informação nova. A chave inclui a data de
 * renovação, então o rollover mensal limpa a dispensa automaticamente, sem
 * job e sem data de validade.
 */
const REWARN_STEPS = [90, 100];

type Dismissal = { period: string; bucket: number };

function readDismissal(): Dismissal | null {
  try {
    const raw = localStorage.getItem(BUDGET_WARN_DISMISS_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (typeof parsed?.period === 'string' && typeof parsed?.bucket === 'number') {
      return parsed as Dismissal;
    }
  } catch {
    /* localStorage indisponível (modo privado, storage cheio) não pode
     * derrubar o compositor — no pior caso a faixa reaparece. */
  }
  return null;
}

/**
 * Faixa em que o consumo atual se encontra: o maior degrau já ultrapassado.
 * `null` quando ainda não chegou ao limiar configurado.
 */
export function currentBucket(pct: number, warnThresholdPct: number): number | null {
  const steps = Array.from(new Set([warnThresholdPct, ...REWARN_STEPS]))
    .filter((step) => step >= warnThresholdPct)
    .sort((a, b) => a - b);
  let bucket: number | null = null;
  for (const step of steps) {
    if (pct >= step) {
      bucket = step;
    }
  }
  return bucket;
}

/**
 * Aviso de consumo acima do compositor.
 *
 * NÃO aparece quando:
 * - não há orçamento (`budgetMode` falso, teto `null`): a pessoa é ilimitada e
 *   não há percentual a mostrar. Um teto `null` renderizado como `0` produziria
 *   "você usou 100% do seu limite de US$ 0,00" para quem não tem restrição
 *   nenhuma;
 * - o teto é `0`: a pessoa está bloqueada, não "chegando perto do limite".
 *   Avisar que ela usou "0% de US$ 0,00" seria a mesma frase sem sentido de
 *   outro ângulo — quem manda a mensagem certa nesse caso é o bloqueio no chat,
 *   e a aba Crédito explica o estado de forma permanente.
 */
function BudgetWarningBand() {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { isAuthenticated } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();
  const [dismissedAt, setDismissedAt] = useState<Dismissal | null>(() => readDismissal());

  const balanceQuery = useGetUserBalance({
    enabled: !!isAuthenticated && !!startupConfig?.balance?.enabled,
  });
  const budget: TBudgetState | undefined = balanceQuery.data?.budget;

  const pct = budgetUsagePct(budget);
  const warnThresholdPct = budget?.warnThresholdPct ?? 80;
  const bucket = useMemo(
    () => (pct === null ? null : currentBucket(pct, warnThresholdPct)),
    [pct, warnThresholdPct],
  );

  const period = budget?.renewsAt ?? '';

  const handleDismiss = useCallback(() => {
    if (bucket === null) {
      return;
    }
    const next = { period, bucket };
    setDismissedAt(next);
    try {
      localStorage.setItem(BUDGET_WARN_DISMISS_KEY, JSON.stringify(next));
    } catch {
      /* ver readDismissal */
    }
  }, [bucket, period]);

  if (pct === null || bucket === null || !budget) {
    return null;
  }

  const alreadyDismissed =
    dismissedAt !== null && dismissedAt.period === period && dismissedAt.bucket >= bucket;
  if (alreadyDismissed) {
    return null;
  }

  const display = startupConfig?.costTracking;
  const locale = i18n.language || 'pt-BR';
  const used = formatUsdAmount(budget.usedUsd ?? 0, display, locale);
  const limit = formatUsdAmount(budget.limitUsd ?? 0, display, locale);
  /**
   * O número EXIBIDO usa o arredondamento honesto (trunca abaixo de 100, só
   * crava "100" a partir de 100 de verdade); o `pct` inteiro acima continua
   * servindo só para escolher o degrau da faixa. Se a exibição usasse
   * `Math.round`, quem está em 99,6% leria "você já usou 100%" e concluiria
   * que está bloqueado enquanto ainda pode mandar mensagem.
   */
  const shownPct = formatUsagePct(budget.usedUsd, budget.limitUsd, locale) ?? String(pct);

  return (
    <div
      role="status"
      data-testid="budget-warning-band"
      className="mx-auto mb-2 flex w-full items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-text-primary md:max-w-3xl xl:max-w-4xl"
    >
      <TriangleAlert className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
      <span className="flex-1">
        {localize('com_ui_budget_warning', { 0: shownPct, 1: used, 2: limit })}
      </span>
      <button
        type="button"
        onClick={handleDismiss}
        aria-label={localize('com_ui_budget_warning_dismiss')}
        className="rounded p-1 text-text-secondary transition-colors hover:bg-amber-500/20 hover:text-text-primary"
      >
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}

export default React.memo(BudgetWarningBand);
