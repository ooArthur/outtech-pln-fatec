const { logger, runAsSystem } = require('@librechat/data-schemas');
const { resolveTenant, parseTenantGroupMap } = require('@librechat/api');
const { Group, User } = require('~/db/models');

/**
 * Configuração da cascata de empresa, lida do ambiente.
 *
 * Mesmas duas variáveis que o backfill (`config/backfill-tenant.js`) e o
 * gatilho do SCIM (`routes/scim/services.js`) já usam — a intenção é que as
 * três superfícies concordem sobre a empresa de uma pessoa. JSON malformado
 * degrada para mapa vazio em vez de estourar: perder um degrau numa tela de
 * leitura é ruim, derrubar a rota é pior.
 *
 * @returns {{ domainMap: Record<string, string>, groupMap: Record<string, string> }}
 */
function loadTenantResolveConfig() {
  let domainMap = {};
  try {
    domainMap = JSON.parse(process.env.TENANT_DOMAIN_MAP || '{}');
  } catch {
    logger.warn('[tenantResolution] TENANT_DOMAIN_MAP invalido, seguindo com mapa vazio');
  }
  return {
    domainMap,
    groupMap: parseTenantGroupMap(process.env.TENANT_GROUP_MAP),
  };
}

/**
 * Índice "chave de membro" → nomes dos grupos daquele membro.
 *
 * `Group.memberIds` NÃO guarda o `_id`: segue a convenção `idOnTheSource ||
 * _id` (ver `packages/api/src/scim/service/groups.ts`, `memberIdOf`, e
 * `packages/data-schemas/src/methods/userGroup.ts`). Indexar por `_id`
 * deixaria de fora exatamente os usuários provisionados via SCIM/Entra — que
 * são justamente os que este código existe para encontrar.
 *
 * @param {Array<{ name?: string, memberIds?: string[] }>} groups
 * @returns {Map<string, string[]>}
 */
function buildGroupIndex(groups) {
  const index = new Map();
  for (const group of groups) {
    if (!group?.name) {
      continue;
    }
    for (const memberId of group.memberIds ?? []) {
      const names = index.get(memberId);
      if (names) {
        names.push(group.name);
      } else {
        index.set(memberId, [group.name]);
      }
    }
  }
  return index;
}

/**
 * Monta, com UMA leitura de grupos, um resolvedor de empresa em memória.
 *
 * Existe porque `User.tenantId` só é carimbado no login (a strategy do SAML) e
 * pelo backfill: quem foi provisionado por SCIM e nunca logou tem
 * `tenantId: null` e desaparece de qualquer filtro por empresa. A verdade que
 * sobra é a associação de grupo.
 *
 * A ordem da cascata (tenantId gravado → domínio de e-mail → grupo de empresa)
 * vem de `resolveTenant` (`packages/api/src/tenant/resolve.ts`), a MESMA função
 * do backfill e do SCIM. Reimplementar a ordem aqui criaria duas respostas
 * possíveis para "de que empresa é esta pessoa", e a tela passaria a discordar
 * do resto da plataforma.
 *
 * Os grupos são lidos sob `runAsSystem`: `Group` aplica `applyTenantIsolation`,
 * então dentro do contexto de um ator com empresa a leitura só devolveria os
 * grupos daquela empresa (ou lançaria, sob `TENANT_ISOLATION_STRICT`) — e o
 * degrau de grupo evaporaria em silêncio. Ler todos os grupos NÃO alarga o que
 * o ator enxerga: quem decide isso é o filtro por empresa resolvida no chamador.
 *
 * @returns {Promise<{
 *   resolve: (user: { _id?: unknown, email?: string | null, tenantId?: string | null,
 *                     idOnTheSource?: string | null }) =>
 *     { tenantId: string | null, source: 'existing' | 'domain' | 'group' | 'none' },
 * }>}
 */
async function buildTenantCompanyResolver() {
  const config = loadTenantResolveConfig();

  /* Sem mapa de grupos configurado o degrau está desligado e `resolveTenant`
   * ignoraria os nomes — ler a coleção inteira de grupos seria trabalho puro
   * jogado fora a cada requisição. */
  const groups =
    Object.keys(config.groupMap).length > 0
      ? await runAsSystem(async () => Group.find({}, 'name memberIds').lean())
      : [];
  const groupNamesByMemberId = buildGroupIndex(groups);

  return {
    resolve(user) {
      /* Mesma chave de `memberIds`: id externo quando existe, `_id` como
       * fallback (usuários locais / criados pelo painel). */
      const memberKey = user?.idOnTheSource || String(user?._id ?? '');
      return resolveTenant(
        {
          currentTenantId: user?.tenantId,
          email: user?.email,
          groupNames: groupNamesByMemberId.get(memberKey) ?? [],
        },
        config,
      );
    },
  };
}

/**
 * Projeção do conjunto de usuários de uma empresa.
 *
 * Superset do que cada chamador precisa, de propósito: `/overview` só quer
 * `role` e `createdAt` (para contar admins e cadastros recentes em memória, sem
 * três `countDocuments` extras), `/users` quer a linha inteira, e as duas
 * timelines só querem `_id`. O custo dominante é o NÚMERO de documentos, não a
 * largura deles, então uma projeção só evita duplicar este helper por chamador.
 *
 * `idOnTheSource` é a chave de `Group.memberIds` e não é opcional: sem ela o
 * degrau de grupo da cascata nunca casa, e quem veio do SCIM — exatamente a
 * população que este caminho existe para encontrar — desaparece em silêncio.
 */
const COMPANY_USER_FIELDS = 'name email role provider createdAt lastLogin tenantId idOnTheSource';

