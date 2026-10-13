const express = require('express');
const {
  SystemCapabilities,
  isValidTenantId,
  TENANT_ID_ERROR_MESSAGE,
} = require('@librechat/data-schemas');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { requireJwtAuth } = require('~/server/middleware');
const { createScimToken, listScimTokens, revokeScimToken } = require('~/models');

const router = express.Router();
router.use(requireJwtAuth, requireCapability(SystemCapabilities.MANAGE_SCIM));

router.get('/', async (req, res) => {
  res.json(await listScimTokens(req.user.tenantId));
});

router.post('/', async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) {
    return res.status(400).json({ error: 'name is required' });
  }
  const bodyTenantId = typeof req.body?.tenantId === 'string' ? req.body.tenantId.trim() : '';
  if (bodyTenantId && !isValidTenantId(bodyTenantId)) {
    return res.status(400).json({ error: TENANT_ID_ERROR_MESSAGE });
  }
  // Tenant-scoped admins are pinned to their own tenant; global admins may
  // scope the token to any tenant (multi-empresa SCIM provisioning).
  const tenantId = req.user.tenantId || bodyTenantId || undefined;
  const { token, record } = await createScimToken({
    name,
    createdBy: req.user.id,
    tenantId,
  });
  res.status(201).json({ token, record });
});

router.delete('/:id', async (req, res) => {
  const revoked = await revokeScimToken(req.params.id, req.user.tenantId);
  if (!revoked) {
    return res.status(404).json({ error: 'token not found' });
  }
  res.json(revoked);
});

module.exports = router;
