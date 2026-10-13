import { Types } from 'mongoose';
import { PrincipalType, SystemRoles } from 'librechat-data-provider';
import {
  logger,
  isGlobalAdmin,
  tenantStorage,
  isValidTenantId,
  isValidObjectIdString,
  TENANT_ID_ERROR_MESSAGE,
} from '@librechat/data-schemas';
import type {
  IUser,
  IConfig,
  BalanceConfig,
  CreateUserRequest,
  AdminUserListItem,
  AdminUserSearchResult,
  UserDeleteResult,
} from '@librechat/data-schemas';
import type { FilterQuery } from 'mongoose';
import type { Response } from 'express';
import type { TenantResolution } from '~/tenant';
import type { ServerRequest } from '~/types/http';
import {
  getKnownTenantIds,
  isSingleTenantMode,
  parseTenantGroupMap,
  resolveTenant,
} from '~/tenant';
import { isEnabled } from '~/utils';
import { parsePagination } from './pagination';

const MAX_SEARCH_LENGTH = 200;

/** Minimum password length; mirrors the public register flow (`MIN_PASSWORD_LENGTH`, default 8). */
const MIN_PASSWORD_LENGTH = parseInt(process.env.MIN_PASSWORD_LENGTH ?? '', 10) || 8;
const MAX_PASSWORD_LENGTH = 128;
const MIN_NAME_LENGTH = 3;
const MAX_NAME_LENGTH = 80;

/**
 * Chave de deploy da criação manual de usuário pelo painel. Lida a cada chamada (não
 * no carregamento do módulo), no mesmo padrão de `allowAccountDeletion`. Fail-closed:
 * ausente ou vazia ⇒ desligada, e o endpoint responde 403.
 */
export function isAdminUserCreateEnabled(): boolean {
  return isEnabled(process.env.ALLOW_ADMIN_USER_CREATE);
}

/**
 * Login por e-mail e senha ligado no deploy, com a mesma regra do `/api/config`
 * (ausente = ligado). A conta criada pelo painel é local: num deploy só com SSO
 * (`ALLOW_EMAIL_LOGIN=false`) ela não teria por onde entrar pela tela e ficaria fora do
 * IdP, então a criação nem é oferecida.
 */
function isEmailLoginEnabled(): boolean {
  return process.env.ALLOW_EMAIL_LOGIN === undefined || isEnabled(process.env.ALLOW_EMAIL_LOGIN);
}

const USER_LIST_FIELDS =
  '_id name username email avatar role provider openidProviderId openidIssuer tenantId crossTenantRead lastLogin createdAt updatedAt';

/**
 * The company path additionally needs `idOnTheSource`: it is the key of
 * `Group.memberIds` (convention `idOnTheSource || _id`, see
 * `buildTenantCompanyResolver`), so without it the group step of the cascade
 * never matches — and SCIM-provisioned users, the exact population this path
 * exists to find, would silently drop out. It is read for resolution only and
 * never reaches the response: `toListItem` builds each row field by field.
 */
const USER_LIST_FIELDS_WITH_MEMBER_KEY = `${USER_LIST_FIELDS} idOnTheSource`;

/** In-memory company cascade, resolved once per request (never once per user). */
export interface TenantCompanyResolver {
  resolve: (user: Pick<IUser, 'email' | 'tenantId'> & { _id?: unknown }) => TenantResolution;
}

/** A candidate paired with the company the cascade resolved for it. */
interface CompanyScopedUser {
  user: IUser;
  company: string | null;
}

/**
 * Maps a user document to a list row. `company` is passed in rather than read
 * off the document because on the company-filtered path the authoritative
 * answer is the one the cascade produced — a user matched by e-mail domain or
 * by company group has no `tenantId` stamped, and echoing the raw null would
 * show "—" in the Empresa column of a list the admin explicitly filtered BY
 * that company. Same choice as `budget.js` (`{ ...candidate, tenantId: company }`).
 */
function toListItem(
  u: IUser,
  company: string | null | undefined,
  revealGlobalStatus: boolean,
): AdminUserListItem {
  return {
    id: u._id?.toString() ?? '',
    name: u.name ?? '',
    username: u.username ?? '',
    email: u.email ?? '',
    avatar: u.avatar ?? '',
    role: u.role ?? 'USER',
    provider: u.provider ?? 'local',
    openidProviderId: u.openidProviderId || undefined,
    openidIssuer: u.openidIssuer || undefined,
    tenantId: company || undefined,
    /* Só para ator global. Quem está preso a uma empresa não pode conceder nem
     * remover status global (o handler de papel recusa com 403 em qualquer
     * direção), então o campo não lhe serve para nada — e serviria para mapear
     * quem detém a leitura mais ampla da plataforma. Ausente, a tela mostra
     * "ADMIN" e esconde o item de menu global, que é o correto para ele.
     *
     * Normalizado para booleano: o schema tem `default: false`, mas documentos
     * anteriores ao campo não têm a chave, e um terceiro estado (`undefined`) na
     * tela renderizaria o rótulo errado no menu. */
    crossTenantRead: revealGlobalStatus ? u.crossTenantRead === true : undefined,
    /* Login de verdade, não estimativa. `undefined` quando nunca logou — a tela
     * decide como dizer isso; inventar uma data aqui seria pior que não ter. */
    lastLogin: u.lastLogin?.toISOString(),
    createdAt: u.createdAt?.toISOString(),
    updatedAt: u.updatedAt?.toISOString(),
  };
}

/**
 * Newest first, matching the Mongo sort of the unfiltered path so the two paths
 * agree on row order. `_id` breaks ties on purpose: with only `createdAt`,
 * users sharing a timestamp (bulk SCIM provisioning creates many per second)
 * could swap places between two page requests and a row would be skipped or
 * repeated across pages.
 */
function compareByCreatedAtDesc(a: CompanyScopedUser, b: CompanyScopedUser): number {
  const aTime = a.user.createdAt?.getTime() ?? 0;
  const bTime = b.user.createdAt?.getTime() ?? 0;
  if (aTime !== bTime) {
    return bTime - aTime;
  }
  return String(b.user._id).localeCompare(String(a.user._id));
}

