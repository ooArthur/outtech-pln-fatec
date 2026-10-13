const { logger, getTenantId } = require('@librechat/data-schemas');
const { nextPeriodStart, usdToTokenCredits, getBalanceConfig } = require('@librechat/api');
const { findBalanceByUser, upsertBalanceFields, createSyncBudget } = require('~/models');

/**
 * Bloco devolvido quando não há teto a comunicar: liberação explícita
 * (`unlimited`), política ilegível, ou orçamento desligado no produto.
 * `budgetMode: false` é o contrato com o cliente para "não mostre restrição".
 */
const NO_BUDGET = Object.freeze({
  budgetMode: false,
  limitUsd: null,
  usedUsd: null,
  warnThresholdPct: null,
  renewsAt: null,
  timezone: null,
  source: 'none',
});

/**
 * Bloco de orçamento devolvido junto do saldo.
 *
 * Alimenta as duas superfícies do chat que precisam falar em dinheiro e tempo:
 * a faixa de aviso acima do compositor e a aba Crédito das configurações.
 *
 * O campo que carrega o significado é a dupla `unlimited` / `limitUsd`:
 *
 * - `unlimited: true` → liberação EXPLÍCITA de teto (política de usuário com a
 *             flag). O usuário nunca é bloqueado; o deploy segue no Balance
 *             nativo do upstream. `budgetMode: false`.
 * - `limitUsd: 0`   → teto de zero, OU ausência de política (fail-closed): o
 *             usuário está bloqueado porque nenhuma verba foi alocada. É um teto
 *             atingido. `budgetMode: true`.
 * - `limitUsd > 0`   → teto normal. `budgetMode: true`.
 *
 * Mudou em relação à versão anterior: ausência de política NÃO é mais
 * ilimitada (`limitUsd: null`), e sim bloqueada (`limitUsd: 0`). O ÚNICO caminho
 * para `budgetMode: false` agora é `unlimited: true`. `budgetMode` existe para
 * que o cliente não precise inferir nada.
 *
 * NÃO é uma leitura pura: `createSyncBudget` MATERIALIZA o teto no `Balance`
 * (`$set` absoluto em `tokenCredits`). Só chame com o orçamento habilitado —
 * a checagem vive em `balanceController`, que é quem tem o `req.user`.
 */
async function resolveBudgetBlock(userId) {
  const resolution = await createSyncBudget({
    userId,
    tenantId: getTenantId(),
    findBalance: findBalanceByUser,
    upsertBalance: upsertBalanceFields,
  })();

  /* budgetMode:false SÓ para liberação explícita (unlimited). Sem resolução
   * legível, cai no comportamento nativo (o catch de quem chama trata). */
  if (!resolution || resolution.unlimited) {
    return {
      ...NO_BUDGET,
      warnThresholdPct: resolution?.warnThresholdPct ?? null,
      timezone: resolution?.timezone ?? null,
      source: resolution?.source ?? 'none',
    };
  }

  return {
    budgetMode: true,
    limitUsd: resolution.limitUsd,
    warnThresholdPct: resolution.warnThresholdPct,
    renewsAt: nextPeriodStart(new Date(), resolution.timezone).toISOString(),
    timezone: resolution.timezone,
    source: resolution.source,
  };
}

async function balanceController(req, res) {
  const balanceLocals = res.locals || {};

  /* Saldo desligado (v0.8.7): 204 sem ler nem escrever nada. `setBalanceConfig`
   * (rota `/api/balance`) é quem decide e deixa o resultado em `res.locals`. */
  if (balanceLocals.balanceConfigEnabled === false) {
    return res.sendStatus(204);
  }

  let budget = null;
  /** Só fica `true` se `resolveBudgetBlock` rodou — ele reescreve o `Balance`. */
  let budgetSynced = false;
  try {
    /* O interruptor de orçamento gateia os DOIS lados desta rota:
     *
     * - escrita: `resolveBudgetBlock` materializa o teto (`$set` absoluto), e
     *   com o orçamento desligado "sem política" resolve para teto 0 — um GET
     *   apagaria o saldo real do usuário;
     * - leitura: desligado, o chokepoint de gasto (`BaseClient`,
     *   `chatV1`/`chatV2`) não considera orçamento nenhum. Anunciar na aba
     *   Crédito um teto que não bloqueia ninguém seria incoerente com o chat.
     *
     * Fonte do interruptor: `res.locals.balanceConfigEnabled` (middleware).
     * `getAppConfig` fica só como reserva, para quem chamar o controller sem o
     * middleware na frente. */
    let enabled = balanceLocals.balanceConfigEnabled;
    if (enabled === undefined) {
      const { getAppConfig } = require('~/server/services/Config');
      const appConfig = await getAppConfig({
        role: req.user?.role,
        tenantId: req.user?.tenantId,
      });
      enabled = getBalanceConfig(appConfig)?.enabled === true;
    }
    if (enabled) {
      budget = await resolveBudgetBlock(req.user.id);
      budgetSynced = true;
    } else {
      budget = { ...NO_BUDGET };
    }
  } catch (error) {
    /* Sem política legível a aba volta ao comportamento nativo; nunca inventa
     * um teto de zero, que bloquearia visualmente quem não está bloqueado. */
    logger.warn('[Balance] falha ao resolver orçamento; devolvendo apenas o saldo', error);
  }

  /* A sincronização pode ter reescrito `tokenCredits`/`periodLimit` DEPOIS do
   * middleware: nesse caso o `balanceData` dos locals está velho e o gasto do
   * período sairia errado. Relê. Sem sincronização, reusa o que o middleware
   * já leu (upstream) e evita a segunda leitura. */
  const balanceData =
    (!budgetSynced && balanceLocals.balanceData) || (await findBalanceByUser(req.user.id));

  if (!balanceData) {
    return res.status(404).json({ error: 'Balance not found' });
  }

  const { _id: _, ...result } = balanceData;

  if (!result.autoRefillEnabled) {
    delete result.refillIntervalValue;
    delete result.refillIntervalUnit;
    delete result.lastRefill;
    delete result.refillAmount;
  }

  if (budget) {
    if (budget.budgetMode) {
      /* Gasto do período = teto materializado menos o que sobrou. Nunca
       * negativo: um saldo maior que o teto (Balance legado, anterior ao
       * campo `periodLimit`) viraria "usou -US$ 3,00". */
      const limitCredits = usdToTokenCredits(budget.limitUsd);
      const spent = Math.max(0, limitCredits - (result.tokenCredits ?? 0));
      budget.usedUsd = spent / 1_000_000;
    }
    result.budget = budget;
  }

  res.status(200).json(result);
}

module.exports = balanceController;
module.exports.resolveBudgetBlock = resolveBudgetBlock;
