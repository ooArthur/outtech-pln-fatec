const express = require('express');
const { logger, SystemCapabilities, tenantStorage } = require('@librechat/data-schemas');
const {
  fetchLiveModelNames,
  checkGovernedModelId,
  getKnownTenantIds,
  isSingleTenantMode,
} = require('@librechat/api');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { requireJwtAuth } = require('~/server/middleware');
const permissionService = require('~/server/services/PermissionService');
const db = require('~/models');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);

router.use(requireJwtAuth, requireAdminAccess);

const RESOURCE_TYPES = ['model', 'endpoint'];

/**
 * Resolve a empresa dona da entrada de governança que está sendo criada.
 *
 * Mesmo contrato de `createGroupHandler` (`packages/api/src/admin/groups.ts`): admin de
 * tenant não pode divergir do próprio, e admin global é **obrigado** a escolher uma
 * empresa conhecida.
 *
 * ⚠️ É esta obrigatoriedade que fecha a causa raiz das duas falhas da Fase 0. Antes, o
 * código gravava `req.user.tenantId` direto, que para admin global é vazio: a entrada
 * nascia global e ficava invisível para qualquer consulta de usuário com tenant, tanto na
 * `GovernedModel` (governança não consultada → liberava para todos) quanto na `AclEntry`
 * do grant (permBits 0 → escondia de todos). Sem registro global novo, nenhuma
 * flexibilização de filtro de isolamento é necessária.
 *
 * Exceção única: `SINGLE_TENANT_MODE=true` (ver `isSingleTenantMode`). Num deploy de uma
 * empresa só ninguém tem tenant, e a entrada global é exatamente a que os usuários
 * enxergam — as duas falhas acima dependem de haver usuário COM tenant. A chave é
 * explícita e recusa conviver com mapa de empresas, então não relaxa a regra num deploy
 * multiempresa.
 *
 * @returns {{ tenantId: string | undefined } | { error: string }}
 */
function resolveGovernanceTenantId(req, body) {
  const actorTenantId = req.user?.tenantId?.trim();
  if (actorTenantId) {
    if (
      body.tenantId !== undefined &&
      (typeof body.tenantId !== 'string' || body.tenantId.trim() !== actorTenantId)
    ) {
      return { error: 'tenantId cannot differ from the authenticated tenant' };
    }
    return { tenantId: actorTenantId };
  }
  if (!req.user) {
    return { error: 'Admin authentication required' };
  }
  if (isSingleTenantMode()) {
    if (body.tenantId !== undefined) {
      return { error: 'tenantId is not accepted in single-tenant mode' };
    }
    return { tenantId: undefined };
  }
  if (typeof body.tenantId !== 'string' || !body.tenantId.trim()) {
    return { error: 'tenantId is required for global admins' };
  }
  const tenantId = body.tenantId.trim();
  if (!getKnownTenantIds().includes(tenantId)) {
    return { error: 'tenantId must be a known tenant' };
  }
  return { tenantId };
}

/**
 * Executa uma escrita de ACL no contexto de tenant do RECURSO, não do ator.
 *
 * `AclEntry` usa `applyTenantIsolation` sem `allowGlobal`, e o carimbo do tenant vem do
 * hook de escrita do plugin, que lê o contexto ALS. Sem isso, um grant feito por admin
 * global nascia sem `tenantId` e ficava invisível para o próprio usuário que deveria
 * receber o acesso — e o revoke correspondente não achava a entrada para apagar.
 *
 * Escopo proposital: só as escritas de ACL desta rota. Não se mexe no
 * `grantPermission` genérico, que serve agente, prompt, arquivo e skill.
 */
function withResourceTenant(tenantId, fn) {
  if (!tenantId) {
    return fn();
  }
  return tenantStorage.run({ tenantId }, fn);
}

/** Anexa `warning` sem depender de `entry` ser documento Mongoose ou objeto puro. */
function withWarning(entry, warning) {
  if (!warning) {
    return entry;
  }
  const plain = typeof entry?.toJSON === 'function' ? entry.toJSON() : entry;
  return { ...plain, warning };
}

/**
 * `fetchLiveModelNames` já promete nunca lançar, mas esta rota não pode
 * *depender* dessa promessa: a exigência é que a checagem de integridade nunca
 * bloqueie leitura nem escrita de governança. Falha aqui vira "não verificado".
 */
async function liveModelNamesOrNull() {
  try {
    return await fetchLiveModelNames();
  } catch (error) {
    logger.warn('[governedModels] live catalog check unavailable', error);
    return null;
  }
}

/**
 * Tenant do principal que se quer autorizar num modelo.
 *
 * Retorna `undefined` para principal GLOBAL (role de sistema, grupo ou usuário
 * sem tenant) e `null` quando o principal não existe.
 */
