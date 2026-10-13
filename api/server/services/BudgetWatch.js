const mongoose = require('mongoose');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const {
  isLeader,
  objectIdSince,
  getBalanceConfig,
  getBillingSnapshot,
  ensureBillingRates,
  evaluateSpendAlerts,
  reviewCatalogPricing,
} = require('@librechat/api');
const { resolveCompaniesForUserIds } = require('~/server/utils/tenantResolution');
const { recordPricingFinding } = require('./PricingReview');
const { recordAdminAudit } = require('./AdminAuditLog');

/**
 * Vigia horária do orçamento, só no líder:
 *
 * 1. D10 — alerta de consumo: quem gastou em 24 h mais de 50% do teto mensal,
 *    ou mais de US$ 10 (inclusive ilimitados). Vai para o Audit Log COM a empresa
 *    do usuário — o admin daquela empresa vê, o de outra não — e para o log.
 * 2. D12 — revisão de preço do catálogo da LiteLLM (modelo sem preço, preço
 *    manual divergente, preço diferente entre empresas), com escopo global.
 * 3. Orçamento cadastrado mas NÃO aplicado (`balance.enabled` desligado no
 *    deploy, ou num override de banco, com política ativa): foi assim o caso
 *    Fabio — nove dias gastando sem débito nem bloqueio, sem erro nenhum. Vira
 *    erro no log a cada ciclo e uma entrada global no Audit Log por dia.
 *
 * Nada aqui bloqueia ninguém: é para o gasto aparecer no mesmo dia, não na
 * fatura.
 */

const ALERT_ACTION = 'budget_spend_alert';
const ENFORCEMENT_ACTION = 'budget_enforcement_off';
const HOUR_MS = 60 * 60 * 1000;
const WINDOW_MS = 24 * HOUR_MS;
const CREDITS_PER_USD = 1_000_000;

/** Mesma regra de Análises: custo real quando reconciliado, senão a estimativa. */
const costCreditsExpr = {
  $ifNull: [{ $multiply: ['$realCostUsd', CREDITS_PER_USD] }, { $abs: '$tokenValue' }],
};

/** Gasto das últimas 24 h por usuário, com o teto materializado de cada um. */
async function collectSpendSamples({ Transaction, Balance, now }) {
  const since = new Date(now.getTime() - WINDOW_MS);
  const spend = await Transaction.aggregate([
    /* Só débito: recarga (`autoRefill`) tem tokenValue positivo. O limite por
     * `_id` usa o índice que a coleção já tem — `createdAt` não tem índice, e
     * sem isto a vigia varreria a coleção inteira a cada hora. */
    {
      $match: {
        _id: { $gte: objectIdSince(since) },
        createdAt: { $gte: since },
        tokenValue: { $lt: 0 },
      },
    },
    { $group: { _id: '$user', credits: { $sum: costCreditsExpr } } },
  ]);
  if (spend.length === 0) {
    return [];
  }
  const balances = await Balance.find(
    { user: { $in: spend.map((row) => row._id) } },
    'user periodLimit wasUnlimited',
  ).lean();
  const byUser = new Map(balances.map((b) => [String(b.user), b]));
  return spend.map((row) => {
    const balance = byUser.get(String(row._id));
    return {
      user: String(row._id),
      spendUsd: row.credits / CREDITS_PER_USD,
      periodLimitUsd:
        typeof balance?.periodLimit === 'number' ? balance.periodLimit / CREDITS_PER_USD : null,
      unlimited: balance?.wasUnlimited === true,
    };
  });
}

function round(value) {
  return Math.round(value * 100) / 100;
}

