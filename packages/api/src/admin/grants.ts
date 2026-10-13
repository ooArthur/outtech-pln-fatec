import { PrincipalType } from 'librechat-data-provider';
import {
  logger,
  isValidCapability,
  isValidTenantId,
  SystemCapabilities,
  expandImplications,
  TENANT_ID_ERROR_MESSAGE,
} from '@librechat/data-schemas';
import type {
  AuditAction,
  AuditContext,
  IGroup,
  ISystemGrant,
  IUser,
  RecordAuditEntryInput,
  RecordAuditEntryOptions,
  SystemCapability,
} from '@librechat/data-schemas';
import type { Response } from 'express';
import type { FilterQuery } from 'mongoose';
import { Types } from 'mongoose';
import type { ResolvedPrincipal } from '~/types/principal';
import type { ServerRequest } from '~/types/http';
import type { TenantCompanyResolver } from './users';
import { parsePagination } from './pagination';
import { buildAuditContext } from './context';

interface GrantRequestBody {
  principalType?: string;
  principalId?: string | null;
  capability?: string;
  tenantId?: string;
}

export interface AdminGrantsDeps {
  listGrants: (options?: {
    tenantId?: string;
    allTenants?: boolean;
    principalTypes?: PrincipalType[];
    limit?: number;
    offset?: number;
  }) => Promise<ISystemGrant[]>;
  countGrants: (options?: {
    tenantId?: string;
    allTenants?: boolean;
    principalTypes?: PrincipalType[];
  }) => Promise<number>;
  getCapabilitiesForPrincipal: (params: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
    tenantId?: string;
    allTenants?: boolean;
  }) => Promise<ISystemGrant[]>;
  getCapabilitiesForPrincipals: (params: {
    principals: Array<{ principalType: PrincipalType; principalId: string | Types.ObjectId }>;
    tenantId?: string;
  }) => Promise<ISystemGrant[]>;
  grantCapability: (params: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
    capability: SystemCapability;
    tenantId?: string;
    grantedBy?: string | Types.ObjectId;
  }) => Promise<{ grant: ISystemGrant | null; created: boolean }>;
  revokeCapability: (params: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
    capability: SystemCapability;
    tenantId?: string;
  }) => Promise<{ deletedCount: number }>;
  getUserPrincipals: (params: {
    userId: string;
    role?: string | null;
    tenantId?: string;
  }) => Promise<ResolvedPrincipal[]>;
  hasCapabilityForPrincipals: (params: {
    principals: ResolvedPrincipal[];
    capability: SystemCapability;
    tenantId?: string;
  }) => Promise<boolean>;
  getHeldCapabilities: (params: {
    principals: ResolvedPrincipal[];
    capabilities: SystemCapability[];
    tenantId?: string;
  }) => Promise<Set<SystemCapability>>;
  getCachedPrincipals?: (user: {
    id: string;
    role: string;
    tenantId?: string;
  }) => ResolvedPrincipal[] | undefined;
  checkRoleExists?: (roleId: string) => Promise<boolean>;
  /**
   * Leitura do usuário-alvo, só para o gate de empresa em assign/revoke.
   * Projeção mínima (`tenantId email idOnTheSource`) — é o que a cascata de
   * `buildTenantCompanyResolver` consome, nada mais.
   */
  findUsers: (
    searchCriteria: FilterQuery<IUser>,
    fieldsToSelect?: string | string[] | null,
    options?: { limit?: number },
  ) => Promise<IUser[]>;
  /** Leitura do grupo-alvo, só para o gate de empresa em assign/revoke. */
  findGroupById: (
    groupId: string | Types.ObjectId,
    projection?: Record<string, 0 | 1>,
  ) => Promise<IGroup | null>;
  /**
   * Nomes dos grupos de UMA página de concessões, em uma consulta.
   *
   * Separado de `findGroupById` de propósito: aquele serve ao gate de escrita
   * (um alvo por request), este à exibição em lista. Usar o singular por linha
   * daria N+1 numa tela paginada.
   */
  findGroupsByIds: (
    groupIds: (string | Types.ObjectId)[],
    projection?: Record<string, 0 | 1>,
  ) => Promise<IGroup[]>;
  /**
   * Mesma cascata de empresa da listagem de usuários e do SCIM
   * (`api/server/utils/tenantResolution`). Injetada, não reimplementada: uma
   * segunda resposta para "de que empresa é esta pessoa" faria este gate recusar
   * gente que a tela de Usuários mostra como sendo da empresa do ator.
   */
  buildTenantCompanyResolver: () => Promise<TenantCompanyResolver>;
  /**
   * Escape hatch do contexto de isolamento por empresa, para LER o alvo. Mesmo
   * motivo documentado em `updateUserRoleHandler`: sob isolamento estrito o alvo
   * legítimo pode ser invisível para o ator (SCIM sem `tenantId` carimbado), e a
   * leitura voltaria vazia justamente no caso que o gate precisa avaliar. Não
   * alarga nada — quem decide é a comparação de empresa logo depois.
   */
  runAsSystem: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Optional audit emission. Failure is logged but does not roll back the grant
   * unless `auditFailClosed` is set. */
  recordAuditEntry?: (
    input: RecordAuditEntryInput,
    options?: RecordAuditEntryOptions,
  ) => Promise<void>;
  /**
   * When true, a failed audit write surfaces as a 5xx instead of being
   * swallowed. The grant itself is already persisted (and grant writes are
   * idempotent upserts), so a client retry is safe; an operator must reconcile
   * the missing audit row. Defaults to fail-open.
   */
  auditFailClosed?: boolean;
}