async function resolvePrincipalTenantId(principalType, principalId) {
  if (!principalId) {
    return undefined;
  }
  if (principalType === 'group') {
    const group = await db.findGroupById(principalId, { tenantId: 1 });
    return group ? (group.tenantId ?? undefined) : null;
  }
  if (principalType === 'user') {
    const user = await db.getUserById(principalId, 'tenantId');
    return user ? (user.tenantId ?? undefined) : null;
  }
  /**
   * `role` fica deliberadamente sem checagem: `getRoleByName` consulta só por
   * `{ name }`, sem tenant, embora o schema tenha índice `{ name, tenantId }`.
   * Resolver por aí devolveria a role de um tenant arbitrário com o mesmo nome e
   * produziria validação ERRADA — pior que validação ausente. Roles de sistema
   * (`USER`/`ADMIN`) são globais e legítimas aqui. Tornar a checagem de role
   * confiável depende de um finder tenant-aware; fica registrado como pendência.
   */
  return undefined;
}

/**
 * Impede segmentar um modelo de um tenant com principal de outro tenant — o
 * modelo da empresa A só aceita grupo/usuário/role da empresa A.
 *
 * ⚠️ Este é o controle de verdade. Filtrar a lista de candidatos no painel é
 * usabilidade: o `principalId` chega no corpo da requisição e um ator
 * autenticado pode mandar qualquer um.
 *
 * Só rejeita quando **os dois** tenants são conhecidos e diferentes. Principal
 * global (sem tenant) continua permitido de propósito: bloqueá-lo quebraria a
 * concessão legítima para roles de sistema, que não têm tenant. Modelo global
 * (sem `tenantId`) também aceita qualquer principal.
 *
 * @returns {Promise<string|null>} mensagem de erro, ou `null` se estiver ok
 */
async function checkPrincipalTenantMatch(entry, principalType, principalId) {
  if (!entry.tenantId) {
    return null;
  }
  /**
   * `public` é, por construção, TODOS os tenants: `getUserPrincipals` empurra o
   * principal PUBLIC para qualquer usuário autenticado, de qualquer empresa.
   * Conceder public num recurso de um tenant contradiz o próprio limite de
   * tenant e desfaz a segmentação — um admin da empresa A tornaria um modelo da
   * empresa A visível para a empresa B.
   */
  /**
   * `public` é, por construção, TODOS os tenants: `getUserPrincipals` empurra o
   * principal PUBLIC para qualquer usuário autenticado, de qualquer empresa.
   * Conceder public num recurso de um tenant contradiz o próprio limite de
   * tenant e desfaz a segmentação — um admin da empresa A tornaria um modelo da
   * empresa A visível para a empresa B.
   */
  if (principalType === 'public') {
    return 'public access cannot be granted on a tenant-scoped resource';
  }
  const principalTenantId = await resolvePrincipalTenantId(principalType, principalId);
  if (principalTenantId === null) {
    /**
     * Não dá para distinguir "não existe" de "existe em outra empresa": `findGroupById` e
     * `getUserById` também passam pelo filtro de isolamento, então principal de outro
     * tenant volta como `null` para um admin de tenant. A mensagem não pode afirmar
     * inexistência — ela seria falsa exatamente no caso mais interessante.
     */
    return `${principalType} not found, or belongs to another tenant`;
  }
  if (principalTenantId && principalTenantId !== entry.tenantId) {
    return 'principal belongs to a different tenant than the governed resource';
  }
  return null;
}

/** GET /api/admin/governed-models — list governed models/endpoints (scoped to tenant). */
router.get('/', async (req, res) => {
  try {
    const entries = await db.listGovernedModels(req.user.tenantId);
    /**
     * A mesma checagem da escrita roda aqui, e é ela que pega o caso mais
     * provável do incidente Lua/Luna: a entrada estava certa no cadastro e o
     * modelo foi renomeado/removido do Helm DEPOIS. Um aviso só na escrita nunca
     * detectaria isso.
     */
    const liveNames = await liveModelNamesOrNull();
    res.json({
      entries: entries.map((entry) => withWarning(entry, checkGovernedModelId(entry, liveNames))),
    });
  } catch (error) {
    logger.error('[governedModels] list failed', error);
    res.status(500).json({ error: 'Failed to list governed models' });
  }
});

/** POST /api/admin/governed-models — register a model/endpoint as governed. */
router.post('/', async (req, res) => {
  try {
    const { resourceType, endpoint, modelId, label } = req.body ?? {};
    if (!RESOURCE_TYPES.includes(resourceType) || !endpoint) {
      return res
        .status(400)
        .json({ error: 'resourceType (model|endpoint) and endpoint are required' });
    }
    if (resourceType === 'model' && !modelId) {
      return res.status(400).json({ error: 'modelId is required for model-level governance' });
    }
    const resolved = resolveGovernanceTenantId(req, req.body ?? {});
    if (resolved.error) {
      return res.status(req.user ? 400 : 403).json({ error: resolved.error });
    }
    const entry = await db.createGovernedModel({
      resourceType,
      endpoint,
      modelId,
      label,
      tenantId: resolved.tenantId,
      createdBy: req.user.id,
    });
    /**
     * Avisa, não rejeita — decisão do dono do produto: rejeitar acoplaria a
     * disponibilidade desta rota administrativa à liveness da LiteLLM. O aviso
     * vai na resposta da API, não só em log de servidor, senão ninguém vê e
     * equivale a não ter validação.
     */
    const warning = checkGovernedModelId(entry, await liveModelNamesOrNull());
    res.status(201).json({ entry: withWarning(entry, warning) });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ error: 'This resource is already governed' });
    }
    logger.error('[governedModels] create failed', error);
    res.status(500).json({ error: 'Failed to create governed model' });
  }
});

