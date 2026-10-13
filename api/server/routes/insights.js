const express = require('express');
const {
  createInsightsAccessHandler,
  createInsightsAgentAccessResolver,
  createInsightsHandler,
  isEnabled,
} = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { recordAdminAudit } = require('~/server/services/AdminAuditLog');
const { createGovernedInsightsReader } = require('~/server/services/insightsGovernance');
const db = require('~/models');

const router = express.Router();
const isInsightsEnabled = () => isEnabled(process.env.ENABLE_INSIGHTS);
const getAccessibleAgents = createInsightsAgentAccessResolver({
  getAgents: db.getAgents,
  getUserPrincipals: db.getUserPrincipals,
  hasCapabilityForPrincipals: db.hasCapabilityForPrincipals,
  findAccessibleResources: db.findAccessibleResources,
});
/* AI Hub: primeira mensagem só com `read:conversations`, e cada uma exibida vira
 * `conversation_viewed` (ver `services/insightsGovernance.js`). */
const readGovernedInsights = createGovernedInsightsReader({
  getInsights: db.getInsights,
  hasCapability,
  recordAdminAudit,
});

router.use(requireJwtAuth);
router.get('/access', createInsightsAccessHandler({ isInsightsEnabled, getAccessibleAgents }));
router.get('/', (req, res) =>
  createInsightsHandler({
    isInsightsEnabled,
    getAccessibleAgents,
    getInsights: (options) => readGovernedInsights(req, options),
  })(req, res),
);

module.exports = router;