async function recordSpendAlerts({ Transaction, Balance, AdminAuditLog, now }) {
  const samples = await collectSpendSamples({ Transaction, Balance, now });
  const alerts = evaluateSpendAlerts(samples);
  if (alerts.length === 0) {
    return 0;
  }
  const companies = await resolveCompaniesForUserIds(alerts.map((a) => a.user));
  const since = new Date(now.getTime() - WINDOW_MS);
  let written = 0;
  for (const alert of alerts) {
    /* Um alerta por usuário a cada 24 h, contado no próprio Audit Log. */
    const exists = await AdminAuditLog.exists({
      action: ALERT_ACTION,
      targetPrincipalId: alert.user,
      createdAt: { $gte: since },
    });
    if (exists) {
      continue;
    }
    const tenantId = companies.get(alert.user) ?? undefined;
    await recordAdminAudit({
      action: ALERT_ACTION,
      actorName: 'Sistema',
      targetPrincipalType: 'user',
      targetPrincipalId: alert.user,
      ...(tenantId ? { tenantId } : {}),
      metadata: {
        rule: alert.rule,
        spend24hUsd: round(alert.spendUsd),
        ...(alert.periodLimitUsd != null ? { periodLimitUsd: alert.periodLimitUsd } : {}),
        windowHours: 24,
      },
      createdAt: now,
    });
    /* Sem e-mail no log: o id basta para achar a pessoa no painel. */
    logger.warn(
      `[BudgetAlert] user=${alert.user} empresa=${tenantId ?? '—'} gasto24h=US$ ${round(alert.spendUsd)}` +
        ` teto=${alert.periodLimitUsd != null ? `US$ ${alert.periodLimitUsd}` : 'sem teto'} regra=${alert.rule}`,
    );
    written += 1;
  }
  return written;
}

async function reviewPricing({ suggestFromTable }) {
  await ensureBillingRates();
  const { origin, rates } = getBillingSnapshot();
  if (origin === 'none') {
    return 0;
  }
  const findings = reviewCatalogPricing(rates, { suggestFromTable });
  let written = 0;
  for (const finding of findings) {
    if (await recordPricingFinding(finding)) {
      written += 1;
    }
  }
  return written;
}

/** Preço exato da tabela do código, para sugerir quando a LiteLLM não tem. */
function buildTableSuggester(db) {
  return (model) => {
    if (db.getPriceSource?.(model) !== 'table-exact') {
      return undefined;
    }
    return {
      prompt: db.getMultiplier({ model, tokenType: 'prompt' }),
      completion: db.getMultiplier({ model, tokenType: 'completion' }),
    };
  };
}

/**
 * Configuração de saldo do deploy: a do YAML + `CHECK_BALANCE`. Um override de
 * banco na seção `balance` ainda vence por requisição (`getBalanceConfig`), e
 * por isso é conferido à parte (`countBalanceDisablingOverrides`).
 */
async function loadBaseBalanceConfig() {
  const { getAppConfig } = require('~/server/services/Config');
  return getBalanceConfig(await getAppConfig({ baseOnly: true }));
}

/**
 * Overrides ativos no banco que desligam o saldo de quem eles alcançam. A escrita
 * da seção `balance` pelo painel já é barrada (`RESERVED_SECTIONS`), mas o que foi
 * gravado antes continua valendo na leitura: `getBalanceConfig` faz
 * `{...env, ...appConfig.balance}`, e um save de formulário antigo com o default
 * `enabled: false` desliga o orçamento daquele escopo sem erro nenhum.
 */
async function countBalanceDisablingOverrides(Config) {
  if (!Config) {
    return 0;
  }
  return Config.countDocuments({
    isActive: { $ne: false },
    'overrides.balance.enabled': { $exists: true, $ne: true },
  });
}

/**
 * Orçamento cadastrado e não aplicado. Com `balance.enabled` desligado — no
 * deploy ou num override de banco —, a pré-checagem não roda e o gasto não sai
 * do saldo: todo teto vira enfeite. Deploy sem política de orçamento não é
 * alertado — lá não há o que aplicar.
 */
