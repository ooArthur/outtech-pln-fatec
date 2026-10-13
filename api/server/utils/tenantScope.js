const { isValidTenantId, isGlobalAdmin } = require('@librechat/data-schemas');

/**
 * Tenant admins are pinned to their tenant; global admins may filter by query.
 *
 * A pinned actor's own tenant wins — the query parameter is ignored outright, so
 * a company admin can never reach another company's data by passing
 * `?tenantId=other`. Only an actor with no tenant may pick a company, and only
 * after `isValidTenantId` accepts it. An absent, blank or invalid value means
 * "all companies", not an error — callers that want a 400 on a malformed query
 * add their own validation middleware in front of this (see
 * `validateTenantIdQuery` in `routes/admin/analytics.js`).
 *
 * EXCEÇÃO — `crossTenantRead`. O schema documenta um shape legítimo em que
 * `tenantId` E `crossTenantRead: true` coexistem: é o "admin global", que enxerga
 * todas as empresas na LEITURA e continua escrevendo apenas na própria
 * (`packages/data-schemas/src/schema/user.ts`). Pinar esse ator pelo `tenantId`
 * dele apagava metade do contrato — ele perdia a visão global em silêncio, e a
 * tela mostrava uma contagem menor e plausível, sem indicar filtro. Para ele a
 * query decide, igual a um ator sem empresa.
 *
 * Isto alinha esta função com `packages/api/src/middleware/tenant.ts`, que já lê
 * `crossTenantRead === true` para montar o contexto de isolamento — as duas
 * passavam a discordar sobre quem é admin global.
 *
 * NÃO afeta escrita: todos os consumidores desta função são rotas `GET`
 * (analytics, budget `GET /usage`, presence, conversations, users). Os caminhos
 * de escrita usam outros resolvedores — `resolvePolicyScope` em `budget.js` e o
 * `resolveTenantScope` PRÓPRIO de `packages/api/src/admin/grants.ts`, que tem
 * assinatura diferente e não passa por aqui.
 *
 * Shared by every admin route that scopes data by company (analytics,
 * budget, presence, …) so the ordering above lives in exactly one place.
 *
 * `req.query` is optional-chained on purpose: Express always populates it, but
 * this helper is exported and called directly (unit tests, and
 * `resolvePresenceScope`), and a request object without `query` must degrade to
 * "no filter" instead of throwing. That degradation cannot widen access — a
 * pinned actor already returned above, and for an actor with no tenant "no
 * query" was always "all companies".
 *
 * @param {import('express').Request} req
 * @returns {string | undefined}
 */
function resolveTenantScope(req) {
  /* `isGlobalAdmin` é a definição canônica (`@librechat/data-schemas`,
   * `utils/tenant.ts`) — a checagem NÃO é reimplementada aqui de propósito: ela já
   * divergiu em três lugares uma vez, e cada divergência custou um bug.
   *
   * O teste de `tenantId` vem ANTES por um motivo: `isGlobalAdmin(undefined)` é
   * `false` (ator desconhecido não é admin global — fail-closed, que é o certo para
   * autorização), mas aqui "sem user" precisa degradar para "sem filtro", não para
   * um acesso a `req.user.tenantId` em `undefined`. */
  if (req.user?.tenantId && !isGlobalAdmin(req.user)) {
    return req.user.tenantId;
  }
  const q = req.query?.tenantId;
  const requested = typeof q === 'string' ? q.trim() : '';
  return requested && isValidTenantId(requested) ? requested : undefined;
}

module.exports = { resolveTenantScope };
