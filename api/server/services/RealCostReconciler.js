const mongoose = require('mongoose');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const {
  isLeader,
  getTrueUpMode,
  getBillingSnapshot,
  ensureBillingRates,
  resolveBillingRate,
  createRealCostStore,
  getBillingPriceSource,
  fetchSpendLogByRequestId,
  reconcileRecentTransactions,
} = require('@librechat/api');
const { recordPricingFinding } = require('./PricingReview');

/**
 * Modo efetivo do acerto. `apply` só vale com `BUDGET_BILLING_PRICE_SOURCE=litellm`:
 * em `table-first` o débito sai do preço conferido na fatura e o acerto mediria
 * contra o custo da LiteLLM — cobraria justamente a diferença de tarifa que o
 * `table-first` existe para evitar. Nesse caso, roda em sombra e avisa.
 */
let warnedApplyWithTable = false;
function effectiveTrueUpMode() {
  const mode = getTrueUpMode();
  if (mode !== 'apply' || getBillingPriceSource() === 'litellm') {
    return mode;
  }
  if (!warnedApplyWithTable) {
    warnedApplyWithTable = true;
    logger.warn(
      '[RealCostReconciler] BUDGET_TRUE_UP_MODE=apply ignorado: exige ' +
        'BUDGET_BILLING_PRICE_SOURCE=litellm. Rodando em sombra.',
    );
  }
  return 'shadow';
}

/**
 * Liga o reconciliador de custo real (`reconcileRecentTransactions`, em
 * `packages/api/src/services/reconcileRealCost.ts`) ao Mongo e à LiteLLM.
 *
 * - Só o LÍDER reconcilia: com um reconciliador por pod, todos buscavam os
 *   mesmos ids na LiteLLM a cada ciclo. A trava de escrita por linha continua
 *   valendo sozinha contra acerto duplo — o líder é economia, não a garantia.
 * - Um ciclo por vez: um ciclo lento (LiteLLM lenta) não se sobrepõe ao próximo.
 * - `runAsSystem` com `await` dentro: `Transaction` e `Balance` aplicam
 *   isolamento por empresa e aqui não há request.
 * - Acerto de saldo: `BUDGET_TRUE_UP_MODE` = `shadow` (padrão) | `apply` | `off`.
 */
function buildReconcilerDeps({ Transaction, Balance }) {
  return {
    ...createRealCostStore({ Transaction, Balance }),
    lookupSpend: (requestId) => fetchSpendLogByRequestId(requestId),
    resolveRate: resolveBillingRate,
    isRateSourceReady: () => getBillingSnapshot().origin !== 'none',
    onPricingFinding: (finding) => recordPricingFinding(finding),
  };
}

let timer = null;

function createReconcilerCycle({ deps, leader = isLeader, mode = effectiveTrueUpMode } = {}) {
  let running = false;
  return async function runOnce() {
    if (running) {
      return null;
    }
    running = true;
    try {
      if (!(await leader())) {
        return null;
      }
      await ensureBillingRates();
      const res = await runAsSystem(async () => {
        return await reconcileRecentTransactions(deps, { trueUpMode: mode() });
      });
      if (res.reconciled > 0 || res.deferred > 0) {
        logger.info(
          `[RealCostReconciler] reconciliou ${res.reconciled}/${res.scanned}` +
            ` (aguardando spend log: ${res.deferred}, acertos: ${res.trueUps},` +
            ` sombra: ${res.shadowTrueUps})`,
        );
      }
      return res;
    } catch (err) {
      logger.warn('[RealCostReconciler] cycle error', err);
      return null;
    } finally {
      running = false;
    }
  };
}

function startRealCostReconciler({ intervalMs } = {}) {
  const base = process.env.LITELLM_ADMIN_API_BASE;
  // Prefer a dedicated proxy-admin key for /spend/logs (LITELLM_MASTER_KEY may be a
  // per-app virtual key without admin rights). fetchSpendLogByRequestId uses the same
  // precedence (LITELLM_ADMIN_KEY ?? LITELLM_MASTER_KEY).
  const key = process.env.LITELLM_ADMIN_KEY || process.env.LITELLM_MASTER_KEY;
  if (!base || !key) {
    logger.info(
      '[RealCostReconciler] disabled (LITELLM_ADMIN_API_BASE and LITELLM_ADMIN_KEY/LITELLM_MASTER_KEY unset)',
    );
    return null;
  }
  const ms =
    intervalMs ?? (parseInt(process.env.REAL_COST_RECONCILE_INTERVAL_MS ?? '', 10) || 120_000);
  const { Transaction, Balance } = mongoose.models;
  if (!Transaction || !Balance) {
    logger.warn(
      '[RealCostReconciler] Transaction/Balance model not registered yet; skipping start',
    );
    return null;
  }
  const runOnce = createReconcilerCycle({ deps: buildReconcilerDeps({ Transaction, Balance }) });

  if (timer) {
    clearInterval(timer);
  }
  const t = setInterval(runOnce, ms);
  timer = t;
  if (t.unref) t.unref();
  logger.info(
    `[RealCostReconciler] started (every ${ms}ms, acerto de saldo: ${effectiveTrueUpMode()})`,
  );
  return { runOnce, stop: () => clearInterval(t) };
}

module.exports = {
  buildReconcilerDeps,
  createReconcilerCycle,
  effectiveTrueUpMode,
  startRealCostReconciler,
};
