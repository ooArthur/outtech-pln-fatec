const { createAdminPanelPolicyHandlers, decidePanelArea } = require('@librechat/api');
const { logger, isGlobalAdmin } = require('@librechat/data-schemas');
const { invalidateConfigCaches } = require('~/server/services/Config');
const { recordAdminAudit } = require('~/server/services/AdminAuditLog');
const db = require('~/models');

/**
 * Instância ÚNICA da política de áreas no processo.
 *
 * Existe aqui, e não em cada rota, para que a rota `/api/admin/panel-policy`, os
 * handlers de Config e o upload de asset de Personalização compartilhem a mesma
 * leitura e a mesma fonte da verdade. Duas instâncias significariam duas leituras
 * por request e, pior, a chance de divergirem se uma ganhasse cache e a outra não.
 */
const panelPolicy = createAdminPanelPolicyHandlers({
  findConfigByPrincipal: db.findConfigByPrincipal,
  patchConfigFields: db.patchConfigFields,
  recordAudit: recordAdminAudit,
  invalidateConfigCaches,
});

/**
 * Middleware que barra o ator sem alçada sobre uma área do painel.
 *
 * Para rotas cujo alvo é uma área INTEIRA, não uma seção de config — o caso do
 * `POST /api/admin/branding/asset`, que grava imagem de Personalização sem passar
 * pelos handlers genéricos de Config e, sem isto, seria o furo restante: o admin
 * de empresa não altera o texto da marca, mas trocaria o logotipo da plataforma.
 *
 * Roda depois de `requireCapability`, mesma ordem dos handlers de Config: a
 * capability diz se sabe mexer, a área diz se tem alçada.
 */
function requireAreaAllowed(area) {
  return async function areaGuard(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const decision = await decidePanelArea({
      area,
      isGlobal: isGlobalAdmin(req.user),
      getRestrictions: panelPolicy.getRestrictions,
    });

    if (decision.allowed) {
      return next();
    }

    /* Log sem o corpo da requisição: a negativa é o fato auditável, e aqui o corpo
     * é um arquivo binário. */
    logger.warn(
      `[areaRestrictions] AREA_RESTRICTED area=${area} actor=${req.user.id} tenant=${
        req.user.tenantId ?? '-'
      }`,
    );
    return res.status(403).json({ code: 'AREA_RESTRICTED', area });
  };
}

module.exports = { requireAreaAllowed, getAreaRestrictions: panelPolicy.getRestrictions };
