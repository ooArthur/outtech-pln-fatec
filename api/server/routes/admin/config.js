const express = require('express');
const { createAdminConfigHandlers, fetchLiveModelNames } = require('@librechat/api');
const { SystemCapabilities } = require('@librechat/data-schemas');
const {
  hasCapability,
  requireCapability,
  hasConfigCapability,
  hasAnyConfigReadAccess,
  getReadableConfigSections,
} = require('~/server/middleware/roles/capabilities');
const { getAppConfig, invalidateConfigCaches } = require('~/server/services/Config');
const { getAreaRestrictions } = require('~/server/middleware/areaRestrictions');
const { recordAdminAudit } = require('~/server/services/AdminAuditLog');
const { requireJwtAuth } = require('~/server/middleware');
const db = require('~/models');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);

/**
 * A MESMA instância que serve `/api/admin/panel-policy` e o guard de área do
 * upload de branding — uma leitura da política por request, uma fonte da verdade.
 */
const handlers = createAdminConfigHandlers({
  listAllConfigs: db.listAllConfigs,
  findConfigByPrincipal: db.findConfigByPrincipal,
  upsertConfig: db.upsertConfig,
  patchConfigFields: db.patchConfigFields,
  tombstoneConfigField: db.tombstoneConfigField,
  unsetConfigField: db.unsetConfigField,
  deleteConfig: db.deleteConfig,
  toggleConfigActive: db.toggleConfigActive,
  hasAnyConfigReadAccess,
  getReadableConfigSections,
  hasConfigCapability,
  hasCapability,
  getAppConfig,
  invalidateConfigCaches,
  getAreaRestrictions,
  /* Registra escrita do admin global em documento de OUTRA empresa. Sem isto, uma
   * config alterada cross-tenant fica indistinguível de uma alteração da própria
   * empresa quando alguém for investigar. */
  recordAudit: recordAdminAudit,
  /**
   * Checagem de integridade das `modelSpecs`: o `preset.model` gravado existe no
   * gateway? Mesma fonte que a governança de modelo usa, para as duas telas nunca
   * discordarem sobre o que é um modelo real.
   */
  getLiveModelNames: fetchLiveModelNames,
});

router.use(requireJwtAuth, requireAdminAccess);

router.get('/', handlers.listConfigs);
router.get('/base', handlers.getBaseConfig);
router.get('/:principalType/:principalId', handlers.getConfig);
router.put('/:principalType/:principalId', handlers.upsertConfigOverrides);
router.patch('/:principalType/:principalId/fields', handlers.patchConfigField);
router.post('/:principalType/:principalId/fields/tombstone', handlers.tombstoneConfigField);
router.delete('/:principalType/:principalId/fields', handlers.deleteConfigField);
router.delete('/:principalType/:principalId', handlers.deleteConfigOverrides);
router.patch('/:principalType/:principalId/active', handlers.toggleConfig);

module.exports = router;
