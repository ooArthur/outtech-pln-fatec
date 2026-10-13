const { logger } = require('@librechat/data-schemas');
const { createModelAccess } = require('@librechat/api');
const db = require('~/models');

const modelAccess = createModelAccess({
  getGovernedResourceMap: db.getGovernedResourceMap,
  getUserPrincipals: db.getUserPrincipals,
  getEffectivePermissionsForResources: db.getEffectivePermissionsForResources,
});

/**
 * Resolve the effective (endpoint, model) pair that a completion request will
 * actually invoke. For the agents endpoint the model lives on the loaded agent
 * (ephemeral or persisted), exposed as a promise on `endpointOption.agent`;
 * for every other case it is the request-level model.
 *
 * @param {ServerRequest} req
 * @returns {Promise<{ endpoint?: string, model?: string }>}
 */
async function resolveEndpointModel(req) {
  const endpointOption = req.body?.endpointOption;
  let endpoint = req.body?.endpoint;
  let model;

  const agentPromise = endpointOption?.agent;
  if (agentPromise) {
    // Awaiting the same promise the controller later consumes — no extra load.
    const agent = await agentPromise;
    if (agent) {
      endpoint = agent.provider ?? endpoint;
      model = agent.model;
    }
  }

  if (!model) {
    model = endpointOption?.model_parameters?.model ?? req.body?.model;
  }

  return { endpoint, model };
}

/**
 * Enforces model/endpoint access governance on the completion path.
 *
 * Must run AFTER `buildEndpointOption` so the resolved agent — and therefore
 * the effective provider + model — is available on `req.body.endpointOption`.
 * This closes the gap where governance only filtered the model *listing*
 * (GET /api/models) while the completion path trusted the client-supplied
 * model id. Fails closed: any error blocks the request.
 *
 * @param {ServerRequest} req
 * @param {ServerResponse} res
 * @param {import('express').NextFunction} next
 */
async function enforceModelAccess(req, res, next) {
  try {
    const user = req.user;
    if (!user?.id) {
      // Auth is enforced by upstream middleware; without a user there is no
      // principal to evaluate, so defer to those guards.
      return next();
    }

    const { endpoint, model } = await resolveEndpointModel(req);

    if (!endpoint || !model) {
      // Nothing resolvable to govern; downstream validation handles bad input.
      return next();
    }

    const allowed = await modelAccess.canUseModel(endpoint, model, {
      id: user.id,
      role: user.role,
      tenantId: user.tenantId,
    });

    if (!allowed) {
      logger.warn(`[enforceModelAccess] user ${user.id} denied model ${endpoint}::${model}`);
      return res.status(403).json({ message: 'You do not have access to this model.' });
    }

    return next();
  } catch (error) {
    logger.error('[enforceModelAccess] error enforcing model access', error);
    return res.status(500).json({ message: 'Internal Server Error' });
  }
}

module.exports = enforceModelAccess;
module.exports.resolveEndpointModel = resolveEndpointModel;
