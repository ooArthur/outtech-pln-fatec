import type { TBalanceResponse } from 'librechat-data-provider';
import AutoRefillSettings from '../SettingsTabs/Balance/AutoRefillSettings';
import { useGetStartupConfig, useGetUserBalance } from '~/data-provider';
import TokenCreditsItem from '../SettingsTabs/Balance/TokenCreditsItem';
import BudgetSummary from '../SettingsTabs/Balance/BudgetSummary';
import { useAuthContext, useLocalize } from '~/hooks';

function useBalance(): Partial<TBalanceResponse> {
  const { isAuthenticated } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();

  const balanceQuery = useGetUserBalance({
    enabled: !!isAuthenticated && !!startupConfig?.balance?.enabled,
  });

  /* `''` when the Balance controller answers 204 (balance off for the tenant). */
  const data = balanceQuery.data;
  return data && typeof data === 'object' ? data : {};
}

/**
 * AI Hub: Account › Billing in budget mode — money and renewal date instead of
 * `tokenCredits` (shown only when `budget.budgetMode`; the registry then hides
 * TokenCredits/AutoRefill, since auto-refill does not exist under a budget).
 */
export function Budget() {
  const { data: startupConfig } = useGetStartupConfig();
  const { budget } = useBalance();
  if (budget?.budgetMode !== true) {
    return null;
  }
  return <BudgetSummary budget={budget} costDisplay={startupConfig?.costTracking} />;
}

export function TokenCredits() {
  const { tokenCredits = 0 } = useBalance();
  return <TokenCreditsItem tokenCredits={tokenCredits} />;
}

export function AutoRefill() {
  const localize = useLocalize();
  const {
    autoRefillEnabled = false,
    lastRefill,
    refillAmount,
    refillIntervalUnit,
    refillIntervalValue,
  } = useBalance();

  const hasValidRefillSettings =
    lastRefill !== undefined &&
    refillAmount !== undefined &&
    refillIntervalUnit !== undefined &&
    refillIntervalValue !== undefined;

  if (!autoRefillEnabled) {
    return (
      <div className="text-sm text-text-secondary">
        {localize('com_nav_balance_auto_refill_disabled')}
      </div>
    );
  }

  if (!hasValidRefillSettings) {
    return (
      <div className="text-sm text-text-destructive">
        {localize('com_nav_balance_auto_refill_error')}
      </div>
    );
  }

  return (
    <AutoRefillSettings
      lastRefill={lastRefill}
      refillAmount={refillAmount}
      refillIntervalUnit={refillIntervalUnit}
      refillIntervalValue={refillIntervalValue}
    />
  );
}
