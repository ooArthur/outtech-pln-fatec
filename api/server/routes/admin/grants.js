const express = require('express');
const { createAdminGrantsHandlers, getCachedPrincipals } = require('@librechat/api');
const { SystemCapabilities, runAsSystem } = require('@librechat/data-schemas');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { requireJwtAuth } = require('~/server/middleware');
const { buildTenantCompanyResolver } = require('~/server/utils/tenantResolution');
const { recordAdminAudit } = require('~/server/services/AdminAuditLog');
const db = require('~/models');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);

/**
 * Concessão auditada nas DUAS trilhas a partir do MESMO ponto de emissão — o
 * `emitAudit` de `packages/api/src/admin/grants.ts`, que só dispara quando a linha
 * foi de fato criada/removida e já com a empresa onde o grant foi gravado.
 *
 * 1) trilha encadeada do upstream (`AuditLog`): em `AUDIT_LOG_FAIL_CLOSED` pode
 *    lançar, e o handler desfaz a escrita;
 * 2) trilha do painel (`AdminAuditLog`): nunca lança. Vem depois de propósito —
 *    se a 1 falhar fechado, a 2 não registra uma mudança que foi desfeita.
 *
 * `targetName` não é copiado: para USER/GROUP o upstream põe o id no nome, e o
 * nome legível é resolvido na leitura (`resolveTargetNames`) com a regra de
 * exposição por empresa.
 */
async function recordGrantAudit(input, options) {
  await db.recordAuditEntry(input, options);
  await recordAdminAudit({
    action: input.action === 'grant.removed' ? 'grant_removed' : 'grant_assigned',
    actorId: input.actor?.id,
    actorName: input.actor?.name,
    targetPrincipalType: input.target?.type,
    targetPrincipalId: input.target?.id,
    tenantId: input.tenantId,
    capability: input.metadata?.capability,
  });
}

const handlers = createAdminGrantsHandlers({
  listGrants: db.listGrants,
  countGrants: db.countGrants,
  getCapabilitiesForPrincipal: db.getCapabilitiesForPrincipal,
  getCapabilitiesForPrincipals: db.getCapabilitiesForPrincipals,
  grantCapability: db.grantCapability,
  revokeCapability: db.revokeCapability,
  getUserPrincipals: db.getUserPrincipals,
  hasCapabilityForPrincipals: db.hasCapabilityForPrincipals,
  getHeldCapabilities: db.getHeldCapabilities,
  getCachedPrincipals,
  checkRoleExists: async (name) => (await db.getRoleByName(name)) != null,
  /* Gate de empresa do alvo em assign/revoke. `buildTenantCompanyResolver` é a
   * MESMA cascata da listagem de usuários e do SCIM — o gate precisa concordar
   * com a tela, senão recusa gente que o painel mostra como da empresa do ator. */
  findUsers: db.findUsers,
  findGroupById: db.findGroupById,
  /* Nomes dos grupos de uma página de Concessões, em lote — ver a Tarefa 0. */
  findGroupsByIds: db.findGroupsByIds,
  buildTenantCompanyResolver,
  runAsSystem,
  recordAuditEntry: recordGrantAudit,
  /** Opt-in: fail the grant request if its audit entry can't be persisted. */
  auditFailClosed: process.env.AUDIT_LOG_FAIL_CLOSED === 'true',
});

router.use(requireJwtAuth, requireAdminAccess);

router.get('/', handlers.listGrants);
router.get('/effective', handlers.getEffectiveCapabilities);
router.get('/:principalType/:principalId', handlers.getPrincipalGrants);
router.post('/', handlers.assignGrant);
/** Callers should encodeURIComponent the capability for client compatibility (e.g. manage%3Aconfigs%3Aendpoints). */
router.delete('/:principalType/:principalId/:capability', handlers.revokeGrant);

module.exports = router;
