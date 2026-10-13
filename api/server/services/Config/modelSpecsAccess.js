const { createModelAccess } = require('@librechat/api');
const db = require('~/models');

const modelAccess = createModelAccess({
  getGovernedResourceMap: db.getGovernedResourceMap,
  getUserPrincipals: db.getUserPrincipals,
  getEffectivePermissionsForResources: db.getEffectivePermissionsForResources,
});

/**
 * Hide governed models/endpoints the user cannot view from the `modelSpecs`
 * block of /api/config. Without this the chat's model picker — which under
 * `modelSpecs.enforce` is built from this payload alone — would list every
 * curated model to every user, bypassing the per-user/group grants configured
 * in the admin panel.
 *
 * @param {import('@librechat/api').GovernableSpecsConfig | null | undefined} modelSpecs
 * @param {{ id: string, role?: string, tenantId?: string }} user
 * @returns {Promise<import('@librechat/api').GovernableSpecsConfig | null | undefined>}
 */
function filterModelSpecsByAccess(modelSpecs, user) {
  return modelAccess.filterModelSpecsByAccess(modelSpecs, user);
}

module.exports = { filterModelSpecsByAccess };