/** DELETE /api/admin/governed-models/:id — remove a governed model/endpoint entry. */
router.delete('/:id', async (req, res) => {
  try {
    const { deletedCount } = await db.deleteGovernedModel(req.params.id, req.user.tenantId);
    res.json({ deletedCount });
  } catch (error) {
    logger.error('[governedModels] delete failed', error);
    res.status(500).json({ error: 'Failed to delete governed model' });
  }
});

/** GET /api/admin/governed-models/:id/access — list principals with access to the resource. */
router.get('/:id/access', async (req, res) => {
  try {
    const entry = await db.getGovernedModelById(req.params.id, req.user.tenantId);
    if (!entry) {
      return res.status(404).json({ error: 'Governed resource not found' });
    }
    const principals = await db.findEntriesByResource(entry.resourceType, entry._id);

    // Enrich user principals with their display names
    const userIds = principals
      .filter((p) => p.principalType === 'user' && p.principalId)
      .map((p) => p.principalId);
    const users = userIds.length
      ? await db.findUsers({ _id: { $in: userIds } }, 'name username email')
      : [];
    const nameById = new Map(users.map((u) => [u._id.toString(), u.name || u.username || u.email]));

    const enriched = principals.map((p) => ({
      ...p,
      principalName:
        p.principalType === 'user' && p.principalId
          ? (nameById.get(p.principalId.toString()) ?? null)
          : null,
    }));

    res.json({ principals: enriched });
  } catch (error) {
    logger.error('[governedModels] list access failed', error);
    res.status(500).json({ error: 'Failed to list access' });
  }
});

/** POST /api/admin/governed-models/:id/grant — grant a principal access via an AclEntry. */
router.post('/:id/grant', async (req, res) => {
  try {
    const { principalType, principalId, accessRoleId } = req.body ?? {};
    if (!principalType || !accessRoleId) {
      return res.status(400).json({ error: 'principalType and accessRoleId are required' });
    }
    const entry = await db.getGovernedModelById(req.params.id, req.user.tenantId);
    if (!entry) {
      return res.status(404).json({ error: 'Governed resource not found' });
    }
    if (!accessRoleId.startsWith(`${entry.resourceType}_`)) {
      return res
        .status(400)
        .json({ error: `accessRoleId must match resourceType "${entry.resourceType}"` });
    }
    const tenantError = await checkPrincipalTenantMatch(entry, principalType, principalId);
    if (tenantError) {
      return res.status(400).json({ error: tenantError });
    }
    const result = await withResourceTenant(entry.tenantId, () =>
      permissionService.grantPermission({
        principalType,
        principalId,
        resourceType: entry.resourceType,
        resourceId: entry._id,
        accessRoleId,
        grantedBy: req.user.id,
      }),
    );
    res.json({ entry: result });
  } catch (error) {
    logger.error('[governedModels] grant failed', error);
    res.status(500).json({ error: 'Failed to grant access' });
  }
});

/** POST /api/admin/governed-models/:id/revoke — revoke a principal's access. */
router.post('/:id/revoke', async (req, res) => {
  try {
    const { principalType, principalId } = req.body ?? {};
    if (!principalType) {
      return res.status(400).json({ error: 'principalType is required' });
    }
    const entry = await db.getGovernedModelById(req.params.id, req.user.tenantId);
    if (!entry) {
      return res.status(404).json({ error: 'Governed resource not found' });
    }
    /**
     * ⚠️ Limitação conhecida, consequência de rodar no contexto do recurso: uma `AclEntry`
     * LEGADA, gravada antes desta correção e portanto sem `tenantId`, não casa com o
     * filtro de escrita e não é apagada aqui. Nada é apagado por engano — mas o admin não
     * consegue limpar grant legado pelo painel, e isso ficaria silencioso. O log abaixo é
     * a evidência; a limpeza do legado é a migração planejada, não esta rota.
     */
    const { deletedCount } = await withResourceTenant(entry.tenantId, () =>
      db.revokePermission(principalType, principalId, entry.resourceType, entry._id),
    );
    if (!deletedCount) {
      logger.warn(
        `[governedModels] revoke matched nothing for ${entry.resourceType} ${entry._id} ` +
          `(${principalType}) under tenant "${entry.tenantId ?? ''}" — likely a legacy ACL ` +
          'entry without tenantId, which needs the data migration',
      );
    }
    res.json({ ok: true, deletedCount: deletedCount ?? 0 });
  } catch (error) {
    logger.error('[governedModels] revoke failed', error);
    res.status(500).json({ error: 'Failed to revoke access' });
  }
});

module.exports = router;