/**
 * Usuários de UMA empresa pela cascata COMPLETA (tenantId gravado → domínio de
 * e-mail → grupo de empresa), com o gate de isolamento aplicado.
 *
 * Existe porque filtrar `tenantId` cru subconta: o campo só é carimbado quando
 * havia contexto de empresa no momento da escrita, então quem foi provisionado
 * por SCIM e nunca logou não aparece — nem ele, nem as transações dele. Quem
 * precisa de uso/custo por empresa (`routes/admin/analytics.js`) filtra
 * `Transaction`/`Balance` por `user: { $in: ids }` a partir daqui, em vez de por
 * `tenantId` do próprio documento de transação.
 *
 * Mesma forma de `packages/api/src/admin/users.ts` (`listUsersByCompany`) e de
 * `routes/admin/budget.js` (`GET /usage`): duas leituras (a empresa carimbada
 * mais quem não tem empresa nenhuma), cascata, gate, e só então o resultado.
 *
 * @param {string} scopedTenant empresa já resolvida por `resolveTenantScope`.
 * @returns {Promise<Array<object>>} usuários da empresa, com `tenantId`
 *   sobrescrito pela empresa RESOLVIDA (igual a `budget.js`).
 */
async function resolveCompanyUsers(scopedTenant) {
  /* Fail-closed. Sem empresa, o gate abaixo não tem contra o que comparar e a
   * resposta honesta não é "todas as empresas", é erro: um chamador que caiu
   * aqui sem escopo tem um bug, e devolver a plataforma inteira o esconderia. */
  if (!scopedTenant) {
    throw new Error('[tenantResolution] resolveCompanyUsers requires a resolved company');
  }

  const [stampedUsers, unstampedUsers, tenantResolver] = await Promise.all([
    User.find({ tenantId: scopedTenant }, COMPANY_USER_FIELDS).lean(),
    /* `{ tenantId: null }` casa o campo nulo E o ausente, que é a semântica
     * desejada. `runAsSystem` é obrigatório: `User` aplica
     * `applyTenantIsolation` e, dentro do contexto de um ator com empresa, o
     * plugin injetaria `.where({ tenantId: 'empresa-a' })` por cima de
     * `{ tenantId: null }` — filtro contraditório, zero resultados, bug de volta
     * em silêncio. Isto NÃO alarga o que o ator enxerga: a leitura traz só quem
     * não tem empresa gravada, e o gate está logo abaixo. */
    runAsSystem(async () => User.find({ tenantId: null }, COMPANY_USER_FIELDS).lean()),
    /* Uma leitura de grupos por requisição, nunca uma por usuário. */
    buildTenantCompanyResolver(),
  ]);

  /* As duas leituras são disjuntas por construção — `tenantId` não pode ser ao
   * mesmo tempo um slug não-vazio e nulo — então concatenar não duplica linha. */
  const users = [];
  for (const candidate of [...stampedUsers, ...unstampedUsers]) {
    const company = tenantResolver.resolve(candidate).tenantId;
    /* GATE DE ISOLAMENTO. A cascata alarga QUEM é encontrado para uma empresa;
     * não pode alargar QUAIS empresas um ator alcança. O filtro do Mongo já
     * barra quem tem `tenantId` de outra empresa; este gate barra quem entrou
     * pela leitura dos sem-empresa e resolveu para outra (por domínio ou por
     * grupo). Incondicional de propósito: com escopo vazio a resposta certa é
     * NADA, nunca todas as empresas — mas escopo vazio já estourou acima. */
    if (company !== scopedTenant) {
      continue;
    }
    users.push({ ...candidate, tenantId: company });
  }
  return users;
}

/**
 * Empresa de CADA usuário de uma lista de ids, pela mesma cascata.
 *
 * Complementa `resolveCompanyUsers` (que responde "quem é desta empresa") para
 * quem precisa do inverso: "de que empresa é cada um destes". Existe para os
 * relatórios que quebram TODAS as empresas de uma vez — eles partem das
 * transações sem carimbo, agrupadas por dono, e precisam mapear esse punhado de
 * donos para empresas.
 *
 * O custo é proporcional ao número de ids pedidos, não ao tamanho da base: só
 * entram aqui os donos de transações SEM empresa carimbada, que é o resíduo
 * (3 de 3.840 usuários em produção, medido em 2026-09-18). Era a premissa de
 * custo que fazia esses relatórios parecerem caros de corrigir — resolver a
 * empresa de todo mundo seria caro, resolver a do resíduo não é.
 *
 * Sem `runAsSystem` de propósito: o único chamador é a visão global do admin sem
 * empresa, que não tem contexto de isolamento ativo — o plugin não injeta nada
 * ali. Envolver em contexto de sistema esconderia uma mudança futura de chamador.
 *
 * @param {Array<unknown>} userIds
 * @returns {Promise<Map<string, string | null>>} id do usuário → empresa resolvida
 */
async function resolveCompaniesForUserIds(userIds) {
  const ids = (userIds ?? []).filter(Boolean);
  if (ids.length === 0) {
    return new Map();
  }
  const [users, tenantResolver] = await Promise.all([
    User.find({ _id: { $in: ids } }, COMPANY_USER_FIELDS).lean(),
    buildTenantCompanyResolver(),
  ]);
  return new Map(users.map((user) => [String(user._id), tenantResolver.resolve(user).tenantId]));
}

module.exports = {
  buildTenantCompanyResolver,
  buildGroupIndex,
  loadTenantResolveConfig,
  resolveCompanyUsers,
  resolveCompaniesForUserIds,
  COMPANY_USER_FIELDS,
};
