const path = require('path');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const { resolveBudget, usdToTokenCredits } = require('@librechat/api');

require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const connect = require('./connect');

const { User, Balance, BudgetPolicy, Group } = require('~/db/models');
const { pickMostGenerousGroupPolicy } = require('~/models/budgetSync');

/**
 * Loads every policy level once so the offline materializer uses the same
 * user -> group -> tenant -> global cascade as the runtime.
 *
 * `BudgetPolicy` intentionally does not apply tenant isolation (see
 * `packages/data-schemas/src/models/budgetPolicy.ts`): the global policy has
 * no tenantId and must remain visible. `runAsSystem` also lets this script run
 * safely when strict tenant isolation is enabled without an active context.
 */
async function loadPolicies() {
  return runAsSystem(async () => {
    const all = await BudgetPolicy.find({}).lean();
    const global = all.find((p) => p.scope === 'global') || null;
    const byTenant = new Map();
    const byUser = new Map();
    const byGroup = new Map();
    for (const policy of all) {
      if (policy.scope === 'tenant' && policy.tenantId) {
        byTenant.set(policy.tenantId, policy);
      }
      if (policy.scope === 'user' && policy.userId) {
        byUser.set(policy.userId.toString(), policy);
      }
      if (policy.scope === 'group' && policy.groupId) {
        const groupId = policy.groupId.toString();
        const policies = byGroup.get(groupId) || [];
        policies.push(policy);
        byGroup.set(groupId, policies);
      }
    }
    return { global, byTenant, byUser, byGroup };
  });
}

async function loadGroupsByMember() {
  return runAsSystem(async () => {
    const groups = await Group.find({}, '_id tenantId memberIds').lean();
    const byMember = new Map();
    for (const group of groups) {
      for (const memberId of group.memberIds || []) {
        const memberGroups = byMember.get(memberId) || [];
        memberGroups.push(group);
        byMember.set(memberId, memberGroups);
      }
    }
    return byMember;
  });
}

async function materializeBudget({ apply = false } = {}) {
  await connect();

  const { global, byTenant, byUser, byGroup } = await loadPolicies();
  const groupsByMember = await loadGroupsByMember();
  logger.info('[materialize-budget] iniciando', {
    apply,
    temGlobal: !!global,
    politicasPorEmpresa: byTenant.size,
    politicasPorUsuario: byUser.size,
    politicasPorGrupo: byGroup.size,
  });

  const users = await runAsSystem(async () =>
    User.find({}, '_id email tenantId idOnTheSource').lean(),
  );
  const existing = new Set(
    (await runAsSystem(async () => Balance.find({}, 'user').lean())).map((b) => b.user.toString()),
  );

  const planned = [];
  const skippedUnlimited = [];
  const skippedExisting = [];
  let created = 0;

  for (const user of users) {
    const id = user._id.toString();
    if (existing.has(id)) {
      /* Existing balances are intentionally preserved. Runtime sync owns
       * policy changes and monthly rollover and now performs OCC-aware writes;
       * this offline bootstrap must not overwrite already-accounted spending. */
      skippedExisting.push(user.email || id);
      continue;
    }

    const memberKey = user.idOnTheSource || id;
    const groups = (groupsByMember.get(memberKey) || []).filter(
      (group) => (group.tenantId ?? null) === (user.tenantId ?? null),
    );
    const groupPolicies = groups.flatMap((group) => byGroup.get(group._id.toString()) || []);
    const group = pickMostGenerousGroupPolicy(groupPolicies);

    const resolution = resolveBudget({
      user: byUser.get(id),
      group,
      tenant: user.tenantId ? byTenant.get(user.tenantId) : null,
      global,
    });

    if (resolution.unlimited) {
      skippedUnlimited.push(user.email || id);
      continue;
    }

    const credits = usdToTokenCredits(resolution.limitUsd ?? 0);
    planned.push({ email: user.email, credits, via: resolution.source });

    if (apply) {
      const result = await runAsSystem(async () =>
        Balance.updateOne(
          { user: user._id },
          {
            $setOnInsert: {
              user: user._id,
              tokenCredits: credits,
              periodLimit: credits,
              lastPeriodReset: new Date(),
              ...(user.tenantId ? { tenantId: user.tenantId } : {}),
            },
          },
          { upsert: true },
        ),
      );
      /* Conta gravação CONFIRMADA, não intenção: o operador roda isto uma vez
       * contra produção e trata este log como o registro do que aconteceu. */
      if ((result?.upsertedCount ?? 0) > 0) {
        created += 1;
      }
    }
  }

  logger.info('[materialize-budget] resumo', {
    totalUsuarios: users.length,
    jaTinhamBalance: skippedExisting.length,
    unlimitedExplicito: skippedUnlimited.length,
    wouldCreate: planned.length,
    created: apply ? created : 0,
  });

  if (planned.length > 0) {
    logger.info(
      `[materialize-budget] ${apply ? 'criados' : 'seriam criados'}:\n` +
        planned.map((p) => `  ${p.email} -> ${p.credits} créditos (via ${p.via})`).join('\n'),
    );
  }
  if (skippedUnlimited.length > 0) {
    logger.info(
      `[materialize-budget] unlimited explícito, sem Balance (${skippedUnlimited.length}):\n  ` +
        skippedUnlimited.join('\n  '),
    );
  }
  if (skippedExisting.length > 0) {
    logger.info(
      `[materialize-budget] Balance existente preservado (${skippedExisting.length}):\n  ` +
        skippedExisting.join('\n  '),
    );
  }
  if (!apply) {
    logger.info('[materialize-budget] DRY-RUN. Nada foi gravado. Rode com --apply para gravar.');
  }

  return {
    wouldCreate: planned.length,
    created,
    skippedUnlimited: skippedUnlimited.length,
    skippedExisting: skippedExisting.length,
  };
}

if (require.main === module) {
  materializeBudget({ apply: process.argv.includes('--apply') })
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error('[materialize-budget] falhou', err);
      process.exit(1);
    });
}

module.exports = materializeBudget;
