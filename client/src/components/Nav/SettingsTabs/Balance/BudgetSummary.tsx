import React from 'react';
import { Label, InfoHoverCard, ESide } from '@librechat/client';
import { useTranslation } from 'react-i18next';
import type { TBudgetState, TCostDisplay } from 'librechat-data-provider';
import { formatUsdAmount, formatRenewalDate, budgetUsagePct } from '~/utils/budget';
import { useLocalize } from '~/hooks';

interface BudgetSummaryProps {
  budget: TBudgetState;
  costDisplay?: TCostDisplay | null;
}

/**
 * A aba Crédito em modo orçamento: dinheiro e tempo, não `tokenCredits`.
 *
 * Dois estados, deliberadamente diferentes:
 *
 * - teto `0` → NÃO renderiza "US$ 0,00 de US$ 0,00 usados este mês", que é
 *   uma frase sem sentido e a situação real de milhares de pessoas hoje.
 *   Renderiza a explicação: nenhum orçamento foi alocado, e o que fazer;
 * - teto `> 0` → quanto foi usado, de quanto, e quando renova.
 *
 * O caso `limitUsd === null` (ilimitado, sem política) nunca chega aqui: quem
 * decide é o componente pai pelo `budgetMode`, e sem orçamento a aba mantém a
 * renderização nativa do upstream.
 */
const BudgetSummary: React.FC<BudgetSummaryProps> = ({ budget, costDisplay }) => {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n.language || 'pt-BR';

  const limitUsd = budget.limitUsd ?? 0;
  const renewal = formatRenewalDate(budget.renewsAt, budget.timezone, locale);
  const pct = budgetUsagePct(budget);

  return (
    <div className="flex flex-col gap-3" data-testid="budget-summary">
      <div className="flex items-center justify-between">
        <div className="flex items-center space-x-2">
          <Label className="font-light">{localize('com_nav_budget_title')}</Label>
          <InfoHoverCard side={ESide.Bottom} text={localize('com_nav_budget_info')} />
        </div>
        {limitUsd > 0 && (
          <span className="text-sm font-medium text-text-primary" role="note">
            {localize('com_nav_budget_used', {
              0: formatUsdAmount(budget.usedUsd ?? 0, costDisplay, locale),
              1: formatUsdAmount(limitUsd, costDisplay, locale),
            })}
          </span>
        )}
      </div>

      {limitUsd > 0 ? (
        <>
          {pct !== null && (
            <div
              className="h-1.5 w-full overflow-hidden rounded-full bg-surface-tertiary"
              role="progressbar"
              aria-valuenow={Math.min(pct, 100)}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={pct >= 100 ? 'h-full bg-red-500' : 'h-full bg-amber-500'}
                style={{ width: `${Math.min(pct, 100)}%` }}
              />
            </div>
          )}
          {renewal && (
            <p className="text-sm text-text-secondary">
              {localize('com_nav_budget_renews', { 0: renewal })}
            </p>
          )}
        </>
      ) : (
        <p className="text-sm text-text-secondary" data-testid="budget-not-allocated">
          {localize('com_nav_budget_not_allocated')}
        </p>
      )}
    </div>
  );
};

export default BudgetSummary;
