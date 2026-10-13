/**
 * Canonical tenant slug contract, shared by every layer that accepts a
 * caller-supplied `tenantId` (admin grants, analytics filters, SCIM tokens).
 *
 * A slug is lowercase alphanumeric, may contain dots, underscores and hyphens
 * after the first character, and is at most 64 characters long.
 */
export const TENANT_ID_PATTERN: RegExp = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Human-readable message for a rejected tenant slug — reused across HTTP 400s. */
export const TENANT_ID_ERROR_MESSAGE: string =
  'tenantId must be lowercase letters, numbers, dots, underscores or hyphens (max 64 chars)';

/** True when `value` is a non-empty string matching the tenant slug contract. */
export function isValidTenantId(value: unknown): value is string {
  return typeof value === 'string' && TENANT_ID_PATTERN.test(value);
}

/** O mínimo que define um ator para fins de escopo por empresa. */
export interface TenantScopedActor {
  tenantId?: string | null;
  crossTenantRead?: boolean;
}

/**
 * Definição CANÔNICA de "admin global": ou não pertence a empresa nenhuma, ou
 * pertence a uma e carrega `crossTenantRead`.
 *
 * O segundo caso é um shape documentado no schema (`~/schema/user.ts`): lê todas
 * as empresas, escreve só na própria. Existe um lugar só para esta pergunta
 * porque a alternativa já custou caro — `resolveTenantScope`
 * (`api/server/utils/tenantScope.js`) e `grants.ts` pinavam esse ator e apagavam
 * metade do contrato, cada um por conta própria, e foi preciso corrigir nos dois.
 *
 * ⚠️ FRONTEIRA: isto responde "alcança todas as empresas", o que NÃO é o mesmo que
 * "pode escrever em todas". Quem decide o que a largura autoriza é o chamador:
 *
 * - Leitura de dados por empresa (analytics, budget, presence, listagem de
 *   usuários) e gestão de ADMINS: a largura vale, por decisão do dono do produto.
 * - `packages/api/src/admin/groups.ts` mantém de propósito uma checagem local mais
 *   estrita (`!req.user?.tenantId`), porque lá a mesma pergunta gateia ESCRITA —
 *   criar grupo em qualquer empresa, reatribuir `tenantId` de grupo, adicionar
 *   membro. Adotar esta definição lá transformaria uma flag de leitura em
 *   permissão de escrita ampla. Unificar exige auditar cada call site como leitura
 *   ou escrita; está registrado, não é descuido.
 */
export function isGlobalAdmin(actor?: TenantScopedActor | null): boolean {
  if (!actor) {
    return false;
  }
  return !actor.tenantId || actor.crossTenantRead === true;
}
