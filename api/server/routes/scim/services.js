const mongoose = require('mongoose');
const {
  createScimUserService,
  createScimGroupService,
  resolveTenant,
  parseTenantGroupMap,
} = require('@librechat/api');
const { logger, runAsSystem, getTenantId, SYSTEM_TENANT_ID } = require('@librechat/data-schemas');
const {
  createUser,
  updateUser,
  deleteGroup,
  setUserTenantId,
  analyzeGroupMembershipTenants,
  invalidateGroupMembershipCache,
} = require('~/models');
const { User, Group } = require('~/db/models');
const { getAppConfig } = require('~/server/services/Config');

const SAFE_USER_FIELDS = 'name email idOnTheSource active createdAt updatedAt';

let services;

/**
 * Resolve o tenant dono do grupo pelo sinal mais forte disponível: primeiro o
 * contexto de um token SCIM tenant-scoped; apenas tokens compartilhados caem
 * para `TENANT_GROUP_MAP`. O sentinel interno de sistema nunca é persistido.
 * Devolve `null` quando nenhuma fonte resolve, sem inventar tenant.
 */
function normalizeTenantId(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const tenantId = value.trim();
  return tenantId.toLowerCase() === SYSTEM_TENANT_ID.toLowerCase() ? null : tenantId;
}

function hasScopedScimTenant() {
  return normalizeTenantId(getTenantId()) != null;
}

async function runWithScimGroupAccess(operation) {
  if (hasScopedScimTenant()) {
    return await operation();
  }
  return await runAsSystem(async () => await operation());
}

function resolveGroupTenantId(name) {
  const contextTenantId = normalizeTenantId(getTenantId());
  if (contextTenantId) {
    return contextTenantId;
  }
  if (!name) {
    return null;
  }
  const config = {
    domainMap: {},
    groupMap: parseTenantGroupMap(process.env.TENANT_GROUP_MAP),
  };
  const resolution = resolveTenant({ groupNames: [name] }, config);
  return normalizeTenantId(resolution.tenantId);
}

function getScimTenantResolution(name) {
  const hasScopedToken = hasScopedScimTenant();
  const tenantId = resolveGroupTenantId(name);
  let source = 'scim-unresolved';
  if (hasScopedToken) {
    source = 'scim-token';
  } else if (tenantId) {
    source = 'scim-name';
  }
  return { tenantId, source };
}

function logScimTenantResolution({ groupId, source, previousTenantId, tenantId, mismatchCount }) {
  logger.info('[scim] tenant resolution', {
    actor: source,
    origin: source,
    groupId: String(groupId),
    previousTenantId: previousTenantId ?? null,
    newTenantId: tenantId ?? null,
    tenantState: tenantId ? 'resolved' : 'unresolved',
    mismatchCount,
  });
}

async function filterGroupMemberIds({ groupId, memberIds, tenantId, preserveMemberIds = [] }) {
  if (!tenantId || !Array.isArray(memberIds) || memberIds.length === 0) {
    return { memberIds: memberIds ?? [], mismatchCount: 0 };
  }
  const analysis = await analyzeGroupMembershipTenants(memberIds, tenantId);
  const preserved = new Set(preserveMemberIds);
  const mismatched = new Set(
    analysis.mismatchedMembers
      .map((member) => member.memberId)
      .filter((memberId) => !preserved.has(memberId)),
  );
  const unresolved = new Set(
    analysis.unresolvedMemberIds.filter((memberId) => !preserved.has(memberId)),
  );
  if (mismatched.size > 0) {
    logger.warn('[scim] cross-tenant group members omitted', {
      groupId: groupId ? String(groupId) : null,
      tenantId,
      mismatchCount: mismatched.size,
    });
  }
  if (unresolved.size > 0) {
    logger.warn('[scim] ambiguous group members omitted', {
      groupId: groupId ? String(groupId) : null,
      tenantId,
      unresolvedCount: unresolved.size,
    });
  }
  const preservedMismatchCount = analysis.mismatchedMembers.length - mismatched.size;
  if (preservedMismatchCount > 0) {
    logger.warn('[scim] group membership tenant mismatch', {
      groupId: groupId ? String(groupId) : null,
      tenantId,
      mismatchCount: preservedMismatchCount,
    });
  }
  return {
    memberIds: memberIds.filter(
      (memberId) => !mismatched.has(memberId) && !unresolved.has(memberId),
    ),
    mismatchCount: preservedMismatchCount,
  };
}

