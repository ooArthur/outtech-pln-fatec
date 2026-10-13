const { runAsSystem } = require('@librechat/data-schemas');
const { syncUserBudget } = require('@librechat/api');
const { BudgetPolicy, User, Group } = require('~/db/models');

/**
 * Escolhe a política de grupo MAIS GENEROSA entre as dos grupos do usuário
 * (decisão de produto 2a). "Mais generosa" = `unlimited` vence qualquer teto
 * numérico; entre tetos numéricos, o MAIOR vence. Um usuário em vários grupos
 * não deve ser restringido pelo grupo mais apertado — pertencer a um grupo
 * privilegiado libera.
 *
 * Recebe só políticas de grupos JÁ filtrados pela empresa do usuário (o
 * chamador garante o isolamento) — o desempate nunca pode olhar grupo de outra
 * empresa, senão o próprio desempate vira furo de tenant.
 */
function pickMostGenerousGroupPolicy(groupPolicies) {
  let best = null;
  for (const policy of groupPolicies) {
    if (!policy?.enabled) {
      continue;
    }
    if (policy.unlimited) {
      return policy; // ilimitado é o teto máximo possível — não há como superar
    }
    if (!best || (policy.monthlyLimitUsd ?? 0) > (best.monthlyLimitUsd ?? 0)) {
      best = policy;
    }
  }
  return best;
}

/**
 * Busca as políticas da cascata (usuário, GRUPO, empresa, global) para
 * `syncUserBudget`.
 *
 * Fonte única — usada por todo chokepoint de gasto real (`BaseClient`,
 * `chatV1`/`chatV2`) e pelos dois pontos de login (`auth.js`, `oauth.js`),
 * para não duplicar esta leitura em cinco lugares.
 *
 * As políticas de usuário/empresa/global saem numa única query (`$or`). O nível
 * de GRUPO custa duas leituras adicionais no caminho quente: uma para achar os
 * grupos do usuário (`Group.find({ memberIds })`) e a política de cada um. Elas
 * rodam só quando o usuário tem grupos — e o resultado é reduzido a UMA política
 * (a mais generosa) antes de entrar na cascata.
 *
 * ISOLAMENTO: os grupos são sempre filtrados pela empresa confiável do usuário
 * (`tenantId`). `Group` aplica `applyTenantIsolation`; sob `runAsSystem` o
 * plugin não filtra, então o filtro por `tenantId` é EXPLÍCITO aqui. Enquanto
 * o usuário ainda não tem empresa confiável, apenas grupos também sem empresa
 * podem casar — nunca ampliamos uma chave externa não global para todos os
 * tenants.
 *
 * As leituras rodam sob `runAsSystem`: o plugin `tenantIsolation` injeta
 * `.where({ tenantId })` quando há contexto de tenant ativo, e a política GLOBAL
 * (sem `tenantId`) ficaria invisível. `tenantId` deve ser obtido pelo chamador
 * com `getTenantId()` FORA deste wrapper e passado como argumento.
 *
 * Nota de custo: esta função NÃO faz cache — toda chamada bate no banco. Com
 * grupos, são até 3 queries por mensagem (cascata $or + grupos do usuário +
 * políticas de grupo). É custo real por mensagem, não escondido.
 */
async function findBudgetPolicies(userId, tenantId) {
  return runAsSystem(async () => {
    const or = [{ scope: 'global' }, { scope: 'user', userId }];
    if (tenantId) {
      or.push({ scope: 'tenant', tenantId });
    }
    const docs = await BudgetPolicy.find({ $or: or }).lean();

    /* Grupos do usuário, filtrados pela empresa dele. `memberIds` guarda
     * `idOnTheSource || _id`, então precisamos da chave certa do usuário. */
    const userDoc = await User.findOne({ _id: userId }, 'idOnTheSource').lean();
    const memberKey = userDoc?.idOnTheSource || String(userId);
    const groupFilter = { memberIds: memberKey, tenantId: tenantId ?? null };
    const groups = await Group.find(groupFilter, '_id').lean();

    let group = null;
    if (groups.length > 0) {
      const groupIds = groups.map((g) => g._id);
      const groupPolicies = await BudgetPolicy.find({
        scope: 'group',
        groupId: { $in: groupIds },
      }).lean();
      group = pickMostGenerousGroupPolicy(groupPolicies);
    }

    return {
      user: docs.find((doc) => doc.scope === 'user') || null,
      group,
      tenant: docs.find((doc) => doc.scope === 'tenant') || null,
      global: docs.find((doc) => doc.scope === 'global') || null,
    };
  });
}

/**
 * Monta o `syncBudget` que `checkBalance`/`createSetBalanceConfig` esperam:
 * uma função `() => Promise<void>` fechada sobre o usuário/tenant/leituras e
 * gravações de saldo do chamador. Cada call site só precisa fornecer
 * `findBalance`/`upsertBalance` (já disponíveis via `~/models` em todo
 * lugar) — a leitura de política é sempre a mesma, via `findBudgetPolicies`.
 */
function createSyncBudget({ userId, tenantId, findBalance, upsertBalance }) {
  return () =>
    syncUserBudget(
      { findPolicies: findBudgetPolicies, findBalance, upsertBalance },
      { userId, tenantId, now: new Date() },
    );
}

module.exports = { findBudgetPolicies, createSyncBudget, pickMostGenerousGroupPolicy };
