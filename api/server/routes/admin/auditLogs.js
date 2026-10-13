const express = require('express');
const { SystemCapabilities } = require('@librechat/data-schemas');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { requireJwtAuth } = require('~/server/middleware');
const { resolveTenantScope } = require('~/server/utils/tenantScope');
const { validateTenantIdQuery } = require('~/server/utils/validateTenantIdQuery');
const { listAdminAudit, auditEntriesToCsv } = require('~/server/services/AdminAuditLog');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);

// `validateTenantIdQuery` (política ESTRITA, compartilhada com analytics.js) roda
// ANTES dos handlers: sem ele, `?tenantId=a&tenantId=b` chegaria como array a
// `resolveTenantScope`, que o reduz a string vazia, e as DUAS empresas pedidas
// responderiam com TODAS — degradação silenciosa, não erro.
router.use(requireJwtAuth, requireAdminAccess, validateTenantIdQuery);

/** GET /api/admin/audit-logs — list admin audit entries (filterable). */
router.get('/', async (req, res) => {
  try {
    // `resolveTenantScope` decide o escopo e é o ÚNICO a decidir: o spread de
    // `req.query` vem antes para que um `?tenantId=` cru nunca alcance
    // `listAdminAudit` por fora dele. Ator pinado → sempre a própria empresa,
    // qualquer query ignorada. Admin global (`crossTenantRead`) → todas as
    // empresas, ou a escolhida via `?tenantId=`.
    const entries = await listAdminAudit({ ...req.query, tenantId: resolveTenantScope(req) });
    res.json({ entries });
  } catch (err) {
    req.log?.error('[admin/audit-logs] list', err);
    res.status(500).json({ message: 'Failed to fetch audit logs' });
  }
});

/** GET /api/admin/audit-logs/export — same filters, returns CSV payload. */
router.get('/export', async (req, res) => {
  try {
    // Mesmo escopo da listagem — ver o comentário em `GET /`. As duas rotas
    // precisam concordar: um export mais amplo que a tela seria um vazamento.
    const entries = await listAdminAudit({ ...req.query, tenantId: resolveTenantScope(req) });
    res.json({ csv: auditEntriesToCsv(entries) });
  } catch (err) {
    req.log?.error('[admin/audit-logs] export', err);
    res.status(500).json({ message: 'Failed to export audit logs' });
  }
});

module.exports = router;
