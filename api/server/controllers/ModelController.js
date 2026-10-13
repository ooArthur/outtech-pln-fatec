const { logger } = require('@librechat/data-schemas');
const {
  createModelAccess,
  restrictModelsToSpecs,
  fetchModelCatalogInfo,
  buildModelPricingResponse,
} = require('@librechat/api');
const { loadDefaultModels, loadConfigModels } = require('~/server/services/Config');
const db = require('~/models');

const modelAccess = createModelAccess({
  getGovernedResourceMap: db.getGovernedResourceMap,
  getUserPrincipals: db.getUserPrincipals,
  getEffectivePermissionsForResources: db.getEffectivePermissionsForResources,
});

const getModelsConfig = (req) => loadModels(req);

async function loadModels(req) {
  const [defaultModelsConfig, customModelsConfig] = await Promise.all([
    loadDefaultModels(req),
    loadConfigModels(req),
  ]);
  const merged = { ...defaultModelsConfig, ...customModelsConfig };
  if (!req.user?.id) {
    return merged;
  }

  /**
   * As modelSpecs do usuário são a separação por empresa neste deploy, e o
   * construtor de agente consome ESTA rota — não o /api/config. Sem este
   * recorte, o construtor lista o catálogo das outras empresas e permite criar
   * agente que fatura na conta errada.
   *
   * Vem antes do ACL: o GovernedModel continua podendo restringir mais, nunca
   * menos.
   */
  const porSpecs = restrictModelsToSpecs(merged, req.config?.modelSpecs);

  return modelAccess.filterModelsByAccess(porSpecs, {
    id: req.user.id,
    role: req.user.role,
    tenantId: req.user.tenantId,
  });
}

async function modelController(req, res) {
  try {
    const modelConfig = await loadModels(req);
    res.send(modelConfig);
  } catch (error) {
    logger.error('Error fetching models:', error);
    res.status(500).send({ error: error.message });
  }
}

/**
 * Preço de catálogo por 1M de tokens + orientação de uso, por endpoint/modelo.
 *
 * ⚠️ Endpoint SEPARADO de propósito: `/api/models` responde `string[]` por
 * endpoint e tem outros consumidores (construtor de agente, entre outros). O
 * contrato de lá não muda.
 *
 * ⚠️ Dado de CATÁLOGO, cadastrado à mão em `model_info` na LiteLLM. Não é, e não
 * alimenta, o custo real reconciliado dos painéis de Análises
 * (`RealCostReconciler`) — as duas fontes são separadas por decisão de produto.
 *
 * A autorização vem inteira de `loadModels`, o mesmo recorte de `/api/models`
 * (`restrictModelsToSpecs` + `filterModelsByAccess`): a legenda só pode existir
 * para modelo que o usuário já vê. Nenhuma regra de acesso é reimplementada aqui.
 *
 * Falha graciosamente: sem dado cadastrado, LiteLLM fora do ar ou credencial
 * insuficiente, responde `{}` — a legenda some, nada bloqueia a seleção nem o
 * uso do modelo.
 */
async function modelPricingController(req, res) {
  try {
    const allowedModels = await loadModels(req);
    const catalog = await fetchModelCatalogInfo();
    res.send(buildModelPricingResponse(allowedModels, catalog));
  } catch (error) {
    logger.error('Error fetching model pricing:', error);
    res.send({});
  }
}

module.exports = { modelController, modelPricingController, loadModels, getModelsConfig };