export interface AdminUsersDeps {
  findUsers: (
    searchCriteria: FilterQuery<IUser>,
    fieldsToSelect?: string | string[] | null,
    options?: { limit?: number; offset?: number; sort?: Record<string, 1 | -1> },
  ) => Promise<IUser[]>;
  countUsers: (filter?: FilterQuery<IUser>) => Promise<number>;
  beginAgentTriggerUserDeletion: (
    userId: string,
    startedAt: Date,
  ) => Promise<'acquired' | 'in_progress' | 'missing'>;
  cancelAgentTriggerUserDeletion: (userId: string, startedAt: Date) => Promise<boolean>;
  drainAgentTriggerDeliveriesForUser: (userId: string) => Promise<void>;
  prepareAgentTriggerUserPurge: (
    userId: string,
    fenceStartedAt: Date,
    tenantId?: string,
  ) => Promise<void>;
  cancelAgentTriggerUserPurge: (userId: string, fenceStartedAt: Date) => Promise<boolean>;
  purgeAgentTriggerDeliveriesForUser: (userId: string) => Promise<void>;
  revokeUserCodeEnvironmentWorkers?: (userId: string) => Promise<number>;
  /**
   * Thin data-layer delete — removes the User document only.
   * Full cascade of user-owned resources (conversations, messages, files, tokens, etc.)
   * is handled by `UserController.deleteUserController` in the self-delete flow.
   * This admin endpoint fences durable triggers around the user commit and currently
   * cascades Config and AclEntries.
   * A future iteration should consolidate the full cascade into a shared service function.
   */
  deleteUserById: (userId: string) => Promise<UserDeleteResult>;
  deleteUserCodeEnvironments: (userId: string | Types.ObjectId) => Promise<number>;
  invalidateCodeEnvironmentConfigCache: (tenantId?: string) => Promise<void>;
  deleteConfig: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
  ) => Promise<IConfig | null>;
  deleteAclEntries: (filter: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
  }) => Promise<void>;
  /**
   * Shared tenant scope resolver (`api/server/utils/tenantScope`). A pinned
   * actor's own company always wins over `?tenantId=`, so a company admin can
   * never reach another company by passing a query param. Injected rather than
   * imported because the resolver lives in the legacy Express tree.
   */
  resolveTenantScope: (req: ServerRequest) => string | undefined;
  /**
   * Shared company cascade (`api/server/utils/tenantResolution`) — the same
   * `resolveTenant` order used by the backfill and by SCIM. Reused, never
   * reimplemented: a second answer to "which company is this person in" would
   * make this screen disagree with the rest of the platform.
   */
  buildTenantCompanyResolver: () => Promise<TenantCompanyResolver>;
  /**
   * Escape hatch from the tenant-isolation ALS context, needed only to read the
   * users with NO company stamped (see `listUsersByCompany`). It cannot widen
   * what the actor sees — the isolation gate downstream decides that.
   */
  runAsSystem: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * Escrita do documento de usuário. Mesmo método usado pelas strategies de login
   * (`api/strategies/samlStrategy.js`) — não há um caminho de escrita novo aqui.
   */
  updateUser: (userId: string, data: Partial<IUser>) => Promise<IUser | null>;
  /**
   * Grava o `tenantId` de um usuário. Separado de `updateUser` porque o
   * `updateGuard` de `applyTenantIsolation` remove `tenantId` do `$set`; este
   * método roda sob `runAsSystem` justamente para o campo passar.
   *
   * Usado só na promoção a ADMIN de alguém sem empresa carimbada — ver o gate no
   * handler. Sem ele, essa promoção criaria um admin GLOBAL.
   */
  setUserTenantId: (userId: string, tenantId: string) => Promise<boolean>;
  /**
   * Busca um usuário, para a unicidade de e-mail antes da criação manual. Mesmo
   * método do modelo (o e-mail é normalizado para minúsculas lá).
   */
  findUser?: (
    searchCriteria: FilterQuery<IUser>,
    fieldsToSelect?: string | string[] | null,
  ) => Promise<IUser | null>;
  /**
   * Grava um usuário novo. Mesmo método do modelo, usado pelas strategies de login;
   * o saldo inicial é repassado para quem é criado pelo painel nascer igual a quem se
   * registra.
   */
  createUser?: (
    data: CreateUserRequest,
    balanceConfig?: BalanceConfig,
    disableTTL?: boolean,
    returnUser?: boolean,
  ) => Promise<Types.ObjectId | Partial<IUser>>;
  /**
   * Hash da senha. Injetado para o bcrypt ficar na camada JS do app, como os demais
   * colaboradores destes handlers.
   */
  hashPassword?: (password: string) => Promise<string> | string;
  /** Saldo inicial do deploy (o mesmo do registro público). */
  getBalanceConfig?: () => Promise<BalanceConfig | undefined> | BalanceConfig | undefined;
  /**
   * `AdminAuditLog` vive em `api/server/services/` e entra injetado, como em
   * `admin/config.ts`. Registra cada conta criada pelo painel: é uma conta com senha
   * fora do SSO, e quem a criou precisa ficar rastreável.
   */
  recordAudit?: (entry: {
    action: string;
    actorId: string;
    actorName: string;
    targetPrincipalType: string;
    targetPrincipalId: string;
    tenantId?: string;
    metadata?: Record<string, unknown>;
  }) => Promise<unknown>;
}

/** Resultado da decisão de empresa da conta criada: empresa (ou nenhuma) ou erro. */
type NewUserTenant =
  | { tenantId: string | undefined; error?: undefined }
  | { error: { status: number; code: string } };

/**
 * Empresa da conta criada pelo painel. Quem decide é o servidor, nunca o corpo da
 * requisição sozinho.
 *
 * - **Ator preso a uma empresa** (`tenantId` carimbado, inclusive o admin global
 *   promovido): a conta nasce na empresa dele. Pedir outra empresa é 403, e não é
 *   ignorado em silêncio (mesma regra do alvo de escrita em `admin/config.ts`: a tela
 *   diria que criou onde não criou). Escrita em outra empresa é do admin raiz, como
 *   em `groups.ts`.
 * - **Admin raiz** (sem `tenantId`), deploy **multiempresa** (`getKnownTenantIds()`
 *   não vazio): a empresa é OBRIGATÓRIA e tem de ser conhecida. Conta sem empresa num
 *   deploy multiempresa seria um usuário fora de qualquer empresa e, sendo ADMIN, um
 *   admin global fabricado por esta rota, que é o que a promoção de papel já impede.
 * - **Admin raiz**, deploy **sem empresas**: só com `SINGLE_TENANT_MODE=true` a conta
 *   nasce sem empresa, e pedir uma é 400. Sem mapa e sem a chave, o deploy não declarou
 *   o modo (pode ser um multiempresa que perdeu o mapa): recusa, como `groups.ts` e
 *   `governedModels.js` recusam escrita sem empresa fora do modo empresa única. Não
 *   relaxa a regra da Fase 0.
 */