/**
 * O cache de principals (v0.8.8) guarda os grupos de cada membro por empresa, e as
 * escritas do SCIM não passam pelos métodos de grupo que o invalidam — com token
 * compartilhado elas ainda rodam como sistema, fora da empresa do membro. Sem isto,
 * quem o IdP tirou do grupo seguia com o acesso herdado dele até o TTL do cache
 * (`USER_PRINCIPALS_CACHE_TTL_MS`). Invalida na empresa de antes e na de depois.
 */
async function invalidateScimGroupMembers(memberIds, tenantIds) {
  if (!Array.isArray(memberIds) || memberIds.length === 0) {
    return;
  }
  for (const tenantId of new Set(tenantIds.map(normalizeTenantId))) {
    await invalidateGroupMembershipCache(memberIds, tenantId);
  }
}

/**
 * Reavalia a empresa dos membros após uma mudança de associação de grupo.
 *
 * Sem isto, quem entra num grupo de empresa depois do backfill nunca recebe
 * `tenantId`. Só grava em quem ainda não tem — a cascata trata `tenantId`
 * existente como autoritativo.
 *
 * Nunca lança: uma falha aqui não pode derrubar o provisionamento.
 */
async function reconcileTenantForMembers(memberIds) {
  if (!memberIds || memberIds.length === 0) {
    return;
  }
  const config = {
    domainMap: (() => {
      try {
        return JSON.parse(process.env.TENANT_DOMAIN_MAP || '{}');
      } catch {
        return {};
      }
    })(),
    groupMap: parseTenantGroupMap(process.env.TENANT_GROUP_MAP),
  };

  /**
   * `memberIds` segue a convenção `idOnTheSource || _id`: para grupos
   * provisionados via Entra/SCIM, a maioria dos valores é ID externo (string
   * não-ObjectId), não `_id` do Mongo. Mongoose faz cast do valor de `_id`
   * antes de consultar — um único ID externo no `$in` de `_id` derruba a
   * busca inteira com CastError. Mesmo padrão de `findUsersByMemberIds`
   * (abaixo): filtra o subconjunto válido como ObjectId antes de usá-lo em
   * `_id`, e usa a lista crua (sem filtrar) em `idOnTheSource`.
   */
  const objectIds = memberIds.filter((m) => mongoose.isValidObjectId(m));

  try {
    await runAsSystem(async () => {
      const users = await User.find(
        { $or: [{ idOnTheSource: { $in: memberIds } }, { _id: { $in: objectIds } }] },
        '_id email tenantId idOnTheSource',
      ).lean();

      for (const user of users) {
        if (user.tenantId) {
          continue;
        }
        try {
          const memberKey = user.idOnTheSource || user._id.toString();
          const groups = await Group.find({ memberIds: memberKey }, 'name tenantId').lean();
          const explicitTenantIds = [
            ...new Set(groups.map((group) => normalizeTenantId(group.tenantId)).filter(Boolean)),
          ];
          if (explicitTenantIds.length > 1) {
            logger.warn('[scim] tenant reconciliation skipped: conflicting group tenants', {
              userId: user._id.toString(),
              tenantCount: explicitTenantIds.length,
            });
            continue;
          }

          const tenantId =
            explicitTenantIds[0] ??
            normalizeTenantId(
              resolveTenant(
                { email: user.email, groupNames: groups.map((group) => group.name) },
                config,
              ).tenantId,
            );
          if (tenantId) {
            await setUserTenantId(user._id, tenantId);
          }
        } catch (error) {
          logger.warn(`[scim] falha ao reavaliar empresa do usuário ${user._id}`, error);
        }
      }
    });
  } catch (error) {
    logger.warn('[scim] falha ao reavaliar empresa dos membros', error);
  }
}