async function checkBudgetEnforcement({
  BudgetPolicy,
  Config,
  AdminAuditLog,
  loadBalanceConfig,
  now,
}) {
  if (!BudgetPolicy) {
    return 0;
  }
  const balance = await loadBalanceConfig();
  const baseEnabled = balance?.enabled === true;
  const overrides = baseEnabled ? await countBalanceDisablingOverrides(Config) : 0;
  if (baseEnabled && overrides === 0) {
    return 0;
  }
  const policies = await BudgetPolicy.countDocuments({ enabled: { $ne: false } });
  if (policies === 0) {
    return 0;
  }
  if (baseEnabled) {
    logger.error(
      `[BudgetWatch] ORÇAMENTO NÃO APLICADO: ${overrides} override(s) de configuração no banco ` +
        `com balance.enabled≠true (${policies} política(s) de orçamento ativa(s)). Quem esses ` +
        'overrides alcançam não é bloqueado e o gasto não sai do saldo. Remova a seção `balance` ' +
        'desses overrides (coleção configs).',
    );
  } else {
    logger.error(
      `[BudgetWatch] ORÇAMENTO NÃO APLICADO: balance.enabled=${balance?.enabled ?? 'ausente'} com ` +
        `${policies} política(s) de orçamento ativa(s). Ninguém é bloqueado e o gasto não sai do ` +
        'saldo. Ligue `balance.enabled: true` no librechat.yaml (CHECK_BALANCE=true).',
    );
  }
  const since = new Date(now.getTime() - WINDOW_MS);
  if (await AdminAuditLog.exists({ action: ENFORCEMENT_ACTION, createdAt: { $gte: since } })) {
    return 0;
  }
  /* Sem `tenantId`: é configuração da plataforma — só o Admin Global a vê e
   * pode corrigir. */
  await recordAdminAudit({
    action: ENFORCEMENT_ACTION,
    actorName: 'Sistema',
    targetName: 'balance.enabled',
    metadata: {
      policies,
      balanceEnabled: balance?.enabled ?? null,
      ...(baseEnabled ? { overrides } : {}),
    },
    createdAt: now,
  });
  return 1;
}

function createBudgetWatchCycle({
  models,
  db,
  leader = isLeader,
  loadBalanceConfig = loadBaseBalanceConfig,
}) {
  let running = false;
  return async function runOnce(now = new Date()) {
    if (running) {
      return null;
    }
    running = true;
    try {
      if (!(await leader())) {
        return null;
      }
      return await runAsSystem(async () => {
        const enforcement = await checkBudgetEnforcement({
          ...models,
          loadBalanceConfig,
          now,
        }).catch((err) => {
          logger.warn('[BudgetWatch] falha na checagem de orçamento aplicado', err);
          return 0;
        });
        const alerts = await recordSpendAlerts({ ...models, now }).catch((err) => {
          logger.warn('[BudgetWatch] falha no alerta de consumo', err);
          return 0;
        });
        const pricing = await reviewPricing({ suggestFromTable: buildTableSuggester(db) }).catch(
          (err) => {
            logger.warn('[BudgetWatch] falha na revisão de preço', err);
            return 0;
          },
        );
        return { alerts, pricing, enforcement };
      });
    } finally {
      running = false;
    }
  };
}

let timer = null;

function startBudgetWatch({ intervalMs } = {}) {
  const { Transaction, Balance, BudgetPolicy, Config } = mongoose.models;
  if (!Transaction || !Balance) {
    logger.warn('[BudgetWatch] Transaction/Balance model not registered yet; skipping start');
    return null;
  }
  const AdminAuditLog = require('~/models/AdminAuditLog');
  const db = require('~/models');
  const ms = intervalMs ?? (parseInt(process.env.BUDGET_WATCH_INTERVAL_MS ?? '', 10) || HOUR_MS);
  const runOnce = createBudgetWatchCycle({
    models: { Transaction, Balance, BudgetPolicy, Config, AdminAuditLog },
    db,
  });
  if (timer) {
    clearInterval(timer);
  }
  const t = setInterval(() => {
    runOnce().catch((err) => logger.warn('[BudgetWatch] cycle error', err));
  }, ms);
  timer = t;
  if (t.unref) t.unref();
  logger.info(`[BudgetWatch] started (every ${ms}ms)`);
  return { runOnce, stop: () => clearInterval(t) };
}

module.exports = {
  ALERT_ACTION,
  ENFORCEMENT_ACTION,
  collectSpendSamples,
  recordSpendAlerts,
  checkBudgetEnforcement,
  createBudgetWatchCycle,
  startBudgetWatch,
};