function resolveNewUserTenant(req: ServerRequest, requested: unknown): NewUserTenant {
  if (requested !== undefined && requested !== null && typeof requested !== 'string') {
    return { error: { status: 400, code: 'invalid_tenant' } };
  }
  const pedido = typeof requested === 'string' ? requested.trim() : '';
  const callerTenant = req.user?.tenantId || undefined;

  if (callerTenant) {
    if (pedido && pedido !== callerTenant) {
      return { error: { status: 403, code: 'tenant_not_allowed' } };
    }
    return { tenantId: callerTenant };
  }

  const known = getKnownTenantIds();
  if (known.length === 0) {
    if (pedido) {
      return { error: { status: 400, code: 'invalid_tenant' } };
    }
    if (!isSingleTenantMode()) {
      return { error: { status: 400, code: 'tenant_mode_required' } };
    }
    return { tenantId: undefined };
  }
  if (!pedido) {
    return { error: { status: 400, code: 'tenant_required' } };
  }
  if (!isValidTenantId(pedido) || !known.includes(pedido)) {
    return { error: { status: 400, code: 'invalid_tenant' } };
  }
  return { tenantId: pedido };
}

export function createAdminUsersHandlers(deps: AdminUsersDeps): {
  listUsers: (req: ServerRequest, res: Response) => Promise<Response>;
  searchUsers: (req: ServerRequest, res: Response) => Promise<Response>;
  updateUserRole: (req: ServerRequest, res: Response) => Promise<Response>;
  deleteUser: (req: ServerRequest, res: Response) => Promise<Response>;
  createUser: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  const {
    findUsers,
    countUsers,
    beginAgentTriggerUserDeletion,
    cancelAgentTriggerUserDeletion,
    drainAgentTriggerDeliveriesForUser,
    prepareAgentTriggerUserPurge,
    cancelAgentTriggerUserPurge,
    purgeAgentTriggerDeliveriesForUser,
    revokeUserCodeEnvironmentWorkers,
    deleteUserCodeEnvironments,
    deleteUserById,
    invalidateCodeEnvironmentConfigCache,
    deleteConfig,
    deleteAclEntries,
    resolveTenantScope,
    buildTenantCompanyResolver,
    runAsSystem,
    updateUser,
    setUserTenantId,
    findUser,
    createUser,
    hashPassword,
    getBalanceConfig,
    recordAudit,
  } = deps;

  /**
   * Builds the Mongo filter for the user list from the `role` and `search` query
   * params. Tenant isolation is NOT applied here — it is injected by the
   * `applyTenantIsolation` plugin from the request's tenant context (ALS), so a
   * tenant admin only ever sees their own tenant and a global admin
   * (`crossTenantRead`) sees every tenant. This filter only narrows within that
   * already-scoped set. The same filter is used for both `findUsers` and
   * `countUsers` so the paginated `total` stays consistent with the rows.
   *
   * `tenantId` is deliberately NOT handled here: filtering by company cannot be
   * expressed as a Mongo filter, because the company of a user provisioned by
   * SCIM who never logged in is not in the document at all. That path lives in
   * `listUsersByCompany`.
   */
  function buildListFilter(query: ServerRequest['query']): FilterQuery<IUser> {
    const filter: FilterQuery<IUser> = {};

    const rawRole = typeof query.role === 'string' ? query.role.trim().toLowerCase() : '';
    if (rawRole === 'admin') {
      filter.role = SystemRoles.ADMIN;
    } else if (rawRole === 'user') {
      filter.role = SystemRoles.USER;
    }

    const rawSearch = typeof query.search === 'string' ? query.search.trim() : '';
    if (rawSearch.length >= 2 && rawSearch.length <= MAX_SEARCH_LENGTH) {
      const escaped = rawSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [{ name: regex }, { email: regex }, { username: regex }];
    }

    return filter;
  }

  /**
   * Company-filtered listing. Reached only when `?tenantId=` is present; without
   * it the caller keeps the plain Mongo path untouched.
   *
   * Mirrors `api/server/routes/admin/budget.js` (`GET /usage`): two reads — the
   * users with this company stamped, plus the users with NO company stamped —
   * then the full cascade (`tenantId` → e-mail domain → company group) decides
   * who actually belongs, then the isolation gate, then pagination in memory.
   *
   * The second read is what fixes the bug: `User.tenantId` is only stamped at
   * login (the SAML strategy) and by the backfill, so filtering by the raw
   * field alone shows one person in a company that has dozens.
   */
  async function listUsersByCompany(
    req: ServerRequest,
    res: Response,
    pagination: { limit: number; offset: number },
  ) {
    /* Pinned actor always wins over the query param. A falsy result here means
     * the actor has no company AND the requested slug was rejected by
     * `isValidTenantId` — answering "every company" to a request that asked for
     * one company would turn the gate below into a no-op, so this fails closed
     * with a 400 instead. */
    const scopedTenant = resolveTenantScope(req);
    if (!scopedTenant) {
      return res.status(400).json({ error: TENANT_ID_ERROR_MESSAGE });
    }

    const filter = buildListFilter(req.query);

    const [stampedUsers, unstampedUsers, tenantResolver] = await Promise.all([
      findUsers({ ...filter, tenantId: scopedTenant }, USER_LIST_FIELDS_WITH_MEMBER_KEY, {
        sort: { createdAt: -1 },
      }),
      /* `{ tenantId: null }` matches both the null field and the ABSENT field,
       * which is the intended semantics.
       *
       * `runAsSystem` is required: `User` applies `applyTenantIsolation`, and
       * inside the context of an actor with a company the plugin would layer
       * `.where({ tenantId: 'company-a' })` on top of `{ tenantId: null }` — a
       * contradictory filter, zero results, and the bug back in silence. This
       * does NOT widen what the actor sees: the read only returns people with no
       * company stamped, never somebody from another company, and the isolation
       * gate is right below. */
      runAsSystem(() =>
        findUsers({ ...filter, tenantId: null }, USER_LIST_FIELDS_WITH_MEMBER_KEY, {
          sort: { createdAt: -1 },
        }),
      ),
      /* One groups read per request, never one per user. */
      buildTenantCompanyResolver(),
    ]);

    /* The two reads are disjoint by construction — `tenantId` cannot be both a
     * non-empty slug and null — so concatenating cannot duplicate a row. */
    const scoped: CompanyScopedUser[] = [];
    for (const candidate of [...stampedUsers, ...unstampedUsers]) {
      const company = tenantResolver.resolve(candidate).tenantId;
      /* ISOLATION GATE. The cascade widens WHO is found for a company; it must
       * never widen WHICH companies an actor reaches. The Mongo filter already
       * bars anyone stamped with another company; this bars anyone who came in
       * through the unstamped read and resolved to another company (by domain or
       * by group).
       *
       * DELIBERATE DIVERGENCE from `budget.js:746`, which guards the same
       * comparison with `scopedTenant &&`. There, that prefix is load-bearing:
       * `GET /usage` legitimately serves "every company" when none is requested.
       * Here the filtered path is only ever reached WITH a company, so the
       * prefix would be dead — and worse than dead: it makes the gate collapse
       * into a no-op on the exact falsy value the 400 above exists to reject,
       * so the gate would depend on that guard instead of backstopping it.
       * Unconditional, a regression in the guard yields an empty list (every
       * `company !== undefined`) instead of a cross-company dump. */
      if (company !== scopedTenant) {
        continue;
      }
      scoped.push({ user: candidate, company });
    }

    /* Pagination in memory, only on this path: the set is already fully
     * materialized (the unstamped read cannot be expressed as a page in Mongo),
     * and `total` is counted AFTER the gate so it always matches the rows. */
    scoped.sort(compareByCreatedAtDesc);
    const { limit, offset } = pagination;
    const revealGlobalStatus = isGlobalAdmin(req.user);
    const users = scoped
      .slice(offset, offset + limit)
      .map(({ user, company }) => toListItem(user, company, revealGlobalStatus));

    return res
      .status(200)
      .json({ users, total: scoped.length, limit, offset, ...createPolicyHint(req) });
  }

  async function listUsersHandler(req: ServerRequest, res: Response) {
    try {
      const { limit, offset } = parsePagination(req.query);

      const rawTenantId = req.query.tenantId;
      /* `?tenantId=a&tenantId=b` arrives as an array. Falling through to the
       * unfiltered path would answer "every company in scope" to a request that
       * named two — a filter that silently lies, which is the whole bug class
       * this screen is being fixed for. Not an isolation hole (the ALS plugin
       * still scopes a pinned actor), so this is about not reporting a company's
       * headcount as the whole platform's. */
      if (Array.isArray(rawTenantId)) {
        return res.status(400).json({ error: TENANT_ID_ERROR_MESSAGE });
      }

      /* A cascata roda quando existe empresa em escopo — seja pedida na query,
       * seja a do próprio ator. O gatilho NÃO é só a presença do parâmetro:
       * um admin preso a `empresa-a` que abre a tela sem tocar em nada também
       * precisa da cascata, senão a visão padrão DELE esconde justamente os
       * usuários provisionados por SCIM que nunca logaram — o problema que esta
       * tela existe para resolver, escondido na própria empresa do admin.
       *
       * Isso REVISA a decisão anterior de manter o ator pinado no caminho
       * barato do Mongo: a paginação em memória custa mais, mas uma tela que
       * mostra menos gente do que a empresa tem é simplesmente errada. Alinha
       * também com `routes/admin/analytics.js`, que já liga a cascata por
       * "resolveTenantScope devolveu empresa", não por presença de parâmetro.
       *
       * Quem decide "existe empresa em escopo" é o `resolveTenantScope`
       * compartilhado, não uma cópia da regra aqui — é ele que conhece a exceção
       * do `crossTenantRead` (admin global com `tenantId` próprio). Ler
       * `req.user.tenantId` direto neste ponto mandaria esse ator para a cascata
       * com escopo vazio, e ele levaria um 400 no lugar da visão global.
       *
       * A presença do parâmetro continua no gatilho, e não é redundante: é o que
       * garante 400 para slug inválido de admin global. Sem ela,
       * `resolveTenantScope` devolveria `undefined` e o filtro seria ignorado em
       * silêncio — a mentira que esta tela existe para acabar.
       *
       * Admin GLOBAL sem parâmetro (com ou sem `crossTenantRead`) segue no
       * caminho barato: para ele "sem filtro" significa todas as empresas, e não
       * há empresa a resolver. */
      const requestedTenant = typeof rawTenantId === 'string' ? rawTenantId.trim() : '';
      if (requestedTenant || resolveTenantScope(req)) {
        return await listUsersByCompany(req, res, { limit, offset });
      }

      const filter = buildListFilter(req.query);
      const [users, total] = await Promise.all([
        findUsers(filter, USER_LIST_FIELDS, { limit, offset, sort: { createdAt: -1 } }),
        countUsers(filter),
      ]);

      const revealGlobalStatus = isGlobalAdmin(req.user);
      const mapped: AdminUserListItem[] = users.map((u) =>
        toListItem(u, u.tenantId, revealGlobalStatus),
      );

      return res
        .status(200)
        .json({ users: mapped, total, limit, offset, ...createPolicyHint(req) });
    } catch (error) {
      logger.error('[adminUsers] listUsers error:', error);
      return res.status(500).json({ error: 'Failed to list users' });
    }
  }

  async function searchUsersHandler(req: ServerRequest, res: Response) {
    try {
      const rawQ = req.query.q;
      const rawLimit = req.query.limit;
      const query = typeof rawQ === 'string' ? rawQ : undefined;
      const limitStr = typeof rawLimit === 'string' ? rawLimit : '20';
      const trimmed = query?.trim() ?? '';

      if (!trimmed) {
        return res.status(400).json({ error: 'Query parameter "q" is required' });
      }

      if (trimmed.length < 2) {
        return res.status(400).json({ error: 'Query must be at least 2 characters' });
      }

      if (trimmed.length > MAX_SEARCH_LENGTH) {
        return res
          .status(400)
          .json({ error: `Query must not exceed ${MAX_SEARCH_LENGTH} characters` });
      }

      const searchLimit = Math.min(Math.max(1, parseInt(limitStr, 10) || 20), 50);
      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`^${escaped}`, 'i');

      const users = await findUsers(
        { $or: [{ name: regex }, { email: regex }, { username: regex }] },
        '_id name email username avatar',
        { limit: searchLimit, sort: { name: 1 } },
      );

      const results: AdminUserSearchResult[] = users.map((u) => ({
        id: u._id?.toString() ?? '',
        name: u.name ?? '',
        email: u.email ?? '',
        username: u.username,
        avatarUrl: u.avatar,
      }));

      return res
        .status(200)
        .json({ users: results, total: results.length, capped: results.length >= searchLimit });
    } catch (error) {
      logger.error('[adminUsers] searchUsers error:', error);
      return res.status(500).json({ error: 'Failed to search users' });
    }
  }

  /**
   * Empresa RESOLVIDA de um único usuário, pela mesma cascata da listagem.
   *
   * Reusa `buildTenantCompanyResolver` em vez de ler `target.tenantId` cru: quem
   * foi provisionado por SCIM e nunca logou não tem o campo, e compará-lo com a
   * empresa do ator daria "não é da minha empresa" para alguém que é — um admin de
   * empresa não conseguiria promover metade do próprio time.
   */
  async function resolveCompanyOf(target: IUser): Promise<string | null> {
    const resolver = await buildTenantCompanyResolver();
    return resolver.resolve(target).tenantId;
  }

  /**
   * Quantos Admins Globais existem hoje.
   *
   * A condição é a `isGlobalAdmin` canônica traduzida para Mongo: papel ADMIN E
   * (sem empresa OU `crossTenantRead`). Contar só `crossTenantRead: true` deixava
   * de fora o admin sem empresa — que é o formato do admin raiz — e a guarda do
   * último admin global podia então zerar a administração da plataforma sem nem
   * disparar.
   *
   * Não precisa de `runAsSystem`: só ator global chega à guarda que usa esta
   * contagem (o alvo tem de ser global, e um ator de empresa é recusado antes), e
   * para os dois formatos de ator global o hook de leitura do plugin não filtra —
   * sem `tenantId` ele retorna cedo, com `crossTenantRead` ele retorna cedo.
   */
  function countGlobalAdmins(): Promise<number> {
    return countUsers({
      role: SystemRoles.ADMIN,
      $or: [{ crossTenantRead: true }, { tenantId: null }],
    });
  }

  /** `isGlobalAdmin` canônico E papel ADMIN — o que a guarda do último protege. */
  function isActiveGlobalAdmin(user: IUser): boolean {
    return isGlobalAdmin(user) && user.role === SystemRoles.ADMIN;
  }

  /**
   * PATCH /api/admin/users/:id/role — promove/rebaixa papel e status global.
   *
   * Regra de negócio (confirmada com o dono do produto): admin global gerencia
   * admins de QUALQUER empresa; admin de empresa gerencia admins só da própria e
   * nunca toca em status global — nem no dele.
   *
   * "Global" é `isGlobalAdmin` (`@librechat/data-schemas`), a MESMA definição que
   * `resolveTenantScope` usa para leitura ampla. Um segundo conceito de global aqui
   * criaria o absurdo de um ator ler os dados de uma empresa e não conseguir
   * promover ninguém nela.
   */
  async function updateUserRoleHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      if (!isValidObjectIdString(id)) {
        return res.status(400).json({ error: 'Invalid user ID format' });
      }

      const { role: rawRole, crossTenantRead: rawCrossTenantRead } = (req.body ?? {}) as {
        role?: unknown;
        crossTenantRead?: unknown;
      };
      const wantsRole = rawRole !== undefined;
      const wantsGlobal = rawCrossTenantRead !== undefined;

      if (!wantsRole && !wantsGlobal) {
        return res.status(400).json({ error: 'Nothing to update: send role or crossTenantRead' });
      }
      if (wantsRole && rawRole !== SystemRoles.ADMIN && rawRole !== SystemRoles.USER) {
        return res.status(400).json({ error: 'role must be ADMIN or USER' });
      }
      if (wantsGlobal && typeof rawCrossTenantRead !== 'boolean') {
        return res.status(400).json({ error: 'crossTenantRead must be a boolean' });
      }

      /** Empresa a carimbar junto com a promoção — ver o gate mais abaixo. */
      let companyToStamp: string | undefined;

      /* Auto-modificação é barrada antes de qualquer leitura ou autorização.
       * Decisão do dono: ninguém muda o próprio papel nem o próprio status global.
       * Isso apaga de uma vez a classe "sou o último admin global e me tirei sem
       * querer" — e é por isso que o guarda do último admin global abaixo só
       * precisa pensar em mudanças de um ator sobre OUTRO.
       *
       * Comparação em minúsculas porque `isValidObjectIdString` aceita hex
       * maiúsculo (`/i`) e `_id.toString()` sempre devolve minúsculo: mandar o
       * PRÓPRIO id em maiúsculas passava por aqui como se fosse outra pessoa, e
       * aí o admin raiz (ADMIN sem empresa, que `targetIsGlobalAdmin` não
       * reconhecia) se rebaixava a USER numa requisição — esta rota não tem a
       * guarda de "último ADMIN" que o delete tem. */
      const callerId = (req.user?._id?.toString() ?? req.user?.id)?.toLowerCase();
      if (callerId === id.toLowerCase()) {
        return res.status(403).json({ error: 'Cannot change your own role or global status' });
      }

      /* `runAsSystem` porque o alvo legítimo pode ser INVISÍVEL para o ator.
       *
       * Sem isto, a leitura roda sob o middleware de isolamento estrito, que
       * acrescenta `{tenantId: callerTenant}` — e um alvo cujo `tenantId` está
       * genuinamente AUSENTE (provisionado por SCIM, nunca logou) nunca casa esse
       * filtro. O handler devolvia 404 antes de chegar na lógica de carimbo abaixo,
       * ou seja: exatamente o caso que essa lógica existe para resolver não
       * funcionava. A listagem (`listUsersByCompany`) já encontra essa pessoa, pela
       * cascata; era só o PATCH que discordava da tela.
       *
       * Seguro por composição, e é aqui que está a parte delicada: o filtro do ALS
       * era uma SEGUNDA barreira de isolamento nesta rota. Removida, o gate de
       * empresa logo abaixo passa a ser a única — e ele é suficiente, porque é
       * incondicional, compara por igualdade estrita, e o primeiro degrau da
       * cascata é o `tenantId` já carimbado: alvo de outra empresa resolve para a
       * empresa dele e cai no 404. O efeito colateral é desejado: o PATCH passa a
       * autorizar exatamente o conjunto que a listagem mostra, que é o invariante
       * certo. O oráculo de existência que isto abriria (403 de `wantsGlobal` antes
       * do gate) já foi fechado ao inverter aquela ordem.
       *
       * `findUsers` é `async` e dá `await` na query internamente, então o `exec()`
       * dispara DENTRO do contexto. Não vale trocar por algo que devolva a query
       * crua: aí a execução escaparia do escopo, que é o bug que esta branch já
       * pagou uma vez com `Model.aggregate()`.
       *
       * `idOnTheSource` entra na projeção porque é a chave de `Group.memberIds`
       * (convenção `idOnTheSource || _id`): sem ela o degrau de GRUPO da cascata
       * nunca casa, e o alvo cuja empresa só se conhece por grupo continuaria dando
       * 404 mesmo com o `runAsSystem`. Mesma razão pela qual a listagem pede o campo. */
      const [target] = await runAsSystem(() =>
        findUsers({ _id: id }, 'role tenantId crossTenantRead email idOnTheSource', { limit: 1 }),
      );
      if (!target) {
        return res.status(404).json({ error: 'User not found' });
      }

      const callerIsGlobal = isGlobalAdmin(req.user);

      if (!callerIsGlobal) {
        const callerTenant = resolveTenantScope(req);
        const targetCompany = await resolveCompanyOf(target);
        /* 404, não 403: confirmar que a conta existe em outra empresa já é
         * vazamento de informação. Mesmo raciocínio que a listagem aplica na
         * leitura — o ator de empresa não deve saber quem existe fora dela.
         *
         * ANTES do 403 de `wantsGlobal`, de propósito: com a ordem invertida,
         * `{crossTenantRead: ...}` distinguia "existe em outra empresa" (403) de
         * "não existe" (404) — o oráculo que este 404 existe para fechar. */
        if (!callerTenant || targetCompany !== callerTenant) {
          return res.status(404).json({ error: 'User not found' });
        }

        /* `crossTenantRead` é território exclusivo do admin global, em QUALQUER
         * direção — inclusive setar `false`. Recusar explicitamente em vez de
         * ignorar o campo: ignorar em silêncio devolveria 200 para um pedido que
         * não foi atendido, e quem chamou acharia que funcionou. */
        if (wantsGlobal) {
          return res
            .status(403)
            .json({ error: 'Only a global admin can change global read status' });
        }

        /* Alvo global é intocável para ator de empresa, em qualquer campo. Sem
         * isto, a regra "admin de empresa nunca toca em status global" protegia só
         * o CAMPO: `{role: 'USER'}` sobre um admin global da própria empresa o
         * derrubava por outra porta, e a guarda do último só exigia que
         * existissem dois globais. 404 pelo mesmo motivo do gate acima. */
        if (isActiveGlobalAdmin(target)) {
          return res.status(404).json({ error: 'User not found' });
        }

        /* Promover para ADMIN quem não tem empresa carimbada criaria um admin
         * GLOBAL: `isGlobalAdmin` é `!tenantId || crossTenantRead`. O alvo aqui
         * resolveu para a empresa do ator pela cascata (domínio ou grupo), então a
         * empresa é conhecida e vai junto — o admin novo nasce preso a ela. Sem
         * isso, um ator de empresa fabricaria um admin global promovendo qualquer
         * conta provisionada por SCIM que nunca logou. */
        if (wantsRole && rawRole === SystemRoles.ADMIN && !target.tenantId) {
          companyToStamp = callerTenant;
        }
      }

      /* Guarda do último Admin Global. Só um ator global chega aqui com poder de
       * remover esse status, e a auto-modificação já está barrada, então o alvo é
       * sempre outra pessoa. Duas formas de derrubar o último: tirar a flag, ou
       * rebaixar para USER quem é global.
       *
       * `isActiveGlobalAdmin` e não `crossTenantRead === true`: o admin sem empresa
       * também é global pela definição canônica, e classificá-lo como comum fazia a
       * guarda não disparar justamente para o admin raiz. */
      const targetIsGlobalAdmin = isActiveGlobalAdmin(target);
      const removesGlobalFlag = wantsGlobal && rawCrossTenantRead === false;
      const demotesFromAdmin = wantsRole && rawRole === SystemRoles.USER;
      const removesGlobalStatus = targetIsGlobalAdmin && (removesGlobalFlag || demotesFromAdmin);
      if (removesGlobalStatus) {
        const globalAdmins = await countGlobalAdmins();
        if (globalAdmins <= 1) {
          return res.status(400).json({ error: 'Cannot remove the last global admin' });
        }
      }

      const update: Partial<IUser> = {};
      if (wantsRole) {
        update.role = rawRole as string;
      }
      if (wantsGlobal) {
        update.crossTenantRead = rawCrossTenantRead as boolean;
      }

      /* O carimbo vem ANTES do update, e a ordem é load-bearing.
       *
       * `updateUser` roda no contexto do ator, e o hook de ESCRITA do plugin é sempre
       * estrito: ele acrescenta `{tenantId: callerTenant}` ao filtro. Enquanto o alvo
       * não tiver empresa carimbada, NENHUMA escrita escopada o alcança — casaria zero
       * documentos e cairia no 404 abaixo. Ou seja: resolver só a LEITURA com
       * `runAsSystem` não destrava este caso, e foi isso que a validação ao vivo pegou.
       *
       * Carimbar primeiro torna a escrita legal em vez de alargá-la: o alvo passa a ser
       * membro da empresa do ator — que é a verdade que a cascata já afirmava — e o
       * update seguinte casa normalmente. A alternativa (rodar o `updateUser` sob
       * `runAsSystem`) alargaria escrita para qualquer empresa e reabriria o furo em que
       * um admin global pinado escreve fora da própria empresa.
       *
       * `setUserTenantId` roda sob `runAsSystem` internamente — é o único caminho que
       * consegue gravar `tenantId` (o `updateGuard` do plugin remove esse campo do
       * `$set` das escritas normais). */
      if (companyToStamp) {
        await setUserTenantId(id, companyToStamp);
      }

      const updated = await updateUser(id, update);
      /* `null` = a escrita não casou documento nenhum, e isso NÃO é um detalhe de
       * borda: o plugin de isolamento carimba a empresa do ator em toda escrita
       * (`writeMiddleware` é sempre estrito e não consulta `crossTenantRead`). Um
       * admin global PINADO numa empresa que rebaixa um admin de
       * outra lê o alvo, passa por todos os gates, e a escrita não casa nada.
       *
       * Sem esta checagem a resposta era montada a partir do valor PEDIDO e voltava
       * 200 dizendo "agora é USER", com o banco intocado — revogação de privilégio
       * reportada como sucesso, que é a pior forma de este endpoint falhar. Mesmo
       * padrão que `deleteUserHandler` já aplica em `deletedCount === 0`. */
      if (!updated) {
        return res.status(404).json({ error: 'User not found' });
      }

      /* Rede contra corrida, mesmo padrão de `deleteUserHandler`: duas remoções
       * simultâneas passam pela contagem acima e derrubam o último. Não dá para
       * desfazer com segurança daqui, então o que resta é deixar rastro alto.
       *
       * Em `try` próprio: uma falha nesta contagem POSTERIOR à escrita viraria 500
       * numa mutação que já foi aplicada, e o chamador desfaria uma mudança que
       * está no banco. */
      if (removesGlobalStatus) {
        try {
          const remaining = await countGlobalAdmins();
          if (remaining === 0) {
            logger.error(
              `[adminUsers] CRITICAL: last global admin removed via race condition, user: ${id}. ` +
                'Manual DB intervention required to restore a global admin.',
            );
          }
        } catch (err) {
          logger.error('[adminUsers] post-update global admin count failed:', err);
        }
      }

      /* Resposta montada SÓ a partir do documento devolvido pela escrita. Antes
       * havia fallback para o valor pedido (`update.role`), que é o que fazia a
       * escrita não-casada parecer sucesso. Se a escrita não casou, já saímos com
       * 404 acima; aqui `updated` é o estado real. */
      return res.status(200).json({
        user: {
          id,
          role: updated.role ?? target.role,
          crossTenantRead: updated.crossTenantRead === true,
        },
      });
    } catch (error) {
      logger.error('[adminUsers] updateUserRole error:', error);
      return res.status(500).json({ error: 'Failed to update user role' });
    }
  }

  async function deleteUserHandler(req: ServerRequest, res: Response) {
    let targetUserId: string | undefined;
    let triggerDeletionFence: Date | undefined;
    let userDeleted = false;

    try {
      const { id } = req.params as { id: string };
      targetUserId = id;

      if (!isValidObjectIdString(id)) {
        return res.status(400).json({ error: 'Invalid user ID format' });
      }

      const callerId = req.user?._id?.toString() ?? req.user?.id;
      if (callerId === id) {
        return res.status(403).json({ error: 'Cannot delete your own account' });
      }

      const [targetUser] = await findUsers({ _id: id }, 'role tenantId', { limit: 1 });
      if (targetUser?.role === SystemRoles.ADMIN) {
        const adminCount = await countUsers({ role: SystemRoles.ADMIN });
        if (adminCount <= 1) {
          return res.status(400).json({ error: 'Cannot delete the last admin user' });
        }
      }

      triggerDeletionFence = new Date();
      const fenceState = await beginAgentTriggerUserDeletion(id, triggerDeletionFence);
      if (fenceState === 'in_progress') {
        triggerDeletionFence = undefined;
        return res.status(409).json({ error: 'User deletion is already in progress' });
      }
      if (fenceState === 'missing') {
        triggerDeletionFence = undefined;
        return res.status(404).json({ error: 'User not found' });
      }
      await prepareAgentTriggerUserPurge(id, triggerDeletionFence, targetUser?.tenantId);
      await drainAgentTriggerDeliveriesForUser(id);

      const result = await deleteUserById(id);

      if (result.deletedCount === 0) {
        await cancelAgentTriggerUserPurge(id, triggerDeletionFence);
        await cancelAgentTriggerUserDeletion(id, triggerDeletionFence);
        triggerDeletionFence = undefined;
        return res.status(404).json({ error: 'User not found' });
      }
      userDeleted = true;
      let codeEnvironmentCleanupSafe = true;
      try {
        await revokeUserCodeEnvironmentWorkers?.(id);
      } catch (error) {
        codeEnvironmentCleanupSafe = false;
        logger.error('[adminUsers] failed to revoke code environment workers:', id, error);
      }
      await purgeAgentTriggerDeliveriesForUser(id);

      if (targetUser?.role === SystemRoles.ADMIN) {
        const remaining = await countUsers({ role: SystemRoles.ADMIN });
        if (remaining === 0) {
          logger.error(
            `[adminUsers] CRITICAL: last admin deleted via race condition, user: ${id}. ` +
              'Manual DB intervention required to restore an ADMIN user.',
          );
        }
      }

      const objectId = new Types.ObjectId(id);
      const cleanupResults = await Promise.allSettled([
        deleteConfig(PrincipalType.USER, id),
        ...(codeEnvironmentCleanupSafe ? [deleteUserCodeEnvironments(objectId)] : []),
        deleteAclEntries({ principalType: PrincipalType.USER, principalId: objectId }),
      ]);
      for (const r of cleanupResults) {
        if (r.status === 'rejected') {
          logger.error('[adminUsers] cascade cleanup failed for user:', id, r.reason);
        }
      }
      await invalidateCodeEnvironmentConfigCache(targetUser?.tenantId).catch((error: unknown) => {
        logger.error('[adminUsers] code environment cache invalidation failed:', id, error);
      });

      return res.status(200).json({ message: result.message || 'User deleted successfully' });
    } catch (error) {
      if (targetUserId != null && triggerDeletionFence != null && !userDeleted) {
        try {
          await cancelAgentTriggerUserPurge(targetUserId, triggerDeletionFence);
        } catch (purgeFenceError) {
          logger.error('[adminUsers] failed to disarm trigger purge recovery:', purgeFenceError);
        }
        try {
          await cancelAgentTriggerUserDeletion(targetUserId, triggerDeletionFence);
        } catch (fenceError) {
          logger.error('[adminUsers] failed to release trigger deletion fence:', fenceError);
        }
      }
      logger.error('[adminUsers] deleteUser error:', error);
      return res.status(500).json({ error: 'Failed to delete user' });
    }
  }

  /**
   * A criação manual só existe quando a chave do deploy está ligada E a rota injetou
   * o que ela precisa. Sem a injeção, a rota se comporta como desligada (fail-closed)
   * em vez de falhar no meio da gravação.
   */
  function isCreateAvailable(): boolean {
    return (
      isAdminUserCreateEnabled() &&
      isEmailLoginEnabled() &&
      !!findUser &&
      !!createUser &&
      !!hashPassword
    );
  }

  /**
   * Dica para a tela de Usuários: se oferece "Criar usuário" e se o ator está preso a
   * uma empresa (aí não há seletor de empresa). É só UX: quem decide é
   * `createUserHandler`.
   */
  function createPolicyHint(req: ServerRequest): {
    allowCreate: boolean;
    callerTenantId?: string;
  } {
    return {
      allowCreate: isCreateAvailable(),
      ...(req.user?.tenantId ? { callerTenantId: req.user.tenantId } : {}),
    };
  }

  /**
   * POST / — cria uma conta local (e-mail e senha) pelo painel.
   *
   * Existe para deploy sem SSO corporativo. Fail-closed pela chave
   * `ALLOW_ADMIN_USER_CREATE`: desligada, responde 403 sem ler nada. A empresa da
   * conta é decidida por `resolveNewUserTenant`.
   *
   * Leitura e escrita com contexto de empresa explícito, e não o da requisição:
   * - a unicidade do e-mail é conferida em TODAS as empresas (`runAsSystem`). E-mail
   *   repetido em duas empresas deixaria o login local ambíguo;
   * - a gravação roda no contexto da empresa da conta (`tenantStorage.run`). Assim o
   *   plugin de isolamento carimba o saldo inicial na mesma empresa do usuário. Para o
   *   admin raiz, o contexto da requisição não tem empresa nenhuma.
   */
  async function createUserHandler(req: ServerRequest, res: Response) {
    try {
      if (!isCreateAvailable() || !findUser || !createUser || !hashPassword) {
        return res.status(403).json({ error: 'admin_user_create_disabled' });
      }

      const body = (req.body ?? {}) as {
        name?: unknown;
        email?: unknown;
        password?: unknown;
        role?: unknown;
        tenantId?: unknown;
      };

      if (body.role !== SystemRoles.ADMIN && body.role !== SystemRoles.USER) {
        return res.status(400).json({ error: 'invalid_role' });
      }
      const role = body.role;
      /* Conta ADMIN só por ator ADMIN. Um delegado com MANAGE_USERS (papel USER, via
       * grant) não fabrica um admin, nem para si: é a mesma regra que impede a
       * auto-promoção no PATCH de papel. */
      if (role === SystemRoles.ADMIN && req.user?.role !== SystemRoles.ADMIN) {
        return res.status(403).json({ error: 'role_not_allowed' });
      }
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const rawEmail = typeof body.email === 'string' ? body.email.trim() : '';
      const email = rawEmail.toLowerCase();
      const password = typeof body.password === 'string' ? body.password : '';

      if (name.length < MIN_NAME_LENGTH || name.length > MAX_NAME_LENGTH) {
        return res.status(400).json({ error: 'invalid_name' });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        return res.status(400).json({ error: 'invalid_email' });
      }
      if (
        password.length < MIN_PASSWORD_LENGTH ||
        password.length > MAX_PASSWORD_LENGTH ||
        password.trim().length === 0
      ) {
        return res.status(400).json({ error: 'invalid_password' });
      }

      const destino = resolveNewUserTenant(req, body.tenantId);
      if (destino.error) {
        return res.status(destino.error.status).json({ error: destino.error.code });
      }
      const { tenantId } = destino;

      /* Domínio que o deploy atribui a OUTRA empresa decide contra o pedido. Sem isto, o
       * admin da empresa B criaria `pessoa@dominio-da-empresa-a` na B: o SSO da pessoa
       * passaria a esbarrar numa conta local de outra empresa, e o SCIM a adotaria.
       * Domínio fora do mapa não decide nada (o mapa não é lista de permissão). Mesmo
       * parser normalizado da cascata de empresa. */
      const empresaDoDominio = resolveTenant(
        { email },
        { domainMap: parseTenantGroupMap(process.env.TENANT_DOMAIN_MAP), groupMap: {} },
      ).tenantId;
      if (empresaDoDominio && empresaDoDominio !== tenantId) {
        return res.status(403).json({ error: 'email_domain_other_tenant' });
      }

      const existing = await runAsSystem(() => findUser({ email }, 'email _id'));
      if (existing) {
        return res.status(409).json({ error: 'email_in_use' });
      }

      const hashedPassword = await hashPassword(password);
      const balanceConfig = getBalanceConfig ? await getBalanceConfig() : undefined;

      const data: CreateUserRequest = {
        provider: 'local',
        email,
        name,
        role,
        password: hashedPassword,
        /* Garantido pelo admin: não depende de e-mail de verificação. */
        emailVerified: true,
        /* Também garantido pelo admin, que aceita os termos pela pessoa: sem isto o
         * primeiro login abriria o modal de termos do upstream. */
        termsAccepted: true,
        ...(tenantId ? { tenantId } : {}),
      };

      const gravar = () => createUser(data, balanceConfig, true, true) as Promise<Partial<IUser>>;
      const created = tenantId
        ? await tenantStorage.run(
            { tenantId, userId: req.user?.id ?? req.user?._id?.toString() },
            async () => gravar(),
          )
        : await gravar();

      const createdId = created._id?.toString() ?? '';
      if (recordAudit && createdId) {
        try {
          await recordAudit({
            action: 'user_created',
            actorId: req.user?.id ?? req.user?._id?.toString() ?? '',
            actorName: req.user?.name || req.user?.username || req.user?.email || '',
            targetPrincipalType: PrincipalType.USER,
            targetPrincipalId: createdId,
            tenantId: tenantId ?? req.user?.tenantId ?? undefined,
            metadata: { role, provider: 'local' },
          });
        } catch (error) {
          /* Auditoria é registro, não gate: a conta já existe. */
          logger.warn(
            `[adminUsers] auditoria da criação não registrada: ${(error as Error).message}`,
          );
        }
      }

      const mapped: AdminUserListItem = {
        id: createdId,
        name: created.name ?? '',
        username: created.username ?? '',
        email: created.email ?? '',
        avatar: created.avatar ?? '',
        role: created.role ?? SystemRoles.USER,
        provider: created.provider ?? 'local',
        openidProviderId: created.openidProviderId || undefined,
        openidIssuer: created.openidIssuer || undefined,
        tenantId: created.tenantId || undefined,
        createdAt: created.createdAt?.toISOString(),
        updatedAt: created.updatedAt?.toISOString(),
      };

      return res.status(201).json({ user: mapped });
    } catch (error) {
      if ((error as { code?: string })?.code === 'USER_LIMIT_REACHED') {
        logger.warn('[adminUsers] createUser blocked: MAX_USERS limit reached');
        return res.status(403).json({ error: 'user_limit_reached' });
      }
      /* Corrida com outra criação do mesmo e-mail na mesma empresa: o índice único
       * `{email, tenantId}` recusa a segunda gravação, que é conflito, não erro interno. */
      if ((error as { code?: number })?.code === 11000) {
        return res.status(409).json({ error: 'email_in_use' });
      }
      logger.error('[adminUsers] createUser error:', error);
      return res.status(500).json({ error: 'Failed to create user' });
    }
  }

  return {
    listUsers: listUsersHandler,
    searchUsers: searchUsersHandler,
    updateUserRole: updateUserRoleHandler,
    deleteUser: deleteUserHandler,
    createUser: createUserHandler,
  };
}