function buildServices() {
  const User = mongoose.models.User;
  const Group = mongoose.models.Group;

  const users = createScimUserService({
    findUsers: (query, skip, limit) =>
      User.find(query, SAFE_USER_FIELDS).skip(skip).limit(limit).lean(),
    countUsers: (query) => User.countDocuments(query),
    findUserById: async (id) =>
      mongoose.isValidObjectId(id) ? await User.findById(id, SAFE_USER_FIELDS).lean() : null,
    findOneUser: (query) => User.findOne(query, SAFE_USER_FIELDS).lean(),
    createUser: async (data) => {
      const appConfig = await getAppConfig();
      return await createUser(data, appConfig?.balance, true, true);
    },
    updateUser: (id, data) => updateUser(id, data),
  });

  const groups = createScimGroupService({
    findGroups: (query, skip, limit) =>
      runWithScimGroupAccess(async () => await Group.find(query).skip(skip).limit(limit).lean()),
    countGroups: (query) => runWithScimGroupAccess(async () => await Group.countDocuments(query)),
    findGroupById: async (id) =>
      mongoose.isValidObjectId(id)
        ? await runWithScimGroupAccess(
            async () => await Group.findOne({ _id: id, source: 'scim' }).lean(),
          )
        : null,
    createGroup: async (data) => {
      const resolution = getScimTenantResolution(data.name);
      const filtered = await filterGroupMemberIds({
        memberIds: data.memberIds,
        tenantId: resolution.tenantId,
      });
      const tenantResolution = {
        source: resolution.source,
        checkedAt: new Date(),
        mismatchCount: filtered.mismatchCount,
      };
      const doc = await runWithScimGroupAccess(
        async () =>
          await Group.create({
            ...data,
            memberIds: filtered.memberIds,
            ...(resolution.tenantId ? { tenantId: resolution.tenantId } : {}),
            tenantResolution,
          }),
      );
      logScimTenantResolution({
        groupId: doc._id,
        source: resolution.source,
        previousTenantId: null,
        tenantId: resolution.tenantId,
        mismatchCount: filtered.mismatchCount,
      });
      await invalidateScimGroupMembers(filtered.memberIds, [resolution.tenantId]);
      await reconcileTenantForMembers(filtered.memberIds);
      return doc.toObject();
    },
    updateGroup: async (id, data) => {
      const existing = await runWithScimGroupAccess(
        async () => await Group.findOne({ _id: id, source: 'scim' }).lean(),
      );
      if (!existing) {
        return null;
      }

      const previousTenantId = normalizeTenantId(existing.tenantId);
      const resolution = data.name ? getScimTenantResolution(data.name) : null;
      const resolvedTenantId = resolution?.tenantId ?? null;
      const tenantChanged = Boolean(resolvedTenantId && resolvedTenantId !== previousTenantId);
      const effectiveTenantId = resolvedTenantId || previousTenantId;
      const patch = { ...data };

      let membershipMismatchCount;
      if (Array.isArray(data.memberIds)) {
        const filtered = await filterGroupMemberIds({
          groupId: id,
          memberIds: data.memberIds,
          tenantId: effectiveTenantId,
          preserveMemberIds: existing.memberIds ?? [],
        });
        patch.memberIds = filtered.memberIds;
        membershipMismatchCount = filtered.mismatchCount;
        if (!tenantChanged && existing.tenantResolution) {
          patch.tenantResolution = {
            ...existing.tenantResolution,
            mismatchCount: membershipMismatchCount,
          };
        }
      }

      let expectedMismatchCount = 0;
      if (tenantChanged) {
        if (membershipMismatchCount == null) {
          const beforeUpdateAnalysis = await analyzeGroupMembershipTenants(
            existing.memberIds ?? [],
            resolvedTenantId,
          );
          membershipMismatchCount = beforeUpdateAnalysis.mismatchedMembers.length;
        }
        expectedMismatchCount = membershipMismatchCount;
        patch.tenantId = resolvedTenantId;
        patch.tenantResolution = {
          source: resolution.source,
          checkedAt: new Date(),
          mismatchCount: expectedMismatchCount,
          ...(previousTenantId ? { previousTenantId } : {}),
        };
      }

      const persistGroupUpdate = async () =>
        await Group.findOneAndUpdate(
          { _id: id, source: 'scim' },
          { $set: patch },
          { new: true },
        ).lean();
      let updated = tenantChanged
        ? await runAsSystem(persistGroupUpdate)
        : await runWithScimGroupAccess(persistGroupUpdate);
      if (!updated) {
        return null;
      }
      if (Array.isArray(patch.memberIds) || tenantChanged) {
        await invalidateScimGroupMembers(
          [...(existing.memberIds ?? []), ...(updated.memberIds ?? [])],
          [previousTenantId, updated.tenantId],
        );
      }

      if (tenantChanged) {
        let mismatchCount = expectedMismatchCount;
        try {
          const analysis = await analyzeGroupMembershipTenants(
            updated.memberIds ?? [],
            resolvedTenantId,
          );
          mismatchCount = analysis.mismatchedMembers.length;
          if (mismatchCount !== expectedMismatchCount) {
            const corrected = await runAsSystem(
              async () =>
                await Group.findOneAndUpdate(
                  { _id: id, source: 'scim' },
                  { $set: { 'tenantResolution.mismatchCount': mismatchCount } },
                  { new: true },
                ).lean(),
            );
            updated = corrected ?? updated;
          }
        } catch (error) {
          logger.warn('[scim] post-update tenant analysis failed', {
            groupId: String(id),
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (mismatchCount > 0) {
          logger.warn('[scim] group membership tenant mismatch', {
            groupId: String(id),
            tenantId: resolvedTenantId,
            mismatchCount,
          });
        }
        logScimTenantResolution({
          groupId: id,
          source: resolution.source,
          previousTenantId,
          tenantId: resolvedTenantId,
          mismatchCount,
        });
      }

      let reconciliationMemberIds = [];
      if (Array.isArray(patch.memberIds)) {
        reconciliationMemberIds = patch.memberIds;
      } else if (data.name) {
        reconciliationMemberIds = updated.memberIds ?? [];
      }
      if (reconciliationMemberIds.length > 0) {
        await reconcileTenantForMembers(reconciliationMemberIds);
      }
      return updated;
    },
    deleteGroup: async (id) => {
      const deleted = await runWithScimGroupAccess(async () => await deleteGroup(id));
      if (deleted) {
        await invalidateScimGroupMembers(deleted.memberIds, [deleted.tenantId]);
      }
    },
    findUsersByMemberIds: (memberIds) => {
      const objectIds = memberIds.filter((m) => mongoose.isValidObjectId(m));
      return runWithScimGroupAccess(
        async () =>
          await User.find(
            { $or: [{ idOnTheSource: { $in: memberIds } }, { _id: { $in: objectIds } }] },
            SAFE_USER_FIELDS,
          ).lean(),
      );
    },
    /**
     * A decisão de membership pertence ao grupo, porque tokens compartilhados
     * não têm contexto de tenant e nomes mapeados ainda precisam da mesma
     * proteção. Esta leitura resolve somente a referência SCIM; create/update
     * sempre passam por `filterGroupMemberIds`, que reutiliza a análise batch
     * canônica antes de persistir qualquer associação.
     */
    findUserById: async (id) => {
      if (!mongoose.isValidObjectId(id)) {
        return null;
      }
      return await runAsSystem(async () => await User.findById(id, SAFE_USER_FIELDS).lean());
    },
  });

  return { users, groups };
}

function getScimServices() {
  if (!services) {
    services = buildServices();
  }
  return services;
}

module.exports = { getScimServices };
