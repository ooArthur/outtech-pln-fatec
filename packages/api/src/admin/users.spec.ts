import { Types } from 'mongoose';
import { PrincipalType, SystemRoles } from 'librechat-data-provider';
import { isValidTenantId, TENANT_ID_ERROR_MESSAGE } from '@librechat/data-schemas';
import type { IUser, UserDeleteResult } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { AdminUsersDeps, TenantCompanyResolver } from './users';
import type { ServerRequest } from '~/types/http';
import { createAdminUsersHandlers } from './users';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const validUserId = new Types.ObjectId().toString();

/**
 * `tenantId: null` é permitido de propósito, embora `IUser` declare
 * `string | undefined`: é o que o Mongo devolve quando o campo existe e está nulo
 * (a população que o caminho de empresa procura — provisionada por SCIM, nunca
 * logou). Restringir o dublê a `undefined` obrigaria os testes a simular um
 * documento que não é o que a coleção tem.
 */
function mockUser(
  overrides: Partial<Omit<IUser, 'tenantId'>> & { tenantId?: string | null } = {},
): IUser {
  return {
    _id: new Types.ObjectId(),
    name: 'Test User',
    username: 'testuser',
    email: 'test@example.com',
    avatar: 'https://example.com/avatar.png',
    role: 'USER',
    provider: 'local',
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-06-01'),
    ...overrides,
  } as IUser;
}

function createReqRes(
  overrides: {
    params?: Record<string, string>;
    query?: Record<string, string | string[]>;
    body?: Record<string, unknown>;
    user?: {
      _id?: Types.ObjectId;
      id?: string;
      role?: string;
      tenantId?: string;
      crossTenantRead?: boolean;
    };
  } = {},
) {
  const req = {
    params: overrides.params ?? {},
    query: overrides.query ?? {},
    body: overrides.body ?? {},
    user: overrides.user ?? { _id: new Types.ObjectId(), role: 'admin' },
  } as unknown as ServerRequest;

  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const res = { status, json } as unknown as Response;

  return { req, res, status, json };
}

/**
 * Mirrors `api/server/utils/tenantScope.js` — the real resolver lives in the
 * legacy Express tree and cannot be imported from this package. The ordering it
 * encodes (pinned actor wins, then a VALID query slug, else undefined) is the
 * security-relevant part, so it is reproduced exactly and over the real
 * `isValidTenantId`. The REAL resolver is wired and exercised end to end in
 * `api/server/routes/admin/users.test.js`; this double keeps the unit tests
 * honest about ordering without becoming the only evidence.
 */
function fakeResolveTenantScope(req: ServerRequest): string | undefined {
  const pinned = req.user?.tenantId;
  /* Espelha a exceção do `crossTenantRead` (`api/server/utils/tenantScope.js`):
   * `tenantId` próprio + leitura ampla é o admin global do schema, e para ele a
   * query decide. A função real tem suíte própria em
   * `api/server/utils/__tests__/tenantScope.spec.js`. */
  if (pinned && (req.user as { crossTenantRead?: boolean } | undefined)?.crossTenantRead !== true) {
    return pinned;
  }
  const q = req.query?.tenantId;
  const requested = typeof q === 'string' ? q.trim() : '';
  return requested && isValidTenantId(requested) ? requested : undefined;
}

/**
 * Stands in for `buildTenantCompanyResolver`: a stamped `tenantId` wins, and
 * otherwise the company comes from `companyByEmail` — standing for the
 * domain/group steps of the cascade, which is what pulls in people who never
 * logged in interactively.
 */
function fakeCompanyResolver(companyByEmail: Record<string, string> = {}): TenantCompanyResolver {
  return {
    resolve: (user) => {
      if (user.tenantId) {
        return { tenantId: user.tenantId, source: 'existing' };
      }
      const company = companyByEmail[user.email ?? ''];
      return company ? { tenantId: company, source: 'group' } : { tenantId: null, source: 'none' };
    },
  };
}

function createDeps(overrides: Partial<AdminUsersDeps> = {}): AdminUsersDeps {
  return {
    findUsers: jest.fn().mockResolvedValue([]),
    countUsers: jest.fn().mockResolvedValue(0),
    beginAgentTriggerUserDeletion: jest.fn().mockResolvedValue('acquired'),
    cancelAgentTriggerUserDeletion: jest.fn().mockResolvedValue(true),
    drainAgentTriggerDeliveriesForUser: jest.fn().mockResolvedValue(undefined),
    prepareAgentTriggerUserPurge: jest.fn().mockResolvedValue(undefined),
    cancelAgentTriggerUserPurge: jest.fn().mockResolvedValue(true),
    purgeAgentTriggerDeliveriesForUser: jest.fn().mockResolvedValue(undefined),
    revokeUserCodeEnvironmentWorkers: jest.fn().mockResolvedValue(0),
    deleteUserById: jest
      .fn()
      .mockResolvedValue({ deletedCount: 1, message: 'User was deleted successfully.' }),
    deleteUserCodeEnvironments: jest.fn().mockResolvedValue(0),
    invalidateCodeEnvironmentConfigCache: jest.fn().mockResolvedValue(undefined),
    deleteConfig: jest.fn().mockResolvedValue(null),
    deleteAclEntries: jest.fn().mockResolvedValue(undefined),
    resolveTenantScope: fakeResolveTenantScope,
    buildTenantCompanyResolver: jest.fn().mockResolvedValue(fakeCompanyResolver()),
    runAsSystem: <T>(fn: () => Promise<T>) => fn(),
    updateUser: jest.fn(
      async (id: string, data: Partial<IUser>) => ({ _id: id, ...data }) as IUser,
    ),
    setUserTenantId: jest.fn().mockResolvedValue(true),
    ...overrides,
  };
}