/** Principal types supported for grant operations. */
export type GrantPrincipalType = PrincipalType.ROLE | PrincipalType.USER | PrincipalType.GROUP;

/** Creates admin grant handlers with dependency injection for the /api/admin/grants routes. */
export function createAdminGrantsHandlers(deps: AdminGrantsDeps): {
  listGrants: (req: ServerRequest, res: Response) => Promise<Response>;
  getEffectiveCapabilities: (req: ServerRequest, res: Response) => Promise<Response>;
  getPrincipalGrants: (req: ServerRequest, res: Response) => Promise<Response>;
  assignGrant: (req: ServerRequest, res: Response) => Promise<Response>;
  revokeGrant: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  const {
    listGrants,
    countGrants,
    getCapabilitiesForPrincipal,
    getCapabilitiesForPrincipals,
    grantCapability,
    revokeCapability,
    getUserPrincipals,
    hasCapabilityForPrincipals,
    getHeldCapabilities,
    getCachedPrincipals,
    checkRoleExists,
    findUsers,
    findGroupById,
    findGroupsByIds,
    buildTenantCompanyResolver,
    runAsSystem,
    recordAuditEntry,
    auditFailClosed,
  } = deps;

  async function emitAudit(args: {
    action: AuditAction;
    caller: { userId: string; actorName: string; role: string; tenantId?: string };
    principalType: PrincipalType;
    principalId: string;
    capability: SystemCapability;
    context?: AuditContext;
    /** Empresa onde o grant foi GRAVADO (`writeScope.tenantId`), não a do ator:
     * o admin global concedendo em `?tenantId=X` precisa que a entrada caia na
     * cadeia de X — mesma regra que o upstream já aplica em `roles.ts`. */
    tenantId?: string;
  }): Promise<void> {
    if (!recordAuditEntry) return;
    /** Aqui a superfície NÃO é só ROLE (ver `MANAGE_CAPABILITY_BY_TYPE`: ROLE,
     * USER e GROUP). Para ROLE o `principalId` já é o nome legível do papel. Para
     * USER/GROUP o `name` fica, de propósito, igual ao id: a trilha encadeada não
     * tem regra de exposição de nome por empresa, então não gravamos nome de
     * pessoa nela. O nome legível de USER/GROUP é resolvido na LEITURA da trilha
     * do painel (`resolveTargetNames` em `api/server/services/AdminAuditLog.js`). */
    const input: RecordAuditEntryInput = {
      action: args.action,
      outcome: 'success',
      severity: 'warning',
      actor: { type: 'user', id: args.caller.userId, name: args.caller.actorName },
      target: { type: args.principalType, id: args.principalId, name: args.principalId },
      metadata: { capability: args.capability },
      context: args.context,
      tenantId: args.tenantId,
    };
    if (auditFailClosed) {
      /** Let the failure propagate to the handler (→ 5xx); see `auditFailClosed`. */
      await recordAuditEntry(input, { failClosed: true });
      return;
    }
    try {
      await recordAuditEntry(input);
    } catch (err) {
      /** Fail-open: audit failure must not roll back the grant. */
      logger.error('[adminGrants] audit write failed', err);
    }
  }

  const MANAGE_CAPABILITY_BY_TYPE: Record<GrantPrincipalType, SystemCapability> = {
    [PrincipalType.ROLE]: SystemCapabilities.MANAGE_ROLES,
    [PrincipalType.USER]: SystemCapabilities.MANAGE_USERS,
    [PrincipalType.GROUP]: SystemCapabilities.MANAGE_GROUPS,
  };

  const READ_CAPABILITY_BY_TYPE: Record<GrantPrincipalType, SystemCapability> = {
    [PrincipalType.ROLE]: SystemCapabilities.READ_ROLES,
    [PrincipalType.USER]: SystemCapabilities.READ_USERS,
    [PrincipalType.GROUP]: SystemCapabilities.READ_GROUPS,
  };

  const VALID_PRINCIPAL_TYPES = new Set(
    Object.keys(MANAGE_CAPABILITY_BY_TYPE) as GrantPrincipalType[],
  );

  function resolveUser(req: ServerRequest): {
    userId: string;
    role: string;
    actorName: string;
    tenantId?: string;
    crossTenantRead?: boolean;
  } | null {
    const user = req.user;
    if (!user) {
      return null;
    }
    const userId = user._id?.toString() ?? user.id;
    if (!userId || !user.role) {
      return null;
    }
    /** JWT-loaded `req.user` already carries name/username/email, so the actor
     * display name is available without a database round-trip. */
    const actorName = user.name || user.username || user.email || userId;
    return {
      userId,
      role: user.role,
      actorName,
      tenantId: user.tenantId,
      /* Necessário para a regra de escopo de LEITURA abaixo — sem propagar aqui,
       * `resolveTenantScope` não tem como distinguir admin de empresa de admin
       * global, e pina os dois. */
      crossTenantRead: user.crossTenantRead,
    };
  }

  async function resolvePrincipals(user: {
    userId: string;
    role: string;
    tenantId?: string;
  }): Promise<ResolvedPrincipal[]> {
    if (getCachedPrincipals) {
      const cached = getCachedPrincipals({
        id: user.userId,
        role: user.role,
        tenantId: user.tenantId,
      });
      if (cached) {
        return cached;
      }
    }
    return getUserPrincipals({ userId: user.userId, role: user.role, tenantId: user.tenantId });
  }

  function validatePrincipal(principalType: string, principalId: string): string | null {
    if (!principalType || !VALID_PRINCIPAL_TYPES.has(principalType as GrantPrincipalType)) {
      return 'Invalid principal type';
    }
    if (!principalId) {
      return 'Principal ID is required';
    }
    /**
     * USER/GROUP principals are stored as ObjectIds; `normalizePrincipalId`
     * throws a TypeError on a malformed id, which would surface as a 500.
     * Reject it here so the caller gets a 400 instead.
     */
    if (principalType !== PrincipalType.ROLE && !Types.ObjectId.isValid(principalId)) {
      return 'Invalid principal ID';
    }
    return null;
  }

  /** Reads a caller-supplied tenantId from the query string, then the body. */
  function readRequestTenantId(req: ServerRequest): string {
    const fromQuery = (req.query as { tenantId?: unknown } | undefined)?.tenantId;
    if (typeof fromQuery === 'string' && fromQuery.trim()) {
      return fromQuery.trim();
    }
    const fromBody = (req.body as { tenantId?: unknown } | undefined)?.tenantId;
    if (typeof fromBody === 'string' && fromBody.trim()) {
      return fromBody.trim();
    }
    return '';
  }

  /**
   * Multi-tenant scope rule, identical on every grant route:
   * a caller WITH a tenantId is pinned to it; a global caller may pick one via
   * `?tenantId=` (or the body). On reads, a global caller who picks nothing gets
   * the `allTenants` view (platform-level + every tenant) so the admin UI can
   * see the tenant grants it created; on writes, nothing means platform-level.
   *
   * EXCEÇÃO — `crossTenantRead`. O schema documenta `tenantId` + essa flag como
   * "admin global": lê todas as empresas, escreve só na própria
   * (`packages/data-schemas/src/schema/user.ts`). Pinar esse ator na LEITURA
   * apagava metade do contrato, do mesmo jeito que acontecia em
   * `api/server/utils/tenantScope.js` antes de 2026-09-21. Esta função é a irmã
   * daquela — mesmo nome, assinatura própria, e por isso a correção precisou ser
   * feita nos dois lugares.
   *
   * A ESCRITA não muda: `resolveWriteTenant` continua pinando incondicionalmente,
   * porque a flag concede leitura ampla, nunca escrita ampla.
   *
   * @returns the resolved scope, or `{ error }` when the requested slug is invalid.
   */
  function resolveTenantScope(
    req: ServerRequest,
    caller: { tenantId?: string; crossTenantRead?: boolean },
  ): { tenantId?: string; allTenants: boolean; error?: string } {
    if (caller.tenantId && caller.crossTenantRead !== true) {
      return { tenantId: caller.tenantId, allTenants: false };
    }
    const requested = readRequestTenantId(req);
    if (!requested) {
      return { tenantId: undefined, allTenants: true };
    }
    if (!isValidTenantId(requested)) {
      return { tenantId: undefined, allTenants: false, error: TENANT_ID_ERROR_MESSAGE };
    }
    return { tenantId: requested, allTenants: false };
  }

  /**
   * Write-path variant of the same rule (assign/revoke): a pinned caller keeps
   * its tenant, a global caller may target one via query/body, and "no tenant"
   * means the platform-level row — never a fan-out across tenants.
   */
  function resolveWriteTenant(
    req: ServerRequest,
    callerTenantId?: string,
  ): { tenantId?: string; error?: string } {
    if (callerTenantId) {
      return { tenantId: callerTenantId };
    }
    const requested = readRequestTenantId(req);
    if (!requested) {
      return { tenantId: undefined };
    }
    if (!isValidTenantId(requested)) {
      return { error: TENANT_ID_ERROR_MESSAGE };
    }
    return { tenantId: requested };
  }

  /**
   * Defesa em profundidade em assign/revoke: o alvo (USER/GROUP) pertence à
   * empresa do ator?
   *
   * NÃO é o que impede escalação de privilégio — isso já é `resolveWriteTenant`,
   * que repina a escrita na empresa do ator incondicionalmente, e
   * `hasCapabilityForPrincipals`/`getCapabilitiesForPrincipal`, que filtram pela
   * empresa de QUEM está sendo checado e nunca pela gravada no documento. Sem
   * este gate o pior caso era um grant "fantasma": gravado sob a empresa do ator,
   * nunca correspondendo a ninguém, e respondendo 201 como se tivesse funcionado.
   * O bug é a UX silenciosa, e é isso que o 404 fecha.
   *
   * 404, não 400 nem 403: confirmar que um principal existe em OUTRA empresa já é
   * vazamento de informação. Mesmo padrão anti-enumeração de
   * `updateUserRoleHandler` — e, como lá, "não existe" e "existe fora da sua
   * empresa" respondem igual, de propósito: são indistinguíveis para quem chama.
   *
   * A comparação é contra a empresa onde o grant vai ser GRAVADO (`writeScope`),
   * não contra a do ator. Para o ator pinado as duas coincidem. Para o admin
   * global é o que fecha o mesmo grant fantasma pelo caminho dele: antes o gate
   * não o consultava, e ele gravava, pela API, grant para ID inexistente ou para
   * pessoa de OUTRA empresa sob a empresa escolhida — sem efeito nenhum (a
   * checagem de capability filtra pela empresa de quem é checado) e aparecendo na
   * tela da empresa como um ID sem nome. Achado do QA de 2026-09-24.
   * Grant de nível plataforma (`scopeTenantId` vazio, só o admin global chega
   * aqui) vale para qualquer empresa: exige só que o alvo exista.
   *
   * @returns `true` quando o alvo não existe ou está fora da empresa do grant
   *   (responder 404).
   */
  async function targetOutOfWriteScope(
    principalType: string,
    principalId: string,
    scopeTenantId: string | undefined,
  ): Promise<boolean> {
    /* ROLE é global por natureza (não tem `tenantId` no documento — ver o achado
     * de `getRoleByName` ignorando `Role.tenantId`, registrado no backlog). Sem
     * empresa para comparar, não há gate a aplicar. */
    if (principalType !== PrincipalType.USER && principalType !== PrincipalType.GROUP) {
      return false;
    }

    if (principalType === PrincipalType.GROUP) {
      const group = await runAsSystem(() => findGroupById(principalId, { tenantId: 1 }));
      if (!group) {
        return true;
      }
      return scopeTenantId !== undefined && group.tenantId !== scopeTenantId;
    }

    const [target] = await runAsSystem(() =>
      findUsers({ _id: principalId }, 'tenantId email idOnTheSource', { limit: 1 }),
    );
    if (!target) {
      return true;
    }
    if (scopeTenantId === undefined) {
      return false;
    }
    /* Cascata, não `target.tenantId` cru: quem foi provisionado por SCIM e nunca
     * logou não tem o campo carimbado, e comparar o campo vazio recusaria alguém
     * que É da empresa do ator — o admin de empresa perderia metade do próprio
     * time. Mesma razão documentada em `resolveCompanyOf` (`users.ts`). */
    const resolver = await buildTenantCompanyResolver();
    return resolver.resolve(target).tenantId !== scopeTenantId;
  }

  /**
   * A linha exata (principal + capability + empresa do escopo) já existe?
   *
   * Existe para o revoke não travar a LIMPEZA de grant fantasma já gravado: com o
   * gate acima, revogar o grant de um ID inexistente responderia 404 para sempre.
   * Revogar uma linha do PRÓPRIO escopo nunca afeta outra empresa, então é sempre
   * legítimo. E não vira oráculo: a resposta só depende de linhas que o ator já
   * enxerga na própria lista, nunca da existência de gente em outra empresa.
   */
  async function grantRowExistsInScope(
    principalType: string,
    principalId: string,
    capability: string,
    scopeTenantId: string | undefined,
  ): Promise<boolean> {
    const rows = await runAsSystem(() =>
      getCapabilitiesForPrincipal({
        principalType: principalType as PrincipalType,
        principalId,
        tenantId: scopeTenantId,
      }),
    );
    return rows.some(
      (row) => row.capability === capability && (row.tenantId ?? undefined) === scopeTenantId,
    );
  }

  function validateGrantBody(body: GrantRequestBody): string | null {
    const { principalType, principalId, capability } = body;
    if (typeof principalType !== 'string') {
      return 'Invalid principal type';
    }
    if (principalId == null) {
      return 'Principal ID is required';
    }
    if (typeof principalId !== 'string') {
      return 'Principal ID must be a string';
    }
    const principalError = validatePrincipal(principalType, principalId);
    if (principalError) {
      return principalError;
    }
    if (!capability || typeof capability !== 'string' || !isValidCapability(capability)) {
      return 'Invalid capability';
    }
    return null;
  }

  /**
   * Nome de cada principal USER/GROUP de UMA página de concessões.
   *
   * Existe porque a tela mostrava o `principalId` cru: o painel resolvia nome
   * pelo lado do cliente com a listagem de usuários, que traz os primeiros 200 —
   * e este deploy tem ~3.650 contas, então a maioria das linhas caía no ID. O
   * lookup é do servidor, em lote, e limitado aos ids da página.
   *
   * REGRA DE EXPOSIÇÃO (E6): o nome só volta para quem pode ver aquele principal.
   * Admin global vê todos; admin de empresa vê só os da própria empresa, e para
   * os demais o nome vem `null` — inclusive quando a linha é um grant fantasma
   * pré-existente, apontando para alguém de outra empresa. Nome é dado pessoal;
   * a linha em si já é visível, o nome não precisa ser.
   *
   * O `runAsSystem` aqui serve só para ENCONTRAR o principal (sob isolamento
   * estrito, alvo de outra empresa ou sem `tenantId` carimbado some da leitura).
   * Ele não decide nada: quem decide é a comparação de empresa abaixo. Mesmo
   * padrão e mesma justificativa de `targetOutOfWriteScope`.
   */
  async function resolvePrincipalNames(
    grants: ISystemGrant[],
    scopeTenantId: string | undefined,
    allTenants: boolean,
  ): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const userIds = new Set<string>();
    const groupIds = new Set<string>();

    for (const grant of grants) {
      const id = grant.principalId?.toString();
      if (!id) {
        continue;
      }
      if (grant.principalType === PrincipalType.USER) {
        userIds.add(id);
      } else if (grant.principalType === PrincipalType.GROUP) {
        groupIds.add(id);
      }
    }
    if (!userIds.size && !groupIds.size) {
      return names;
    }

    /* Só constrói a cascata quando ela vai ser consultada: para o admin global
     * todo nome é exibível, e resolver empresa de cada usuário seria trabalho
     * jogado fora. */
    const needsCompanyCheck = !allTenants && scopeTenantId !== undefined;

    const [users, groups, resolver] = await Promise.all([
      userIds.size
        ? runAsSystem(() =>
            findUsers(
              { _id: { $in: [...userIds] } } as FilterQuery<IUser>,
              'name email tenantId idOnTheSource',
            ),
          )
        : Promise.resolve([] as IUser[]),
      groupIds.size
        ? runAsSystem(() => findGroupsByIds([...groupIds], { name: 1, tenantId: 1 }))
        : Promise.resolve([] as IGroup[]),
      needsCompanyCheck && userIds.size ? buildTenantCompanyResolver() : Promise.resolve(null),
    ]);

    for (const group of groups) {
      const id = group._id?.toString();
      const label = group.name?.trim();
      if (!id || !label) {
        continue;
      }
      /* Grupo tem empresa no próprio documento — sem cascata, porque grupo não é
       * provisionado sem `tenantId` da forma que um usuário SCIM é. */
      if (needsCompanyCheck && group.tenantId !== scopeTenantId) {
        continue;
      }
      names.set(id, label);
    }

    for (const target of users) {
      const id = target._id?.toString();
      const label = target.name?.trim() || target.email?.trim();
      if (!id || !label) {
        continue;
      }
      if (needsCompanyCheck) {
        /* Cascata, não `tenantId` cru: quem veio por SCIM e nunca logou não tem o
         * campo carimbado, e comparar o campo vazio esconderia o nome de gente
         * que É da empresa do ator. Mesma razão de `targetOutOfWriteScope`. */
        const company = resolver ? resolver.resolve(target).tenantId : undefined;
        if (company !== scopeTenantId) {
          continue;
        }
      }
      names.set(id, label);
    }

    return names;
  }

  async function listGrantsHandler(req: ServerRequest, res: Response) {
    try {
      const user = resolveUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { limit, offset } = parsePagination(req.query as { limit?: string; offset?: string });
      const scope = resolveTenantScope(req, user);
      if (scope.error) {
        return res.status(400).json({ error: scope.error });
      }
      const { tenantId, allTenants } = scope;
      const principals = await resolvePrincipals(user);
      const entries = Object.entries(READ_CAPABILITY_BY_TYPE) as [
        GrantPrincipalType,
        SystemCapability,
      ][];

      const heldCaps = await getHeldCapabilities({
        principals,
        capabilities: entries.map(([, cap]) => cap),
        tenantId,
      });
      const allowedTypes = entries
        .filter(([, cap]) => heldCaps.has(cap))
        .map(([type]) => type) as PrincipalType[];

      if (!allowedTypes.length) {
        return res.status(200).json({ grants: [], total: 0, limit, offset });
      }
      const [grants, total] = await Promise.all([
        listGrants({ tenantId, allTenants, principalTypes: allowedTypes, limit, offset }),
        countGrants({ tenantId, allTenants, principalTypes: allowedTypes }),
      ]);
      const names = await resolvePrincipalNames(grants, tenantId, Boolean(allTenants));
      /* `listGrants` termina em `.lean()`, então estes são objetos puros e o spread
       * copia os campos de verdade — não seria o caso com Document do Mongoose. */
      const withNames = grants.map((grant) => {
        /* ROLE fica de fora: o nome de um papel É o `principalId` (`editor`), e o
         * painel já o traduz pela lista de papéis. Acrescentar o campo aqui só
         * geraria `principalName: null` em toda linha de papel, sem informação.
         * Logo, campo AUSENTE = não se aplica; `null` = existe e você não pode
         * ver este nome. */
        if (
          grant.principalType !== PrincipalType.USER &&
          grant.principalType !== PrincipalType.GROUP
        ) {
          return grant;
        }
        return {
          ...grant,
          principalName: names.get(String(grant.principalId ?? '')) ?? null,
        };
      });
      return res.status(200).json({ grants: withNames, total, limit, offset });
    } catch (error) {
      logger.error('[adminGrants] listGrants error:', error);
      return res.status(500).json({ error: 'Failed to list grants' });
    }
  }

  /**
   * Returns the caller's effective capabilities: direct grants plus base-level
   * implications (e.g. manage:roles → read:roles).
   *
   * Note: this endpoint does NOT expand parent capabilities into their
   * section-level children (e.g. manage:configs does NOT expand into
   * manage:configs:endpoints, manage:configs:models, etc.). Section-level
   * capabilities are resolved dynamically by the authorization layer
   * (hasCapabilityForPrincipals / getHeldCapabilities) at check time via
   * getParentCapabilities. The admin UI should treat a base capability like
   * manage:configs as implying authority over all its sections.
   */
  async function getEffectiveCapabilitiesHandler(req: ServerRequest, res: Response) {
    try {
      const user = resolveUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { tenantId } = user;
      const principals = await resolvePrincipals(user);
      const filteredPrincipals = principals.filter(
        (p): p is ResolvedPrincipal & { principalId: string | Types.ObjectId } =>
          p.principalId != null,
      );

      if (!filteredPrincipals.length) {
        return res.status(200).json({ capabilities: [] });
      }

      const grants = await getCapabilitiesForPrincipals({
        principals: filteredPrincipals,
        tenantId,
      });

      const directCaps = new Set<string>();
      for (const grant of grants) {
        directCaps.add(grant.capability);
      }

      return res.status(200).json({ capabilities: expandImplications(Array.from(directCaps)) });
    } catch (error) {
      logger.error('[adminGrants] getEffectiveCapabilities error:', error);
      return res.status(500).json({ error: 'Failed to get effective capabilities' });
    }
  }

  async function getPrincipalGrantsHandler(req: ServerRequest, res: Response) {
    try {
      const user = resolveUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { principalType, principalId } = req.params as {
        principalType: string;
        principalId: string;
      };

      const principalError = validatePrincipal(principalType, principalId);
      if (principalError) {
        return res.status(400).json({ error: principalError });
      }

      const scope = resolveTenantScope(req, user);
      if (scope.error) {
        return res.status(400).json({ error: scope.error });
      }
      const { tenantId, allTenants } = scope;
      const readCap = READ_CAPABILITY_BY_TYPE[principalType as GrantPrincipalType];
      const principals = await resolvePrincipals(user);
      const allowed = await hasCapabilityForPrincipals({
        principals,
        capability: readCap,
        tenantId,
      });
      if (!allowed) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      const grants = await getCapabilitiesForPrincipal({
        principalType: principalType as PrincipalType,
        principalId,
        tenantId,
        allTenants,
      });
      return res.status(200).json({ grants });
    } catch (error) {
      logger.error('[adminGrants] getPrincipalGrants error:', error);
      return res.status(500).json({ error: 'Failed to get grants' });
    }
  }

  async function assignGrantHandler(req: ServerRequest, res: Response) {
    try {
      const caller = resolveUser(req);
      if (!caller) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const bodyError = validateGrantBody(req.body as GrantRequestBody);
      if (bodyError) {
        return res.status(400).json({ error: bodyError });
      }

      const writeScope = resolveWriteTenant(req, caller.tenantId);
      if (writeScope.error) {
        return res.status(400).json({ error: writeScope.error });
      }

      const { principalType, principalId, capability } = req.body as {
        principalType: GrantPrincipalType;
        principalId: string;
        capability: SystemCapability;
      };

      const { tenantId } = caller;
      const principals = await resolvePrincipals(caller);

      const manageCap = MANAGE_CAPABILITY_BY_TYPE[principalType];
      const held = await getHeldCapabilities({
        principals,
        capabilities: [manageCap, capability],
        tenantId,
      });
      if (!held.has(manageCap)) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }
      if (!held.has(capability)) {
        return res.status(403).json({ error: 'Cannot grant a capability you do not possess' });
      }

      /** Reject grants targeting non-existent roles when the dep is provided. */
      if (checkRoleExists && principalType === PrincipalType.ROLE) {
        const exists = await checkRoleExists(principalId);
        if (!exists) {
          return res.status(400).json({ error: 'Role not found' });
        }
      }

      /* Depois dos 403 de permissão, de propósito: aqueles dependem só das
       * capabilities do PRÓPRIO ator, então não distinguem alvo nenhum — e assim
       * o gate não paga a leitura do alvo (nem a cascata de grupos) para quem
       * seria recusado de qualquer forma. */
      if (await targetOutOfWriteScope(principalType, principalId, writeScope.tenantId)) {
        return res.status(404).json({ error: 'Principal not found' });
      }

      const grantTenantId = writeScope.tenantId;

      /** `created` comes from the atomic upsert result, so a re-assert of a
       * capability the role already holds (or a concurrent double-assign) is not
       * audited as a new change — and a new tenant-scoped grant is correctly
       * distinguished from an inherited platform-level one. */
      const { grant, created } = await grantCapability({
        principalType,
        principalId,
        capability,
        tenantId: grantTenantId,
        grantedBy: caller.userId,
      });
      if (!grant) {
        return res.status(500).json({ error: 'Grant operation returned no result' });
      }
      if (created) {
        try {
          await emitAudit({
            action: 'grant.assigned',
            caller,
            principalType,
            principalId,
            capability,
            context: buildAuditContext(req),
            tenantId: grantTenantId,
          });
        } catch (auditErr) {
          /** Fail-closed only (emitAudit rethrows here): roll back the grant we
           * just created so a 5xx never leaves an unaudited grant in place. */
          /* `grantTenantId`, não a empresa do ator: para o admin global gravando
           * na empresa X, desfazer com `caller.tenantId` (undefined) apagaria o
           * grant de PLATAFORMA do mesmo principal/capability. */
          await revokeCapability({
            principalType,
            principalId,
            capability,
            tenantId: grantTenantId,
          }).catch((e) =>
            logger.error('[adminGrants] compensating revoke after audit failure failed', e),
          );
          logger.error(
            '[adminGrants] assignGrant audit failed (fail-closed) — rolled back grant',
            auditErr,
          );
          return res.status(500).json({ error: 'Failed to record audit entry' });
        }
      }
      return res.status(201).json({ grant });
    } catch (error) {
      logger.error('[adminGrants] assignGrant error:', error);
      return res.status(500).json({ error: 'Failed to assign grant' });
    }
  }

  /**
   * Revocation requires MANAGE on the target principal type but does NOT
   * require the caller to possess the capability being revoked. This avoids
   * a bootstrap deadlock where no one can clean up grants they don't hold.
   */
  async function revokeGrantHandler(req: ServerRequest, res: Response) {
    try {
      const caller = resolveUser(req);
      if (!caller) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { principalType, principalId, capability } = req.params as {
        principalType: string;
        principalId: string;
        capability?: string;
      };

      const principalError = validatePrincipal(principalType, principalId);
      if (principalError) {
        return res.status(400).json({ error: principalError });
      }
      if (!capability || !isValidCapability(capability)) {
        return res.status(400).json({ error: 'Invalid capability' });
      }

      /**
       * Same rule as assign: pinned callers revoke inside their own tenant,
       * global callers target the tenant they name (query param on DELETE, or
       * body) — otherwise the platform-level row.
       */
      const writeScope = resolveWriteTenant(req, caller.tenantId);
      if (writeScope.error) {
        return res.status(400).json({ error: writeScope.error });
      }
      const tenantId = writeScope.tenantId;
      const principals = await resolvePrincipals(caller);
      const manageCap = MANAGE_CAPABILITY_BY_TYPE[principalType as GrantPrincipalType];
      if (!(await hasCapabilityForPrincipals({ principals, capability: manageCap, tenantId }))) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      /* Mesmo gate do assign, mesma ordem (ver o comentário lá). Revogar também
       * precisa dele: sem o gate, revogar um principal de outra empresa apagava
       * uma linha da empresa do ATOR (`resolveWriteTenant` repina) ou nenhuma, e
       * respondia `success: true` nos dois casos. */
      if (
        !(await grantRowExistsInScope(principalType, principalId, capability, tenantId)) &&
        (await targetOutOfWriteScope(principalType, principalId, tenantId))
      ) {
        return res.status(404).json({ error: 'Principal not found' });
      }

      const revokeResult = await revokeCapability({
        principalType: principalType as PrincipalType,
        principalId,
        capability: capability as SystemCapability,
        tenantId,
      });
      // Only emit the audit entry when a grant document was actually deleted —
      // a no-op revoke (the grant never existed) must not appear in the audit
      // trail or the forensic record becomes misleading.
      if (revokeResult.deletedCount > 0) {
        try {
          await emitAudit({
            action: 'grant.removed',
            caller,
            principalType: principalType as PrincipalType,
            principalId,
            capability: capability as SystemCapability,
            context: buildAuditContext(req),
            tenantId,
          });
        } catch (auditErr) {
          /** Fail-closed only (emitAudit rethrows here): restore the grant we
           * just removed so a 5xx never leaves an unaudited revoke. The original
           * `grantedBy`/`grantedAt` are not recoverable here; restoring access is
           * the priority on this rare error path. */
          await grantCapability({
            principalType: principalType as PrincipalType,
            principalId,
            capability: capability as SystemCapability,
            tenantId,
            grantedBy: caller.userId,
          }).catch((e) =>
            logger.error('[adminGrants] compensating re-grant after audit failure failed', e),
          );
          logger.error(
            '[adminGrants] revokeGrant audit failed (fail-closed) — restored grant',
            auditErr,
          );
          return res.status(500).json({ error: 'Failed to record audit entry' });
        }
      }
      return res.status(200).json({ success: true });
    } catch (error) {
      logger.error('[adminGrants] revokeGrant error:', error);
      return res.status(500).json({ error: 'Failed to revoke grant' });
    }
  }

  return {
    listGrants: listGrantsHandler,
    getEffectiveCapabilities: getEffectiveCapabilitiesHandler,
    getPrincipalGrants: getPrincipalGrantsHandler,
    assignGrant: assignGrantHandler,
    revokeGrant: revokeGrantHandler,
  };
}
