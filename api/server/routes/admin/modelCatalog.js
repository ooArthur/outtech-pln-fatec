const express = require('express');
const { SystemCapabilities } = require('@librechat/data-schemas');
const { createAdminModelCatalogHandlers, fetchCatalogSnapshot } = require('@librechat/api');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { getAppConfig } = require('~/server/services/Config');
const { requireJwtAuth } = require('~/server/middleware');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);

router.use(requireJwtAuth, requireAdminAccess);

/**
 * Inventário cru de modelos, por empresa dona.
 *
 * `baseOnly: true` é o ponto: o catálogo é o que o DEPLOY publicou, não a config
 * mesclada com override de empresa. Ler a mesclada traria de volta o recorte que esta
 * rota existe para contornar.
 *
 * A checagem de admin global fica no handler, não aqui, porque a resposta 403 dele é
 * parte do contrato testado.
 */
const handlers = createAdminModelCatalogHandlers({
  getAppConfig,
  fetchCatalogSnapshot,
});

router.get('/catalog', handlers.getModelCatalog);

module.exports = router;
