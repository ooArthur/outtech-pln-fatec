const express = require('express');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const {
  getBalanceConfig,
  getKnownTenantIds,
  createAdminUsersHandlers,
  revokeUserCodeEnvironmentWorkers,
} = require('@librechat/api');
const { SystemCapabilities, runAsSystem } = require('@librechat/data-schemas');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { requireJwtAuth } = require('~/server/middleware');
const { resolveTenantScope } = require('~/server/utils/tenantScope');
const { buildTenantCompanyResolver } = require('~/server/utils/tenantResolution');
const { recordAdminAudit } = require('~/server/services/AdminAuditLog');
const {
  drainAgentTriggerDeliveriesForUser,
  prepareAgentTriggerUserPurge,
  cancelAgentTriggerUserPurge,
  purgeAgentTriggerDeliveriesForUser,
} = require('~/server/services/Agents/triggers');
const db = require('~/models');
const { getAppConfig, invalidateCodeEnvironmentConfigCache } = require('~/server/services/Config');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);
const requireReadUsers = requireCapability(SystemCapabilities.READ_USERS);
const requireManageUsers = requireCapability(SystemCapabilities.MANAGE_USERS);

const handlers = createAdminUsersHandlers({
  findUsers: db.findUsers,
  countUsers: db.countUsers,
  beginAgentTriggerUserDeletion: db.beginAgentTriggerUserDeletion,
  cancelAgentTriggerUserDeletion: db.cancelAgentTriggerUserDeletion,
  drainAgentTriggerDeliveriesForUser,
  prepareAgentTriggerUserPurge,
  cancelAgentTriggerUserPurge,
  purgeAgentTriggerDeliveriesForUser,
  revokeUserCodeEnvironmentWorkers: async (userId) =>
    revokeUserCodeEnvironmentWorkers({
      mongoose,
      userId,
      appConfig: await getAppConfig({ baseOnly: true }),
    }),
  deleteUserById: db.deleteUserById,
  deleteUserCodeEnvironments: db.deleteUserCodeEnvironments,
  invalidateCodeEnvironmentConfigCache,
  deleteConfig: db.deleteConfig,
  deleteAclEntries: db.deleteAclEntries,
  updateUser: db.updateUser,
  setUserTenantId: db.setUserTenantId,
  /* Company filtering reuses the shared scope resolver and the shared company
   * cascade instead of reimplementing either — same functions as budget.js, the
   * backfill and SCIM, so every surface agrees on which company a person is in. */
  resolveTenantScope,
  buildTenantCompanyResolver,
  runAsSystem,
  /* Criação manual de conta pelo painel (`POST /`), desligada por padrão
   * (`ALLOW_ADMIN_USER_CREATE`). O bcrypt fica nesta camada; o pacote recebe o hash
   * pronto, como no registro público. */
  findUser: db.findUser,
  createUser: db.createUser,
  hashPassword: (password) => bcrypt.hash(password, 10),
  /* Mesmo saldo inicial do registro público. */
  getBalanceConfig: async () => {
    const appConfig = await getAppConfig({ baseOnly: true });
    return getBalanceConfig(appConfig) ?? undefined;
  },
  recordAudit: recordAdminAudit,
});

router.use(requireJwtAuth, requireAdminAccess);

/**
 * GET /api/admin/users/tenants — companies available in the Users screen filter.
 *
 * Source is `getKnownTenantIds()` (TENANT_DOMAIN_MAP / TENANT_GROUP_MAP), i.e.
 * companies by CONFIGURATION, not `User.distinct('tenantId')`: the raw field is
 * only stamped at login and by the backfill, so a company whose people were all
 * provisioned by SCIM and never logged in would be missing from its own filter.
 *
 * Um ator preso a uma empresa só recebe a própria, então o dropdown não consegue
 * nem nomear outra — o gate da listagem não fica sozinho. A exceção é o admin
 * global (`crossTenantRead`), que precisa da lista inteira para poder escolher:
 * sem isso, o fix em `resolveTenantScope` ficaria inútil na prática, porque a tela
 * não ofereceria nenhuma outra empresa para selecionar.
 *
 * Gated by READ_USERS on purpose, rather than reusing
 * `/admin/analytics/tenants` (READ_USAGE): the two capabilities are granted
 * independently, and this list belongs to the screen the actor is allowed to see.
 */
router.get('/tenants', requireReadUsers, (req, res) => {
  try {
    if (req.user?.tenantId && req.user?.crossTenantRead !== true) {
      return res.json({ tenants: [req.user.tenantId] });
    }
    return res.json({ tenants: getKnownTenantIds() });
  } catch (err) {
    req.log?.error('[admin/users/tenants]', err);
    return res.status(500).json({ error: 'Failed to fetch tenants' });
  }
});

router.get('/', requireReadUsers, handlers.listUsers);
router.get('/search', requireReadUsers, handlers.searchUsers);
/**
 * Cria conta local pelo painel. Mesmo gate de escrita do delete (`requireManageUsers`);
 * a chave do deploy, a empresa da conta e a unicidade do e-mail são decididas no
 * handler.
 */
router.post('/', requireManageUsers, handlers.createUser);
/**
 * Mutação privilegiada: promove/rebaixa papel e status de Admin Global. Mesmo gate
 * do delete (`requireManageUsers`) — quem pode remover uma conta pode mudar o papel
 * dela. A regra de QUEM pode mexer em QUEM (empresa do alvo, status global, último
 * admin global, própria conta) é decidida no handler, não aqui.
 */
router.patch('/:id/role', requireManageUsers, handlers.updateUserRole);
router.delete('/:id', requireManageUsers, handlers.deleteUser);

module.exports = router;
