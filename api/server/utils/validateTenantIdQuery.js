const { isValidTenantId, TENANT_ID_ERROR_MESSAGE } = require('@librechat/data-schemas');

/**
 * Rejects a malformed `?tenantId=` before any handler builds a query around it.
 * Mount it as route-level middleware; a pinned tenant admin's own tenantId comes
 * from the JWT and is not validated here.
 *
 * O array (`?tenantId=a&tenantId=b`) é rejeitado explicitamente: `typeof` de um
 * array é `'object'`, então ele atravessava a validação, e adiante
 * `resolveTenantScope` o reduzia a string vazia — resultado, um pedido de DUAS
 * empresas respondia com o total de TODAS, sem erro. Não é vazamento (o plugin
 * de isolamento segue escopando o ator pinado), é resposta enganosa. Mesma
 * classe de bug já fechada do lado de Usuários (`packages/api/src/admin/users.ts`).
 *
 * Esta é a política ESTRITA, compartilhada por `routes/admin/analytics.js` e
 * `routes/admin/audit-logs`. Ela vive aqui, e não copiada em cada rota, porque
 * a mesma regra duplicada já custou bugs neste módulo — ver o comentário sobre
 * `resolveTenantScope` divergir em três lugares em `tenantScope.js`.
 *
 * ⚠️ `routes/admin/presence.js` tem DE PROPÓSITO uma política permissiva para o
 * mesmo parâmetro (degrada em vez de responder 400). Aquilo é decisão de produto
 * registrada no próprio arquivo, não um bug e não uma cópia desatualizada desta
 * função: não unifique as duas sem uma decisão de produto explícita.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function validateTenantIdQuery(req, res, next) {
  const q = req.query?.tenantId;
  if (Array.isArray(q)) {
    return res.status(400).json({ message: TENANT_ID_ERROR_MESSAGE });
  }
  if (typeof q === 'string' && q.trim() && !isValidTenantId(q.trim())) {
    return res.status(400).json({ message: TENANT_ID_ERROR_MESSAGE });
  }
  next();
}

module.exports = { validateTenantIdQuery };
