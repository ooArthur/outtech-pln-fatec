const express = require('express');
const { createAdminPanelPolicyHandlers } = require('@librechat/api');
const { SystemCapabilities } = require('@librechat/data-schemas');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { invalidateConfigCaches } = require('~/server/services/Config');
const { recordAdminAudit } = require('~/server/services/AdminAuditLog');
const { requireJwtAuth } = require('~/server/middleware');
const db = require('~/models');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);

const handlers = createAdminPanelPolicyHandlers({
  findConfigByPrincipal: db.findConfigByPrincipal,
  patchConfigFields: db.patchConfigFields,
  /* `AdminAuditLog` vive aqui, em `api/server/`, e `packages/api` não o alcança —
   * por isso entra injetado em vez de importado do outro lado. */
  recordAudit: recordAdminAudit,
  invalidateConfigCaches,
});

router.use(requireJwtAuth);

/**
 * A LEITURA é para qualquer admin: o painel precisa dela justamente para saber o
 * que esconder do admin de empresa. Quem decide se o ator é global é o servidor,
 * a partir do documento do usuário — a resposta entrega a conclusão
 * (`restrictedForMe`), não o insumo.
 *
 * A ESCRITA é barrada dentro do handler, por `isGlobalAdmin`, e não por capability:
 * `MANAGE_CONFIGS` não distingue admin de empresa de admin global, e é exatamente
 * essa distinção que a política existe para fazer.
 */
router.get('/', requireAdminAccess, (req, res) => handlers.getPanelPolicy(req, res));
router.patch('/', requireAdminAccess, (req, res) => handlers.updatePanelPolicy(req, res));

module.exports = router;
