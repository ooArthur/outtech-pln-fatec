const mongoose = require('mongoose');
const { createMethods } = require('@librechat/data-schemas');
const {
  matchModelName,
  findMatchingPattern,
  isDeploymentSkillId,
  resolveBillingRate,
  getBillingPriceSource,
} = require('@librechat/api');
const getLogStores = require('~/cache/getLogStores');

const methods = createMethods(mongoose, {
  matchModelName,
  findMatchingPattern,
  isExternalSkillId: isDeploymentSkillId,
  getCache: getLogStores,
  /* Preço de cobrança da LiteLLM — a mesma fonte do custo real. Sem ele, o
   * débito sai da tabela do código, que precisa de deploy a cada modelo novo. */
  resolveBillingRate,
  /* Transição (`BUDGET_BILLING_PRICE_SOURCE`, padrão `table-first`): o preço
   * conferido na fatura vence para quem a tabela conhece pela chave exata. */
  preferExactTablePrice: () => getBillingPriceSource() !== 'litellm',
});

const { findBudgetPolicies, createSyncBudget } = require('./budgetSync');

const seedDatabase = async () => {
  await methods.initializeRoles();
  await methods.seedDefaultRoles();
  await methods.ensureDefaultCategories();
  await methods.seedSystemGrants();
};

/* Só MÉTODOS saem daqui. Model cru (o BrandingAsset já saiu daqui) vem de
 * `~/db/models`: o automock do Jest percorre os exports e um Model do mongoose
 * estoura no getter do protótipo, derrubando a suíte inteira de quem mocka `~/models`. */
module.exports = {
  ...methods,
  seedDatabase,
  findBudgetPolicies,
  createSyncBudget,
};
