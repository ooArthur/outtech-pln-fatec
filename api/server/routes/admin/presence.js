const express = require('express');
const {
  logger,
  SystemCapabilities,
  isValidTenantId,
  TENANT_ID_ERROR_MESSAGE,
} = require('@librechat/data-schemas');
const { countOnline, countOnlineByTenant, getPresenceDeps } = require('@librechat/api');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { requireJwtAuth } = require('~/server/middleware');
const { resolveTenantScope } = require('~/server/utils/tenantScope');
const { User } = require('~/db/models');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);
const requireReadUsage = requireCapability(SystemCapabilities.READ_USAGE);

/**
 * Rejeita um `?tenantId=` malformado antes de virar chave de Redis. Mesma
 * política de `analytics.js` (aba irmã na mesma tela `/analytics`).
 *
 * Sobre `?tenantId=a&tenantId=b`, que chega como ARRAY: esta função não o barra
 * (`typeof []` é `'object'`, não `'string'`), e não precisa. Quem protege é
 * `resolvePresenceScope` logo abaixo — `resolveTenantScope` não aceita array como
 * slug, então a requisição cai no consolidado (`aggregate: true`) e a chave crua
 * `…presence:a,b`, que devolveria `{ online: 0 }` para uma empresa inexistente,
 * nunca é montada. Comportamento deliberado e coberto por teste
 * (`presence.test.js`, "trata ?tenantId= repetido (array) como ausente").
 *
 * Difere de `analytics.js`, que devolve 400 nesse caso: lá o array produzia um
 * NÚMERO errado em silêncio (o total de todas as empresas para quem pediu duas);
 * aqui produz a visão consolidada, que é o que "nenhuma empresa escolhida" já
 * significa. Unificar as duas políticas é decisão de produto, registrada no
 * backlog, não mudança de oportunidade.
 */
function validateTenantIdQuery(req, res, next) {
  const q = req.query.tenantId;
  if (typeof q === 'string' && q.trim() && !isValidTenantId(q.trim())) {
    return res.status(400).json({ message: TENANT_ID_ERROR_MESSAGE });
  }
  next();
}

router.use(requireJwtAuth, requireAdminAccess, requireReadUsage, validateTenantIdQuery);

/**
 * Escopo de empresa da presença: a mesma fronteira de analytics e budget, mais o único
 * sinal exclusivo desta rota.
 *
 * A decisão de fronteira — ator preso vence, query só é aceita se válida, ausência libera
 * o consolidado — vive em `resolveTenantScope` e **não é reimplementada aqui**. Antes era:
 * o mesmo código copiado linha por linha, com outro formato de retorno. Sendo lógica de
 * autorização, duas cópias não são só manutenção duplicada: uma correção aplicada numa e
 * esquecida na outra divergiria silenciosamente a fronteira entre a presença e o resto do
 * painel.
 *
 * `aggregate` é o que sobra de próprio: só esta rota devolve o consolidado por empresa
 * quando ninguém filtrou. Ele é derivado, não decidido — é exatamente "não há empresa
 * resolvida".
 */
function resolvePresenceScope(req) {
  const tenantId = resolveTenantScope(req);
  return tenantId ? { tenantId, aggregate: false } : { tenantId: null, aggregate: true };
}

router.get('/', async (req, res) => {
  try {
    const deps = getPresenceDeps();
    const now = Date.now();
    const scope = resolvePresenceScope(req);

    if (!scope.aggregate) {
      const online = await countOnline(deps, { tenantId: scope.tenantId, now });
      return res.json({ online });
    }

    /* `distinct` omite o campo ausente, então quem nunca recebeu tenantId
     * não apareceria. O balde "sem empresa" entra sempre — visível, não
     * silenciosamente excluído. */
    const distinct = await User.distinct('tenantId');
    const tenantIds = [...distinct.filter(Boolean), null];
    const byTenant = await countOnlineByTenant(deps, { tenantIds, now });
    const online =
      byTenant === null ? null : Object.values(byTenant).reduce((sum, n) => sum + n, 0);

    return res.json({ online, byTenant });
  } catch (error) {
    logger.error('[admin/presence] falhou', error);
    return res.status(500).json({ error: 'Failed to read presence' });
  }
});

module.exports = router;
module.exports.resolvePresenceScope = resolvePresenceScope;