describe('createAdminUsersHandlers', () => {
  describe('listUsers', () => {
    it('returns paginated users with total count', async () => {
      const users = [
        mockUser({ _id: new Types.ObjectId(validUserId) }),
        mockUser({ name: 'Other' }),
      ];
      const deps = createDeps({
        findUsers: jest.fn().mockResolvedValue(users),
        countUsers: jest.fn().mockResolvedValue(2),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const response = json.mock.calls[0][0];
      expect(response.users).toHaveLength(2);
      expect(response.total).toBe(2);
      expect(response).toHaveProperty('limit');
      expect(response).toHaveProperty('offset');
      expect(response.users[0]).toHaveProperty('id');
      expect(response.users[0]).toHaveProperty('name');
      expect(response.users[0]).toHaveProperty('email');
      expect(response.users[0]).toHaveProperty('role');
    });

    it('passes pagination params to findUsers and count with the same filter', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const countUsers = jest.fn().mockResolvedValue(0);
      const deps = createDeps({ findUsers, countUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { limit: '10', offset: '20' } });

      await handlers.listUsers(req, res);

      expect(findUsers).toHaveBeenCalledWith({}, expect.any(String), {
        limit: 10,
        offset: 20,
        sort: { createdAt: -1 },
      });
      // Same (empty) filter is passed to countUsers so total stays consistent.
      expect(countUsers).toHaveBeenCalledWith({});
    });

    it('filters by role and applies the same filter to findUsers and countUsers', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const countUsers = jest.fn().mockResolvedValue(0);
      const deps = createDeps({ findUsers, countUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { role: 'admin' } });

      await handlers.listUsers(req, res);

      const findFilter = findUsers.mock.calls[0][0];
      expect(findFilter).toEqual({ role: SystemRoles.ADMIN });
      expect(countUsers).toHaveBeenCalledWith({ role: SystemRoles.ADMIN });
    });

    it('ignores role=all (no role filter)', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const deps = createDeps({ findUsers, countUsers: jest.fn().mockResolvedValue(0) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { role: 'all' } });

      await handlers.listUsers(req, res);

      expect(findUsers.mock.calls[0][0]).toEqual({});
    });

    it('filters by search across name, email and username with escaped regex', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const countUsers = jest.fn().mockResolvedValue(0);
      const deps = createDeps({ findUsers, countUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { search: 'a.b' } });

      await handlers.listUsers(req, res);

      const findFilter = findUsers.mock.calls[0][0];
      expect(findFilter.$or).toHaveLength(3);
      // The dot is escaped, so it matches a literal dot, not any char.
      expect((findFilter.$or[0].name as RegExp).source).toBe('a\\.b');
      expect(countUsers).toHaveBeenCalledWith(findFilter);
    });

    it('ignores search shorter than 2 characters', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const deps = createDeps({ findUsers, countUsers: jest.fn().mockResolvedValue(0) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { search: 'a' } });

      await handlers.listUsers(req, res);

      expect(findUsers.mock.calls[0][0]).toEqual({});
    });

    it('combines role and search into a single filter', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const deps = createDeps({ findUsers, countUsers: jest.fn().mockResolvedValue(0) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { role: 'user', search: 'ana' } });

      await handlers.listUsers(req, res);

      const findFilter = findUsers.mock.calls[0][0];
      expect(findFilter.role).toBe(SystemRoles.USER);
      expect(findFilter.$or).toHaveLength(3);
    });

    it('returns empty list when no users', async () => {
      const deps = createDeps();
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json.mock.calls[0][0].users).toEqual([]);
      expect(json.mock.calls[0][0].total).toBe(0);
    });

    it('returns 500 when findUsers throws', async () => {
      const deps = createDeps({ findUsers: jest.fn().mockRejectedValue(new Error('db down')) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to list users' });
    });

    it('returns 500 when countUsers throws', async () => {
      const deps = createDeps({
        countUsers: jest.fn().mockRejectedValue(new Error('count failed')),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to list users' });
    });

    it('includes openidProviderId and openidIssuer in the mapped payload', async () => {
      const users = [
        mockUser({
          _id: new Types.ObjectId(validUserId),
          name: 'SSO User',
          email: 'sso@facilis.com.br',
          role: 'USER',
          provider: 'openid',
          openidProviderId: 'facilis',
          openidIssuer: 'https://login.microsoftonline.com/tenant/v2.0',
        }),
      ];
      const deps = createDeps({
        findUsers: jest.fn().mockResolvedValue(users),
        countUsers: jest.fn().mockResolvedValue(1),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const payload = json.mock.calls[0][0];
      expect(payload.users[0].openidProviderId).toBe('facilis');
      expect(payload.users[0].openidIssuer).toBe('https://login.microsoftonline.com/tenant/v2.0');
    });

    it('requests the provider fields from the data layer', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const deps = createDeps({ findUsers, countUsers: jest.fn().mockResolvedValue(0) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes();

      await handlers.listUsers(req, res);

      const fields = findUsers.mock.calls[0][1] as string;
      expect(fields).toContain('openidProviderId');
      expect(fields).toContain('openidIssuer');
    });

    it('includes tenantId in the mapped payload when the user has one', async () => {
      const users = [
        mockUser({
          _id: new Types.ObjectId(validUserId),
          name: 'Tenant User',
          email: 'tenant@acme.com.br',
          tenantId: 'empresa-a',
        }),
      ];
      const deps = createDeps({
        findUsers: jest.fn().mockResolvedValue(users),
        countUsers: jest.fn().mockResolvedValue(1),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const payload = json.mock.calls[0][0];
      expect(payload.users[0].tenantId).toBe('empresa-a');
    });

    it('requests tenantId field from the data layer', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const deps = createDeps({ findUsers, countUsers: jest.fn().mockResolvedValue(0) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes();

      await handlers.listUsers(req, res);

      const fields = findUsers.mock.calls[0][1] as string;
      expect(fields).toContain('tenantId');
    });

    /* `crossTenantRead` na listagem é o que deixa a tela distinguir Admin de Admin
     * Global. Sem ele o menu rotula a ação ao contrário ("Tornar Admin Global"
     * para quem já é) e "não é possível remover o último admin global" chega como
     * erro sobre um estado que a tela nunca mostrou. */
    it('includes crossTenantRead in the mapped payload for a global admin', async () => {
      const users = [
        mockUser({
          _id: new Types.ObjectId(validUserId),
          role: SystemRoles.ADMIN,
          tenantId: 'empresa-a',
          crossTenantRead: true,
        }),
      ];
      const deps = createDeps({
        findUsers: jest.fn().mockResolvedValue(users),
        countUsers: jest.fn().mockResolvedValue(1),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes();

      await handlers.listUsers(req, res);

      expect(json.mock.calls[0][0].users[0].crossTenantRead).toBe(true);
    });

    it('normalizes a missing crossTenantRead to false, not undefined', async () => {
      const deps = createDeps({
        findUsers: jest
          .fn()
          .mockResolvedValue([mockUser({ _id: new Types.ObjectId(validUserId) })]),
        countUsers: jest.fn().mockResolvedValue(1),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes();

      await handlers.listUsers(req, res);

      expect(json.mock.calls[0][0].users[0].crossTenantRead).toBe(false);
    });

    it('requests crossTenantRead field from the data layer', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const deps = createDeps({ findUsers, countUsers: jest.fn().mockResolvedValue(0) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes();

      await handlers.listUsers(req, res);

      expect(findUsers.mock.calls[0][1] as string).toContain('crossTenantRead');
    });

    it('OMITS crossTenantRead for an actor pinned to a company', async () => {
      /* Admin de empresa não pode conceder nem remover status global (o handler de
       * papel recusa com 403 em qualquer direção), então o campo não lhe serve —
       * e serviria para mapear quem detém a leitura mais ampla da plataforma.
       * Ausente, a tela mostra "ADMIN" e esconde o item de menu global. */
      const deps = createDeps({
        findUsers: jest.fn().mockResolvedValue([
          mockUser({
            _id: new Types.ObjectId(validUserId),
            role: SystemRoles.ADMIN,
            tenantId: 'empresa-a',
            crossTenantRead: true,
          }),
        ]),
        countUsers: jest.fn().mockResolvedValue(1),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({
        user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
      });

      await handlers.listUsers(req, res);

      expect(json.mock.calls[0][0].users[0].crossTenantRead).toBeUndefined();
    });

    it('reveals crossTenantRead to a global admin PINNED to a company', async () => {
      /* `tenantId` + `crossTenantRead` é admin global: ele PODE mexer em status
       * global, então precisa ver o estado atual para o menu rotular a ação certa.
       * Reduzir o gate a `!tenantId` esconderia o campo dele. */
      const deps = createDeps({
        findUsers: jest.fn().mockResolvedValue([
          mockUser({
            _id: new Types.ObjectId(validUserId),
            role: SystemRoles.ADMIN,
            crossTenantRead: true,
          }),
        ]),
        countUsers: jest.fn().mockResolvedValue(1),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({
        user: {
          _id: new Types.ObjectId(),
          role: 'admin',
          tenantId: 'empresa-a',
          crossTenantRead: true,
        },
      });

      await handlers.listUsers(req, res);

      expect(json.mock.calls[0][0].users[0].crossTenantRead).toBe(true);
    });
  });

  /* ------------------------------------------------------------------------
   * Company filter (`?tenantId=`).
   *
   * The path mirrors `api/server/routes/admin/budget.js` (`GET /usage`): the
   * users with the company stamped, PLUS the users with none stamped, then the
   * full cascade decides who belongs, then the isolation gate, then pagination
   * in memory. The second read is the fix — `User.tenantId` is only stamped at
   * login and by the backfill, so a company provisioned entirely by SCIM showed
   * a handful of people out of dozens.
   * ---------------------------------------------------------------------- */
  describe('listUsers — company filter', () => {
    const stampedA = mockUser({ name: 'Ana', email: 'ana@empresa-a.com', tenantId: 'empresa-a' });
    /** No `tenantId`: provisioned by SCIM, never logged in. Cascade finds it. */
    const groupOnlyA = mockUser({ name: 'Bruno', email: 'bruno@empresa-a.com', tenantId: null });
    const groupOnlyB = mockUser({ name: 'Carla', email: 'carla@empresa-b.com', tenantId: null });
    const stampedB = mockUser({ name: 'Dora', email: 'dora@empresa-b.com', tenantId: 'empresa-b' });

    /** Splits the two reads the handler issues: stamped company vs. no company. */
    function findUsersByTenantFilter(stamped: IUser[], unstamped: IUser[]) {
      return jest.fn().mockImplementation((filter: { tenantId?: string | null }) => {
        if (filter.tenantId === null) {
          return Promise.resolve(unstamped);
        }
        return Promise.resolve(stamped.filter((u) => u.tenantId === filter.tenantId));
      });
    }

    it('keeps the plain Mongo path when tenantId is absent', async () => {
      const buildTenantCompanyResolver = jest.fn().mockResolvedValue(fakeCompanyResolver());
      const countUsers = jest.fn().mockResolvedValue(0);
      const deps = createDeps({ buildTenantCompanyResolver, countUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status } = createReqRes();

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(200);
      // The expensive cascade must not be built for an unfiltered request.
      expect(buildTenantCompanyResolver).not.toHaveBeenCalled();
      expect(countUsers).toHaveBeenCalled();
    });

    it('pinned actor gets the cascade with NO query param at all', async () => {
      /* A visão padrão do admin de empresa: dropdown em "Todas as empresas",
       * nenhum parâmetro na URL. Sem a cascata aqui, quem foi provisionado por
       * SCIM e nunca logou desaparece da PRÓPRIA tela do admin da empresa —
       * o problema que esta feature existe para resolver, escondido dentro da
       * empresa do ator.
       *
       * A leitura dos sem-empresa inclui gente de OUTRA empresa de propósito:
       * assim este teste também exercita o gate de isolamento no caminho novo,
       * em vez de depender só do filtro do Mongo. */
      const findUsers = findUsersByTenantFilter([stampedA], [groupOnlyA, groupOnlyB]);
      const countUsers = jest.fn().mockResolvedValue(99);
      const deps = createDeps({
        findUsers,
        countUsers,
        buildTenantCompanyResolver: jest.fn().mockResolvedValue(
          fakeCompanyResolver({
            'bruno@empresa-a.com': 'empresa-a',
            'carla@empresa-b.com': 'empresa-b',
          }),
        ),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({
        query: {},
        user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
      });

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const names = json.mock.calls[0][0].users.map((u: { name: string }) => u.name);
      // Bruno só existe na empresa pela cascata; o caminho barato o perderia.
      expect(names.sort()).toEqual(['Ana', 'Bruno']);
      // Carla resolve para empresa-b: o gate a barra mesmo sem parâmetro nenhum.
      expect(names).not.toContain('Carla');
      expect(json.mock.calls[0][0].total).toBe(2);
      expect(countUsers).not.toHaveBeenCalled();
    });

    it('pinned actor sees the same list with and without an explicit tenantId', async () => {
      const resolver = () =>
        jest.fn().mockResolvedValue(fakeCompanyResolver({ 'bruno@empresa-a.com': 'empresa-a' }));
      const pinned = {
        _id: new Types.ObjectId(),
        role: 'admin',
        tenantId: 'empresa-a',
      };

      const semParam = createReqRes({ query: {}, user: pinned });
      await createAdminUsersHandlers(
        createDeps({
          findUsers: findUsersByTenantFilter([stampedA], [groupOnlyA]),
          buildTenantCompanyResolver: resolver(),
        }),
      ).listUsers(semParam.req, semParam.res);

      const comParam = createReqRes({ query: { tenantId: 'empresa-a' }, user: pinned });
      await createAdminUsersHandlers(
        createDeps({
          findUsers: findUsersByTenantFilter([stampedA], [groupOnlyA]),
          buildTenantCompanyResolver: resolver(),
        }),
      ).listUsers(comParam.req, comParam.res);

      expect(semParam.json.mock.calls[0][0]).toEqual(comParam.json.mock.calls[0][0]);
    });

    it('pinned actor with crossTenantRead sees EVERY company, not just their own', async () => {
      /* Shape documentado no schema: `tenantId` próprio + `crossTenantRead`
       * é o admin global — lê todas as empresas, escreve só na própria. O dublê
       * de `resolveTenantScope` reproduz a exceção real
       * (`api/server/utils/tenantScope.js`), que tem suíte própria em
       * `api/server/utils/__tests__/tenantScope.spec.js`.
       *
       * Sem empresa resolvida ele cai no caminho barato do Mongo, que é o
       * comportamento certo para "todas as empresas": é o mesmo caminho do admin
       * global clássico. O que NÃO pode acontecer é ele levar 400 (escopo vazio
       * na cascata) nem ser pinado na própria empresa. */
      const findUsers = jest.fn().mockResolvedValue([stampedA, groupOnlyB]);
      const countUsers = jest.fn().mockResolvedValue(2);
      const buildTenantCompanyResolver = jest.fn().mockResolvedValue(fakeCompanyResolver());
      const deps = createDeps({ findUsers, countUsers, buildTenantCompanyResolver });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({
        query: {},
        user: {
          _id: new Types.ObjectId(),
          role: 'admin',
          tenantId: 'empresa-a',
          crossTenantRead: true,
        },
      });

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(200);
      // Vê gente de empresa-a E de empresa-b.
      expect(json.mock.calls[0][0].users.map((u: { name: string }) => u.name).sort()).toEqual([
        'Ana',
        'Carla',
      ]);
      expect(countUsers).toHaveBeenCalled();
      expect(buildTenantCompanyResolver).not.toHaveBeenCalled();
    });

    it('crossTenantRead actor can still narrow to one company by query', async () => {
      const findUsers = findUsersByTenantFilter([stampedA, stampedB], []);
      const deps = createDeps({ findUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({
        query: { tenantId: 'empresa-b' },
        user: {
          _id: new Types.ObjectId(),
          role: 'admin',
          tenantId: 'empresa-a',
          crossTenantRead: true,
        },
      });

      await handlers.listUsers(req, res);

      // Escolheu empresa-b e recebeu empresa-b — o param deixou de ser ignorado.
      expect(json.mock.calls[0][0].users.map((u: { name: string }) => u.name)).toEqual(['Dora']);
      const filters = findUsers.mock.calls.map((c) => c[0]);
      expect(filters).toContainEqual({ tenantId: 'empresa-b' });
    });

    it('pinned actor WITHOUT crossTenantRead is unaffected by that exception', async () => {
      /* Regressão do caso comum: a exceção não pode vazar para o admin de
       * empresa normal, que é a maioria. */
      const findUsers = findUsersByTenantFilter([stampedA, stampedB], [groupOnlyB]);
      const deps = createDeps({
        findUsers,
        buildTenantCompanyResolver: jest
          .fn()
          .mockResolvedValue(fakeCompanyResolver({ 'carla@empresa-b.com': 'empresa-b' })),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({
        query: { tenantId: 'empresa-b' },
        user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
      });

      await handlers.listUsers(req, res);

      expect(json.mock.calls[0][0].users.map((u: { name: string }) => u.name)).toEqual(['Ana']);
      const filters = findUsers.mock.calls.map((c) => c[0]);
      expect(filters).not.toContainEqual({ tenantId: 'empresa-b' });
    });

    it('global admin with no param stays on the cheap path', async () => {
      const buildTenantCompanyResolver = jest.fn().mockResolvedValue(fakeCompanyResolver());
      const countUsers = jest.fn().mockResolvedValue(7);
      const deps = createDeps({ buildTenantCompanyResolver, countUsers });
      const handlers = createAdminUsersHandlers(deps);
      // Ator sem empresa: "sem filtro" significa todas as empresas, e não há
      // empresa a resolver — a cascata seria trabalho jogado fora.
      const { req, res } = createReqRes({ query: {}, user: { _id: new Types.ObjectId() } });

      await handlers.listUsers(req, res);

      expect(buildTenantCompanyResolver).not.toHaveBeenCalled();
      expect(countUsers).toHaveBeenCalled();
    });

    it('includes the real lastLogin, and omits it when the user never logged in', async () => {
      const nunca = mockUser({
        name: 'Nunca',
        email: 'nunca@empresa-a.com',
        tenantId: 'empresa-a',
      });
      const logou = mockUser({
        name: 'Logou',
        email: 'logou@empresa-a.com',
        tenantId: 'empresa-a',
        lastLogin: new Date('2026-09-20T10:00:00.000Z'),
      });
      const findUsers = findUsersByTenantFilter([nunca, logou], []);
      const deps = createDeps({ findUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({ query: { tenantId: 'empresa-a' } });

      await handlers.listUsers(req, res);

      const porNome = Object.fromEntries(
        json.mock.calls[0][0].users.map((u: { name: string; lastLogin?: string }) => [u.name, u]),
      );
      expect(porNome.Logou.lastLogin).toBe('2026-09-20T10:00:00.000Z');
      // Nunca logou → ausente. Inventar data aqui é pior que não ter.
      expect(porNome.Nunca.lastLogin).toBeUndefined();
      expect(findUsers.mock.calls[0][1]).toContain('lastLogin');
    });

    it('reads both the stamped company and the users with no company', async () => {
      const findUsers = findUsersByTenantFilter([stampedA], [groupOnlyA]);
      const deps = createDeps({
        findUsers,
        buildTenantCompanyResolver: jest
          .fn()
          .mockResolvedValue(fakeCompanyResolver({ 'bruno@empresa-a.com': 'empresa-a' })),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: { tenantId: 'empresa-a' } });

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const filters = findUsers.mock.calls.map((c) => c[0]);
      expect(filters).toContainEqual({ tenantId: 'empresa-a' });
      expect(filters).toContainEqual({ tenantId: null });
      expect(json.mock.calls[0][0].users.map((u: { name: string }) => u.name).sort()).toEqual([
        'Ana',
        'Bruno',
      ]);
    });

    it('includes a user whose company comes only from the cascade, labelled with it', async () => {
      const findUsers = findUsersByTenantFilter([], [groupOnlyA]);
      const deps = createDeps({
        findUsers,
        buildTenantCompanyResolver: jest
          .fn()
          .mockResolvedValue(fakeCompanyResolver({ 'bruno@empresa-a.com': 'empresa-a' })),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({ query: { tenantId: 'empresa-a' } });

      await handlers.listUsers(req, res);

      const payload = json.mock.calls[0][0];
      expect(payload.users).toHaveLength(1);
      expect(payload.users[0].name).toBe('Bruno');
      // The raw document has no tenantId; the row must still show the company
      // the list was filtered BY, not an em dash.
      expect(payload.users[0].tenantId).toBe('empresa-a');
    });

    it('ISOLATION GATE: a user with no company resolving to another company is dropped', async () => {
      const findUsers = findUsersByTenantFilter([stampedA], [groupOnlyA, groupOnlyB]);
      const deps = createDeps({
        findUsers,
        buildTenantCompanyResolver: jest.fn().mockResolvedValue(
          fakeCompanyResolver({
            'bruno@empresa-a.com': 'empresa-a',
            'carla@empresa-b.com': 'empresa-b',
          }),
        ),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({ query: { tenantId: 'empresa-a' } });

      await handlers.listUsers(req, res);

      const payload = json.mock.calls[0][0];
      const names = payload.users.map((u: { name: string }) => u.name);
      expect(names).not.toContain('Carla');
      expect(names.sort()).toEqual(['Ana', 'Bruno']);
      expect(payload.total).toBe(2);
    });

    it('ISOLATION GATE: drops a user with no company that resolves to NO company', async () => {
      const orphan = mockUser({ name: 'Dora', email: 'dora@sem-empresa.com', tenantId: null });
      const findUsers = findUsersByTenantFilter([stampedA], [orphan]);
      const deps = createDeps({ findUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({ query: { tenantId: 'empresa-a' } });

      await handlers.listUsers(req, res);

      const names = json.mock.calls[0][0].users.map((u: { name: string }) => u.name);
      expect(names).toEqual(['Ana']);
    });

    it('pinned tenant admin cannot reach another company via ?tenantId=', async () => {
      /* The unstamped read is deliberately non-empty and resolves to the OTHER
       * company: with an empty second read the Mongo filter alone would carry
       * the test and the gate could be deleted without turning it red. */
      const findUsers = findUsersByTenantFilter([stampedA], [groupOnlyB]);
      const deps = createDeps({
        findUsers,
        buildTenantCompanyResolver: jest
          .fn()
          .mockResolvedValue(fakeCompanyResolver({ 'carla@empresa-b.com': 'empresa-b' })),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({
        query: { tenantId: 'empresa-b' },
        user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
      });

      await handlers.listUsers(req, res);

      const payload = json.mock.calls[0][0];
      expect(payload.users.map((u: { name: string }) => u.name)).toEqual(['Ana']);
      expect(payload.total).toBe(1);
      // Assert on the filter sent to Mongo too: a correct-looking response for
      // the wrong reason (a filter that happened to return one row) must fail.
      const filters = findUsers.mock.calls.map((c) => c[0]);
      expect(filters).toContainEqual({ tenantId: 'empresa-a' });
      expect(filters).not.toContainEqual({ tenantId: 'empresa-b' });
    });

    it('rejects an invalid company slug with 400 instead of listing every company', async () => {
      const findUsers = findUsersByTenantFilter([stampedA], [groupOnlyB]);
      const deps = createDeps({ findUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: { tenantId: 'NAO VALE' } });

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: TENANT_ID_ERROR_MESSAGE });
      // Fails closed: no read at all, so the gate can never degrade to a no-op.
      expect(findUsers).not.toHaveBeenCalled();
    });

    it('rejects an array-shaped tenantId instead of silently ignoring the filter', async () => {
      const findUsers = findUsersByTenantFilter([stampedA], [groupOnlyB]);
      const countUsers = jest.fn().mockResolvedValue(2);
      const deps = createDeps({ findUsers, countUsers });
      const handlers = createAdminUsersHandlers(deps);
      // `?tenantId=empresa-a&tenantId=empresa-b`
      const { req, res, status, json } = createReqRes({
        query: { tenantId: ['empresa-a', 'empresa-b'] },
      });

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: TENANT_ID_ERROR_MESSAGE });
      // The dangerous outcome is not an error but a silent full listing.
      expect(findUsers).not.toHaveBeenCalled();
      expect(countUsers).not.toHaveBeenCalled();
    });

    it.each([
      ['blank', ''],
      ['whitespace only', '   '],
    ])('treats a %s tenantId as "no company chosen", not as an error', async (_label, value) => {
      const buildTenantCompanyResolver = jest.fn().mockResolvedValue(fakeCompanyResolver());
      const countUsers = jest.fn().mockResolvedValue(3);
      const deps = createDeps({ buildTenantCompanyResolver, countUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status } = createReqRes({ query: { tenantId: value } });

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(buildTenantCompanyResolver).not.toHaveBeenCalled();
      expect(countUsers).toHaveBeenCalled();
    });

    it('applies role and search filters on top of the company filter', async () => {
      const findUsers = findUsersByTenantFilter([stampedA], []);
      const deps = createDeps({ findUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({
        query: { tenantId: 'empresa-a', role: 'admin', search: 'ana' },
      });

      await handlers.listUsers(req, res);

      for (const [filter] of findUsers.mock.calls) {
        expect(filter.role).toBe(SystemRoles.ADMIN);
        expect(filter.$or).toHaveLength(3);
      }
    });

    it('paginates in memory over the gated set, newest first', async () => {
      const stamped = [0, 1, 2, 3, 4].map((i) =>
        mockUser({
          name: `User ${i}`,
          email: `u${i}@empresa-a.com`,
          tenantId: 'empresa-a',
          createdAt: new Date(2025, 0, i + 1),
        }),
      );
      const findUsers = findUsersByTenantFilter(stamped, []);
      const deps = createDeps({ findUsers, countUsers: jest.fn().mockResolvedValue(999) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({
        query: { tenantId: 'empresa-a', limit: '2', offset: '2' },
      });

      await handlers.listUsers(req, res);

      const payload = json.mock.calls[0][0];
      // Newest first: User 4, User 3 | User 2, User 1 | User 0
      expect(payload.users.map((u: { name: string }) => u.name)).toEqual(['User 2', 'User 1']);
      expect(payload.limit).toBe(2);
      expect(payload.offset).toBe(2);
      // `total` is the size of the gated set, never `countUsers` (which cannot
      // count the cascade) — 999 here would mean the wrong source was used.
      expect(payload.total).toBe(5);
    });

    it('does not count with countUsers on the company path', async () => {
      const countUsers = jest.fn().mockResolvedValue(42);
      const deps = createDeps({
        findUsers: findUsersByTenantFilter([stampedA], []),
        countUsers,
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { tenantId: 'empresa-a' } });

      await handlers.listUsers(req, res);

      expect(countUsers).not.toHaveBeenCalled();
    });

    it('reads idOnTheSource for the group step without leaking it into the response', async () => {
      const findUsers = findUsersByTenantFilter([stampedA], []);
      const deps = createDeps({ findUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({ query: { tenantId: 'empresa-a' } });

      await handlers.listUsers(req, res);

      // Without it the group step silently never matches for SCIM users.
      expect(findUsers.mock.calls[0][1]).toContain('idOnTheSource');
      expect(json.mock.calls[0][0].users[0]).not.toHaveProperty('idOnTheSource');
    });

    it('reads the users with no company outside the tenant-isolation context', async () => {
      const runAsSystem = jest.fn(<T>(fn: () => Promise<T>) => fn());
      const deps = createDeps({
        findUsers: findUsersByTenantFilter([stampedA], [groupOnlyA]),
        /* `jest.fn` apaga o genérico do callback, então o Mock não é atribuível à
         * assinatura da dependência. O cast é só na fronteira — a variável segue
         * sendo um Mock, que é o que as asserções abaixo precisam. */
        runAsSystem: runAsSystem as AdminUsersDeps['runAsSystem'],
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { tenantId: 'empresa-a' } });

      await handlers.listUsers(req, res);

      // Inside a tenant context the plugin would layer the actor's company on
      // top of `{ tenantId: null }` — a contradictory filter, zero rows, bug back.
      expect(runAsSystem).toHaveBeenCalledTimes(1);
    });

    it('returns 500 when the cascade fails', async () => {
      const deps = createDeps({
        findUsers: findUsersByTenantFilter([stampedA], []),
        buildTenantCompanyResolver: jest.fn().mockRejectedValue(new Error('groups down')),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: { tenantId: 'empresa-a' } });

      await handlers.listUsers(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to list users' });
    });
  });

  describe('searchUsers', () => {
    it('returns matching users with total and capped flag', async () => {
      const users = [mockUser()];
      const deps = createDeps({ findUsers: jest.fn().mockResolvedValue(users) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: { q: 'test' } });

      await handlers.searchUsers(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const response = json.mock.calls[0][0];
      expect(response.users).toHaveLength(1);
      expect(response.total).toBe(1);
      expect(response.capped).toBe(false);
      expect(response.users[0]).toHaveProperty('id');
      expect(response.users[0]).toHaveProperty('name');
      expect(response.users[0]).toHaveProperty('email');
      expect(response.users[0]).toHaveProperty('username');
    });

    it('sets capped to true when results hit the limit', async () => {
      const users = Array.from({ length: 20 }, () => mockUser());
      const deps = createDeps({ findUsers: jest.fn().mockResolvedValue(users) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, json } = createReqRes({ query: { q: 'test', limit: '20' } });

      await handlers.searchUsers(req, res);

      const response = json.mock.calls[0][0];
      expect(response.total).toBe(20);
      expect(response.capped).toBe(true);
    });

    it('searches name, email, and username with anchored prefix regex', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const deps = createDeps({ findUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { q: 'test' } });

      await handlers.searchUsers(req, res);

      const filter = findUsers.mock.calls[0][0];
      expect(filter.$or).toHaveLength(3);
      expect(filter.$or[0]).toHaveProperty('name');
      expect(filter.$or[1]).toHaveProperty('email');
      expect(filter.$or[2]).toHaveProperty('username');
      expect(filter.$or[0].name.source).toBe('^test');
    });

    it('projects username in the field selection', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const deps = createDeps({ findUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { q: 'test' } });

      await handlers.searchUsers(req, res);

      const projection = findUsers.mock.calls[0][1];
      expect(projection).toContain('username');
    });

    it('escapes regex special characters in query', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const deps = createDeps({ findUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { q: 'test.user+1' } });

      await handlers.searchUsers(req, res);

      const filter = findUsers.mock.calls[0][0];
      expect(filter.$or[0].name).toBeInstanceOf(RegExp);
      expect(filter.$or[0].name.source).toBe('^test\\.user\\+1');
    });

    it('returns 400 when query is missing', async () => {
      const deps = createDeps();
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: {} });

      await handlers.searchUsers(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Query parameter "q" is required' });
    });

    it('returns 400 when query is empty string', async () => {
      const deps = createDeps();
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: { q: '' } });

      await handlers.searchUsers(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Query parameter "q" is required' });
    });

    it('returns 400 when query is whitespace-only', async () => {
      const deps = createDeps();
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: { q: '   ' } });

      await handlers.searchUsers(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Query parameter "q" is required' });
    });

    it('returns 400 when query is too short', async () => {
      const deps = createDeps();
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: { q: 'a' } });

      await handlers.searchUsers(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Query must be at least 2 characters' });
    });

    it('returns 400 when query exceeds max length', async () => {
      const deps = createDeps();
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: { q: 'a'.repeat(201) } });

      await handlers.searchUsers(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('200') }),
      );
    });

    it('treats array query param as missing', async () => {
      const deps = createDeps();
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: { q: ['foo', 'bar'] } });

      await handlers.searchUsers(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Query parameter "q" is required' });
    });

    it('passes limit to findUsers', async () => {
      const findUsers = jest.fn().mockResolvedValue([mockUser()]);
      const deps = createDeps({ findUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { q: 'User', limit: '3' } });

      await handlers.searchUsers(req, res);

      expect(findUsers).toHaveBeenCalledWith(expect.any(Object), expect.any(String), {
        limit: 3,
        sort: { name: 1 },
      });
    });

    it('caps limit at 50', async () => {
      const findUsers = jest.fn().mockResolvedValue([]);
      const deps = createDeps({ findUsers });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ query: { q: 'User', limit: '100' } });

      await handlers.searchUsers(req, res);

      expect(findUsers).toHaveBeenCalledWith(expect.any(Object), expect.any(String), {
        limit: 50,
        sort: { name: 1 },
      });
    });

    it('returns 500 on error', async () => {
      const deps = createDeps({ findUsers: jest.fn().mockRejectedValue(new Error('db down')) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: { q: 'test' } });

      await handlers.searchUsers(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to search users' });
    });
  });

  /* ------------------------------------------------------------------------
   * PATCH /:id/role — promoção/rebaixamento de papel e status de Admin Global.
   *
   * Mutação privilegiada: o cenário a provar ERRADO é "consigo virar Admin Global
   * sem ser um". "Global" é `isGlobalAdmin` (`@librechat/data-schemas`), a mesma
   * definição que `resolveTenantScope` usa para leitura ampla — um segundo conceito
   * criaria o absurdo de alcançar os dados de uma empresa e não poder promover
   * ninguém nela.
   * ---------------------------------------------------------------------- */
  describe('updateUserRole', () => {
    const TARGET_ID = new Types.ObjectId().toString();

    const globalActor = () => ({ _id: new Types.ObjectId(), role: 'admin' });
    const flaggedGlobalActor = () => ({
      _id: new Types.ObjectId(),
      role: 'admin',
      tenantId: 'empresa-a',
      crossTenantRead: true,
    });
    const tenantActor = (tenantId = 'empresa-a') => ({
      _id: new Types.ObjectId(),
      role: 'admin',
      tenantId,
    });

    const targetIn = (tenantId: string | null, over: Partial<IUser> = {}) =>
      mockUser({ _id: new Types.ObjectId(TARGET_ID), tenantId, ...over });

    function createRoleDeps(target: IUser, over: Partial<AdminUsersDeps> = {}) {
      return createDeps({
        findUsers: jest.fn().mockResolvedValue([target]),
        countUsers: jest.fn().mockResolvedValue(5),
        ...over,
      });
    }

    it('global actor promotes a user from ANOTHER company to ADMIN', async () => {
      const updateUser = jest.fn(
        async (id: string, data: Partial<IUser>) => ({ _id: id, ...data }) as IUser,
      );
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'USER' }), { updateUser }),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'ADMIN' },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(updateUser).toHaveBeenCalledWith(TARGET_ID, { role: SystemRoles.ADMIN });
      expect(json.mock.calls[0][0].user.role).toBe(SystemRoles.ADMIN);
    });

    it('global actor grants crossTenantRead to someone from another company', async () => {
      const updateUser = jest.fn(
        async (id: string, data: Partial<IUser>) => ({ _id: id, ...data }) as IUser,
      );
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'ADMIN' }), { updateUser }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { crossTenantRead: true },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(updateUser).toHaveBeenCalledWith(TARGET_ID, { crossTenantRead: true });
    });

    it('actor with tenantId + crossTenantRead counts as global', async () => {
      // Mesma definição de `resolveTenantScope`: a flag faz dele global.
      const updateUser = jest.fn(
        async (id: string, data: Partial<IUser>) => ({ _id: id, ...data }) as IUser,
      );
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'USER' }), { updateUser }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'ADMIN', crossTenantRead: true },
        user: flaggedGlobalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(updateUser).toHaveBeenCalledWith(TARGET_ID, {
        role: SystemRoles.ADMIN,
        crossTenantRead: true,
      });
    });

    it('tenant actor gets 404 for a user from ANOTHER company', async () => {
      const updateUser = jest.fn();
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'USER' }), { updateUser }),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'ADMIN' },
        user: tenantActor('empresa-a'),
      });

      await handlers.updateUserRole(req, res);

      // 404 e não 403: confirmar existência já é vazamento.
      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'User not found' });
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('tenant actor gets 403 for crossTenantRead, even inside their own company', async () => {
      const updateUser = jest.fn();
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-a', { role: 'ADMIN' }), { updateUser }),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: TARGET_ID },
        body: { crossTenantRead: false },
        user: tenantActor('empresa-a'),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledWith({
        error: 'Only a global admin can change global read status',
      });
      // Recusa explícita, não campo ignorado em silêncio.
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('tenant actor promotes a user INSIDE their own company', async () => {
      const updateUser = jest.fn(
        async (id: string, data: Partial<IUser>) => ({ _id: id, ...data }) as IUser,
      );
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-a', { role: 'USER' }), { updateUser }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'ADMIN' },
        user: tenantActor('empresa-a'),
      });

      await handlers.updateUserRole(req, res);

      // Caminho feliz não pode quebrar por excesso de trava.
      expect(status).toHaveBeenCalledWith(200);
      expect(updateUser).toHaveBeenCalledWith(TARGET_ID, { role: SystemRoles.ADMIN });
    });

    it('tenant actor reaches a target that only the CASCADE resolves to their company', async () => {
      /* Alvo sem `tenantId` gravado (SCIM, nunca logou): ler o campo cru diria
       * "não é da minha empresa" e o admin não conseguiria promover metade do time. */
      const updateUser = jest.fn(
        async (id: string, data: Partial<IUser>) => ({ _id: id, ...data }) as IUser,
      );
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn(null, { role: 'USER', email: 'bruno@empresa-a.com' }), {
          updateUser,
          buildTenantCompanyResolver: jest
            .fn()
            .mockResolvedValue(fakeCompanyResolver({ 'bruno@empresa-a.com': 'empresa-a' })),
        }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'ADMIN' },
        user: tenantActor('empresa-a'),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(updateUser).toHaveBeenCalledWith(TARGET_ID, { role: SystemRoles.ADMIN });
    });

    it.each([
      ['role', { role: 'USER' }],
      ['crossTenantRead', { crossTenantRead: false }],
    ])('ANY actor gets 403 changing their OWN %s', async (_label, body) => {
      const selfId = new Types.ObjectId();
      const updateUser = jest.fn();
      const countUsers = jest.fn().mockResolvedValue(1);
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn(null, { role: 'ADMIN', crossTenantRead: true }), {
          updateUser,
          countUsers,
        }),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: selfId.toString() },
        body,
        user: { _id: selfId, role: 'admin', crossTenantRead: true },
      });

      await handlers.updateUserRole(req, res);

      // Mesmo sendo o único admin do sistema: ninguém se rebaixa sozinho.
      expect(status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledWith({
        error: 'Cannot change your own role or global status',
      });
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('blocks removing crossTenantRead from the LAST global admin', async () => {
      const updateUser = jest.fn();
      const countUsers = jest.fn().mockResolvedValue(1);
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'ADMIN', crossTenantRead: true }), {
          updateUser,
          countUsers,
        }),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: TARGET_ID },
        body: { crossTenantRead: false },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Cannot remove the last global admin' });
      expect(updateUser).not.toHaveBeenCalled();
      /* A contagem tem que usar a definição CANÔNICA de global: papel ADMIN E
       * (sem empresa OU `crossTenantRead`). Contar só a flag deixava o admin raiz
       * (ADMIN sem empresa) fora da conta, e a guarda não disparava para ele. */
      expect(countUsers).toHaveBeenCalledWith({
        role: SystemRoles.ADMIN,
        $or: [{ crossTenantRead: true }, { tenantId: null }],
      });
    });

    it('blocks DEMOTING the last global admin to USER (same lockout, other door)', async () => {
      const updateUser = jest.fn();
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'ADMIN', crossTenantRead: true }), {
          updateUser,
          countUsers: jest.fn().mockResolvedValue(1),
        }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'USER' },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('allows removing crossTenantRead when 2+ global admins exist', async () => {
      const updateUser = jest.fn(
        async (id: string, data: Partial<IUser>) => ({ _id: id, ...data }) as IUser,
      );
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'ADMIN', crossTenantRead: true }), {
          updateUser,
          countUsers: jest.fn().mockResolvedValue(2),
        }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { crossTenantRead: false },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(updateUser).toHaveBeenCalledWith(TARGET_ID, { crossTenantRead: false });
    });

    it('does not run the last-global-admin guard for a target that is not one', async () => {
      const countUsers = jest.fn().mockResolvedValue(1);
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'USER', crossTenantRead: false }), {
          countUsers,
        }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'ADMIN' },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(countUsers).not.toHaveBeenCalled();
    });

    /* ----------------------------------------------------------------------
     * Achados da revisão de segurança adversarial. Cada teste aqui corresponde a
     * um caminho que ESTAVA aberto: a suíte passava inteira com todos eles.
     * -------------------------------------------------------------------- */

    it('tenant actor CANNOT demote a global admin of its own company via role=USER', async () => {
      /* A regra "admin de empresa nunca toca em status global" protegia só o CAMPO
       * `crossTenantRead`. `{role: 'USER'}` sobre um admin global da própria
       * empresa o derrubava por outra porta — e a guarda do último só exigia que
       * existissem DOIS globais, então não segurava. 404, não 403: o ator de
       * empresa não deve nem confirmar o que aquela conta é. */
      const updateUser = jest.fn();
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-a', { role: 'ADMIN', crossTenantRead: true }), {
          updateUser,
          countUsers: jest.fn().mockResolvedValue(5),
        }),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'USER' },
        user: tenantActor('empresa-a'),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'User not found' });
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('tenant actor still manages a NON-global admin of its own company', async () => {
      /* O contraponto do teste acima: a proteção é sobre alvo GLOBAL, não sobre
       * alvo ADMIN. Barrar os dois juntos tiraria do admin de empresa a gestão dos
       * próprios admins, que é o que a feature existe para dar. */
      const updateUser = jest.fn(async () => targetIn('empresa-a', { role: 'USER' }));
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-a', { role: 'ADMIN', crossTenantRead: false }), {
          updateUser,
        }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'USER' },
        user: tenantActor('empresa-a'),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(updateUser).toHaveBeenCalledWith(TARGET_ID, { role: SystemRoles.USER });
    });

    it('404, not 200, when the write matches no document (tenant-scoped write)', async () => {
      /* O plugin de isolamento carimba a empresa do ator em TODA escrita —
       * `crossTenantRead` só vale na leitura. Um admin global pinado numa empresa
       * que rebaixa um admin de outra lê o alvo, passa por todos os gates, e a
       * escrita casa zero documentos. A resposta era montada a partir do valor
       * PEDIDO e voltava 200 "agora é USER" com o banco intocado: revogação de
       * privilégio reportada como sucesso. */
      const updateUser = jest.fn().mockResolvedValue(null);
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'ADMIN' }), { updateUser }),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'USER' },
        user: flaggedGlobalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(updateUser).toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith(404);
      expect(status).not.toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ error: 'User not found' });
    });

    it('responds with the persisted state, never with the requested value', async () => {
      /* Se o banco devolver algo diferente do pedido (trigger, validador, corrida),
       * a resposta tem que contar o que ficou gravado. */
      const updateUser = jest
        .fn()
        .mockResolvedValue(targetIn('empresa-b', { role: 'ADMIN', crossTenantRead: false }));
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'USER' }), { updateUser }),
      );
      const { req, res, json } = createReqRes({
        params: { id: TARGET_ID },
        body: { crossTenantRead: true },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(json).toHaveBeenCalledWith({
        user: { id: TARGET_ID, role: 'ADMIN', crossTenantRead: false },
      });
    });

    it('blocks self-modification even when the id arrives in UPPERCASE hex', async () => {
      /* `isValidObjectIdString` aceita hex maiúsculo (`/i`) e `_id.toString()` dá
       * minúsculo, então o mesmo documento tinha duas grafias e a comparação de
       * igualdade falhava. Composto com a definição antiga de "global", o admin
       * raiz se rebaixava a USER numa requisição — esta rota não tem a guarda de
       * "último ADMIN" que o delete tem. */
      const selfId = new Types.ObjectId();
      const updateUser = jest.fn();
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn(null, { role: 'ADMIN' }), { updateUser }),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: selfId.toString().toUpperCase() },
        body: { role: 'USER' },
        user: { _id: selfId, role: 'admin' },
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledWith({
        error: 'Cannot change your own role or global status',
      });
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('guards the last global admin when the target is an ADMIN with NO company', async () => {
      /* Admin sem empresa é global pela definição canônica (`!tenantId`). A
       * classificação antiga exigia `crossTenantRead: true`, então o admin raiz não
       * era reconhecido e nenhuma guarda disparava ao rebaixá-lo. */
      const updateUser = jest.fn();
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn(null, { role: 'ADMIN', crossTenantRead: false }), {
          updateUser,
          countUsers: jest.fn().mockResolvedValue(1),
        }),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'USER' },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Cannot remove the last global admin' });
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('stamps the company when a tenant actor promotes someone with no company', async () => {
      /* `isGlobalAdmin` é `!tenantId || crossTenantRead`: promover a ADMIN quem não
       * tem empresa carimbada CRIA um admin global. É a população que a cascata
       * existe para achar (SCIM, nunca logou), então o caminho é legítimo — o que
       * não pode é o admin novo nascer sem empresa. */
      const setUserTenantId = jest.fn().mockResolvedValue(true);
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn(null, { role: 'USER', email: 'ana@empresa-a.com' }), {
          setUserTenantId,
          buildTenantCompanyResolver: jest
            .fn()
            .mockResolvedValue({ resolve: () => ({ tenantId: 'empresa-a' }) }),
        }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'ADMIN' },
        user: tenantActor('empresa-a'),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(setUserTenantId).toHaveBeenCalledWith(TARGET_ID, 'empresa-a');
    });

    it('does not stamp when the promoted target already has a company', async () => {
      const setUserTenantId = jest.fn();
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-a', { role: 'USER' }), { setUserTenantId }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'ADMIN' },
        user: tenantActor('empresa-a'),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(setUserTenantId).not.toHaveBeenCalled();
    });

    it('answers 404 (not 403) when a tenant actor sends crossTenantRead for ANOTHER company', async () => {
      /* Ordem das checagens: com o 403 de `wantsGlobal` antes do gate de empresa,
       * `{crossTenantRead: ...}` distinguia "existe em outra empresa" (403) de "não
       * existe" (404) — oráculo de existência que o 404 existe para fechar. */
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'USER' })),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: TARGET_ID },
        body: { crossTenantRead: true },
        user: tenantActor('empresa-a'),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'User not found' });
    });

    it('still answers 403 when a tenant actor sends crossTenantRead for its OWN company', async () => {
      /* O 404 acima não pode engolir a mensagem específica no caso em que o alvo é
       * da empresa do ator: aí a recusa é sobre a PERMISSÃO, e dizer isso é útil. */
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-a', { role: 'USER' })),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: TARGET_ID },
        body: { crossTenantRead: true },
        user: tenantActor('empresa-a'),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledWith({
        error: 'Only a global admin can change global read status',
      });
    });

    it('a failing post-update count does not turn an applied change into a 500', async () => {
      /* A contagem posterior à escrita é rede de corrida. Se ela lançar, o 500
       * faria o chamador desfazer uma mudança que já está no banco. */
      const countUsers = jest
        .fn()
        .mockResolvedValueOnce(3)
        .mockRejectedValueOnce(new Error('mongo caiu'));
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-b', { role: 'ADMIN', crossTenantRead: true }), {
          countUsers,
          updateUser: jest
            .fn()
            .mockResolvedValue(targetIn('empresa-b', { role: 'ADMIN', crossTenantRead: false })),
        }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { crossTenantRead: false },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(status).not.toHaveBeenCalledWith(500);
    });

    it('returns 400 for an invalid ObjectId', async () => {
      const handlers = createAdminUsersHandlers(createRoleDeps(targetIn('empresa-a')));
      const { req, res, status } = createReqRes({
        params: { id: 'nao-e-objectid' },
        body: { role: 'ADMIN' },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(400);
    });

    it('returns 404 when the target does not exist', async () => {
      const handlers = createAdminUsersHandlers(
        createDeps({ findUsers: jest.fn().mockResolvedValue([]) }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'ADMIN' },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(404);
    });

    it.each([
      ['empty body', {}],
      ['unknown role', { role: 'SUPERADMIN' }],
      ['non-boolean crossTenantRead', { crossTenantRead: 'sim' }],
    ])('returns 400 for %s', async (_label, body) => {
      const updateUser = jest.fn();
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-a'), { updateUser }),
      );
      const { req, res, status } = createReqRes({
        params: { id: TARGET_ID },
        body,
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('returns 500 when the write fails', async () => {
      const handlers = createAdminUsersHandlers(
        createRoleDeps(targetIn('empresa-a', { role: 'USER' }), {
          updateUser: jest.fn().mockRejectedValue(new Error('db down')),
        }),
      );
      const { req, res, status, json } = createReqRes({
        params: { id: TARGET_ID },
        body: { role: 'ADMIN' },
        user: globalActor(),
      });

      await handlers.updateUserRole(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to update user role' });
    });
  });

  describe('deleteUser', () => {
    it('deletes user and returns 200', async () => {
      const result: UserDeleteResult = {
        deletedCount: 1,
        message: 'User was deleted successfully.',
      };
      const deps = createDeps({ deleteUserById: jest.fn().mockResolvedValue(result) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ message: 'User was deleted successfully.' });
      expect(deps.beginAgentTriggerUserDeletion).toHaveBeenCalledWith(
        validUserId,
        expect.any(Date),
      );
      expect(deps.drainAgentTriggerDeliveriesForUser).toHaveBeenCalledWith(validUserId);
      expect(deps.prepareAgentTriggerUserPurge).toHaveBeenCalledWith(
        validUserId,
        expect.any(Date),
        undefined,
      );
      expect(deps.purgeAgentTriggerDeliveriesForUser).toHaveBeenCalledWith(validUserId);
      expect(deps.cancelAgentTriggerUserPurge).not.toHaveBeenCalled();
      expect(deps.cancelAgentTriggerUserDeletion).not.toHaveBeenCalled();
    });

    it('returns fallback message when result.message is empty', async () => {
      const result: UserDeleteResult = { deletedCount: 1, message: '' };
      const deps = createDeps({ deleteUserById: jest.fn().mockResolvedValue(result) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ message: 'User deleted successfully' });
    });

    it('returns 403 when deleting own account', async () => {
      const userId = new Types.ObjectId();
      const deps = createDeps();
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: userId.toString() },
        user: { _id: userId, role: 'admin' },
      });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledWith({ error: 'Cannot delete your own account' });
      expect(deps.deleteUserById).not.toHaveBeenCalled();
    });

    it('returns 400 when deleting the last admin', async () => {
      const targetId = new Types.ObjectId().toString();
      const deps = createDeps({
        findUsers: jest.fn().mockResolvedValue([mockUser({ role: SystemRoles.ADMIN })]),
        countUsers: jest.fn().mockResolvedValue(1),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: targetId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Cannot delete the last admin user' });
      expect(deps.deleteUserById).not.toHaveBeenCalled();
      expect(deps.countUsers).toHaveBeenCalledWith({ role: SystemRoles.ADMIN });
    });

    it('allows deleting an admin when other admins exist', async () => {
      const targetId = new Types.ObjectId().toString();
      const deps = createDeps({
        findUsers: jest.fn().mockResolvedValue([mockUser({ role: SystemRoles.ADMIN })]),
        countUsers: jest.fn().mockResolvedValue(3),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status } = createReqRes({ params: { id: targetId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(deps.deleteUserById).toHaveBeenCalledWith(targetId);
    });

    it('does not check admin count when target is a regular user', async () => {
      const targetId = new Types.ObjectId().toString();
      const deps = createDeps({
        findUsers: jest.fn().mockResolvedValue([mockUser({ role: 'USER' })]),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status } = createReqRes({ params: { id: targetId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(deps.countUsers).not.toHaveBeenCalled();
    });

    it('cascades cleanup of Config, code environments, and AclEntries', async () => {
      const result: UserDeleteResult = {
        deletedCount: 1,
        message: 'User was deleted successfully.',
      };
      const deps = createDeps({ deleteUserById: jest.fn().mockResolvedValue(result) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(deps.deleteConfig).toHaveBeenCalledWith(PrincipalType.USER, validUserId);
      expect(deps.deleteUserCodeEnvironments).toHaveBeenCalledWith(expect.any(Types.ObjectId));
      expect(deps.invalidateCodeEnvironmentConfigCache).toHaveBeenCalledWith(undefined);
      expect(deps.deleteAclEntries).toHaveBeenCalledWith({
        principalType: PrincipalType.USER,
        principalId: expect.any(Types.ObjectId),
      });
    });

    it('returns success even when cascade cleanup partially fails', async () => {
      const result: UserDeleteResult = {
        deletedCount: 1,
        message: 'User was deleted successfully.',
      };
      const deps = createDeps({
        deleteUserById: jest.fn().mockResolvedValue(result),
        deleteConfig: jest.fn().mockRejectedValue(new Error('cleanup failed')),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ message: 'User was deleted successfully.' });
    });

    it('preserves code environment records when revocation marking fails', async () => {
      const deps = createDeps({
        revokeUserCodeEnvironmentWorkers: jest.fn().mockRejectedValue(new Error('mongo down')),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      expect(deps.deleteUserById).toHaveBeenCalledWith(validUserId);
      expect(deps.deleteUserCodeEnvironments).not.toHaveBeenCalled();
    });

    it('does not cascade when user is not found', async () => {
      const result: UserDeleteResult = { deletedCount: 0, message: '' };
      const deps = createDeps({ deleteUserById: jest.fn().mockResolvedValue(result) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(deps.deleteConfig).not.toHaveBeenCalled();
      expect(deps.deleteUserCodeEnvironments).not.toHaveBeenCalled();
      expect(deps.deleteAclEntries).not.toHaveBeenCalled();
      expect(deps.purgeAgentTriggerDeliveriesForUser).not.toHaveBeenCalled();
      expect(deps.cancelAgentTriggerUserDeletion).toHaveBeenCalledWith(
        validUserId,
        expect.any(Date),
      );
      expect(deps.cancelAgentTriggerUserPurge).toHaveBeenCalledWith(validUserId, expect.any(Date));
    });

    it('returns 400 for invalid ObjectId', async () => {
      const deps = createDeps();
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: 'not-valid' } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid user ID format' });
    });

    it('returns 404 when user not found', async () => {
      const result: UserDeleteResult = { deletedCount: 0, message: '' };
      const deps = createDeps({ deleteUserById: jest.fn().mockResolvedValue(result) });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'User not found' });
    });

    it('returns 500 on error', async () => {
      const deps = createDeps({
        deleteUserById: jest.fn().mockRejectedValue(new Error('db crash')),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to delete user' });
      expect(deps.cancelAgentTriggerUserDeletion).toHaveBeenCalledWith(
        validUserId,
        expect.any(Date),
      );
      expect(deps.cancelAgentTriggerUserPurge).toHaveBeenCalledWith(validUserId, expect.any(Date));
      expect(deps.purgeAgentTriggerDeliveriesForUser).not.toHaveBeenCalled();
    });

    it('does not delete while another deletion owns the trigger fence', async () => {
      const deps = createDeps({
        beginAgentTriggerUserDeletion: jest.fn().mockResolvedValue('in_progress'),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(409);
      expect(json).toHaveBeenCalledWith({ error: 'User deletion is already in progress' });
      expect(deps.drainAgentTriggerDeliveriesForUser).not.toHaveBeenCalled();
      expect(deps.deleteUserById).not.toHaveBeenCalled();
      expect(deps.cancelAgentTriggerUserDeletion).not.toHaveBeenCalled();
    });

    it('returns not found without draining when the trigger fence principal is missing', async () => {
      const deps = createDeps({
        beginAgentTriggerUserDeletion: jest.fn().mockResolvedValue('missing'),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'User not found' });
      expect(deps.drainAgentTriggerDeliveriesForUser).not.toHaveBeenCalled();
      expect(deps.deleteUserById).not.toHaveBeenCalled();
      expect(deps.cancelAgentTriggerUserDeletion).not.toHaveBeenCalled();
    });

    it('drains before commit and purges only after the user is deleted', async () => {
      const deps = createDeps();
      const handlers = createAdminUsersHandlers(deps);
      const { req, res } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      const beginOrder = (deps.beginAgentTriggerUserDeletion as jest.Mock).mock
        .invocationCallOrder[0];
      const prepareOrder = (deps.prepareAgentTriggerUserPurge as jest.Mock).mock
        .invocationCallOrder[0];
      const drainOrder = (deps.drainAgentTriggerDeliveriesForUser as jest.Mock).mock
        .invocationCallOrder[0];
      const deleteOrder = (deps.deleteUserById as jest.Mock).mock.invocationCallOrder[0];
      const revokeCodeOrder = (deps.revokeUserCodeEnvironmentWorkers as jest.Mock).mock
        .invocationCallOrder[0];
      const deleteCodeOrder = (deps.deleteUserCodeEnvironments as jest.Mock).mock
        .invocationCallOrder[0];
      const purgeOrder = (deps.purgeAgentTriggerDeliveriesForUser as jest.Mock).mock
        .invocationCallOrder[0];
      expect(beginOrder).toBeLessThan(drainOrder);
      expect(beginOrder).toBeLessThan(prepareOrder);
      expect(prepareOrder).toBeLessThan(drainOrder);
      expect(drainOrder).toBeLessThan(deleteOrder);
      expect(deleteOrder).toBeLessThan(revokeCodeOrder);
      expect(revokeCodeOrder).toBeLessThan(deleteCodeOrder);
      expect(deleteOrder).toBeLessThan(purgeOrder);
    });

    it('leaves durable purge recovery armed when immediate post-commit cleanup fails', async () => {
      const deps = createDeps({
        purgeAgentTriggerDeliveriesForUser: jest.fn().mockRejectedValue(new Error('db down')),
      });
      const handlers = createAdminUsersHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validUserId } });

      await handlers.deleteUser(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to delete user' });
      expect(deps.deleteUserById).toHaveBeenCalledWith(validUserId);
      expect(deps.prepareAgentTriggerUserPurge).toHaveBeenCalled();
      expect(deps.cancelAgentTriggerUserPurge).not.toHaveBeenCalled();
      expect(deps.cancelAgentTriggerUserDeletion).not.toHaveBeenCalled();
    });
  });
});
