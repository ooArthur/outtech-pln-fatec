import { Types } from 'mongoose';
import { PrincipalType } from 'librechat-data-provider';
import { SystemCapabilities, expandImplications } from '@librechat/data-schemas';
import type { ISystemGrant } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { TenantCompanyResolver } from './users';
import type { ServerRequest } from '~/types/http';
import type { AdminGrantsDeps } from './grants';
import { createAdminGrantsHandlers } from './grants';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const validObjectId = new Types.ObjectId().toString();

function mockGrant(overrides: Partial<ISystemGrant> = {}): ISystemGrant {
  return {
    _id: new Types.ObjectId(),
    principalType: PrincipalType.ROLE,
    principalId: 'editor',
    capability: SystemCapabilities.READ_USERS,
    grantedAt: new Date(),
    ...overrides,
  } as ISystemGrant;
}

function createReqRes(
  overrides: {
    params?: Record<string, string>;
    query?: Record<string, string>;
    body?: Record<string, unknown>;
    user?: { _id: Types.ObjectId; role: string; tenantId?: string; crossTenantRead?: boolean };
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
 * Faz o papel de `buildTenantCompanyResolver` no gate de empresa do alvo: o
 * `tenantId` carimbado ganha e, na falta dele, a empresa vem de `companyByEmail`
 * — que representa os degraus de domínio/grupo da cascata, exatamente a
 * população (provisionada por SCIM, nunca logou) que o gate não pode recusar.
 * Mesmo dublê usado em `users.spec.ts`.
 */
function fakeCompanyResolver(companyByEmail: Record<string, string> = {}): TenantCompanyResolver {
  return {
    resolve: (user) => {
      if (user.tenantId) {
        return { tenantId: user.tenantId, source: 'existing' };
      }
      const fromDomain = companyByEmail[user.email ?? ''];
      return fromDomain
        ? { tenantId: fromDomain, source: 'domain' }
        : { tenantId: null, source: 'none' };
    },
  };
}

function createDeps(overrides: Partial<AdminGrantsDeps> = {}): AdminGrantsDeps {
  return {
    listGrants: jest.fn().mockResolvedValue([]),
    countGrants: jest.fn().mockResolvedValue(0),
    getCapabilitiesForPrincipal: jest.fn().mockResolvedValue([]),
    getCapabilitiesForPrincipals: jest.fn().mockResolvedValue([]),
    grantCapability: jest.fn().mockResolvedValue({ grant: mockGrant(), created: true }),
    revokeCapability: jest.fn().mockResolvedValue({ deletedCount: 1 }),
    getUserPrincipals: jest.fn().mockResolvedValue([
      { principalType: PrincipalType.USER, principalId: new Types.ObjectId() },
      { principalType: PrincipalType.ROLE, principalId: 'admin' },
    ]),
    hasCapabilityForPrincipals: jest.fn().mockResolvedValue(true),
    getHeldCapabilities: jest
      .fn()
      .mockResolvedValue(
        new Set([
          SystemCapabilities.READ_ROLES,
          SystemCapabilities.READ_GROUPS,
          SystemCapabilities.READ_USERS,
          SystemCapabilities.MANAGE_ROLES,
          SystemCapabilities.MANAGE_GROUPS,
          SystemCapabilities.MANAGE_USERS,
        ]),
      ),
    getCachedPrincipals: jest.fn().mockReturnValue(undefined),
    /* Por padrão o alvo EXISTE e não tem empresa carimbada (grant de plataforma
     * pelo admin global passa). Os testes do gate de empresa definem o alvo. */
    findUsers: jest.fn().mockResolvedValue([{ _id: 'alvo-padrao', email: 'alvo@exemplo.com' }]),
    findGroupById: jest.fn().mockResolvedValue({ _id: 'grupo-padrao' }),
    /* Sem nenhum grupo por padrão: os testes de nome definem o que existe. */
    findGroupsByIds: jest.fn().mockResolvedValue([]),
    buildTenantCompanyResolver: jest.fn().mockResolvedValue(fakeCompanyResolver()),
    runAsSystem: <T>(fn: () => Promise<T>) => fn(),
    ...overrides,
  };
}

describe('createAdminGrantsHandlers', () => {
  describe('listGrants', () => {
    it('returns grants with pagination metadata', async () => {
      const grants = [mockGrant(), mockGrant({ capability: SystemCapabilities.MANAGE_ROLES })];
      const deps = createDeps({
        listGrants: jest.fn().mockResolvedValue(grants),
        countGrants: jest.fn().mockResolvedValue(2),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listGrants(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const response = json.mock.calls[0][0];
      expect(response.grants).toEqual(grants);
      expect(response).toHaveProperty('total', 2);
      expect(response).toHaveProperty('limit');
      expect(response).toHaveProperty('offset');
    });

    it('returns empty array when no grants exist', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listGrants(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const response = json.mock.calls[0][0];
      expect(response.grants).toEqual([]);
      expect(response.total).toBe(0);
    });

    it('passes principalTypes filter based on caller read permissions', async () => {
      const deps = createDeps({
        getHeldCapabilities: jest.fn().mockResolvedValue(new Set([SystemCapabilities.READ_ROLES])),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes();

      await handlers.listGrants(req, res);

      expect(deps.listGrants).toHaveBeenCalledWith(
        expect.objectContaining({ principalTypes: [PrincipalType.ROLE] }),
      );
      expect(deps.countGrants).toHaveBeenCalledWith(
        expect.objectContaining({ principalTypes: [PrincipalType.ROLE] }),
      );
    });

    it('returns empty grants when caller has no read permissions', async () => {
      const deps = createDeps({
        getHeldCapabilities: jest.fn().mockResolvedValue(new Set()),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listGrants(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const response = json.mock.calls[0][0];
      expect(response.grants).toEqual([]);
      expect(response.total).toBe(0);
      expect(deps.listGrants).not.toHaveBeenCalled();
      expect(deps.countGrants).not.toHaveBeenCalled();
    });

    it('passes limit and offset from query params', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({ query: { limit: '10', offset: '20' } });

      await handlers.listGrants(req, res);

      expect(deps.listGrants).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 10, offset: 20 }),
      );
    });

    it('passes tenantId to dep calls', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({
        user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'tenant-1' },
      });

      await handlers.listGrants(req, res);

      expect(deps.getHeldCapabilities).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1' }),
      );
      expect(deps.listGrants).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1' }),
      );
    });

    describe('tenant visibility', () => {
      it('global caller with no tenantId param sees every tenant', async () => {
        const grants = [mockGrant({ tenantId: 'empresa-a' }), mockGrant()];
        const deps = createDeps({
          listGrants: jest.fn().mockResolvedValue(grants),
          countGrants: jest.fn().mockResolvedValue(2),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, json } = createReqRes({
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.listGrants(req, res);

        expect(deps.listGrants).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: undefined, allTenants: true }),
        );
        expect(deps.countGrants).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: undefined, allTenants: true }),
        );
        expect(json.mock.calls[0][0].grants).toEqual(grants);
      });

      it('global caller honors ?tenantId= to narrow the view', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          query: { tenantId: 'empresa-a' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.listGrants(req, res);

        expect(deps.listGrants).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-a', allTenants: false }),
        );
        expect(deps.getHeldCapabilities).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-a' }),
        );
      });

      it('tenant caller ignores ?tenantId= and stays pinned', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          query: { tenantId: 'empresa-a' },
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-b' },
        });

        await handlers.listGrants(req, res);

        expect(deps.listGrants).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-b', allTenants: false }),
        );
      });

      /**
       * Tarefa 0 — nome do principal na lista.
       *
       * A tela mostrava `principalId` cru porque o nome era resolvido no cliente
       * pela listagem de usuários (primeiros 200, contra ~3.650 contas). O nome
       * passa a vir do servidor, em lote, e só para quem pode vê-lo (E6).
       */
      describe('nome do principal (Tarefa 0)', () => {
        const idUsuario = new Types.ObjectId().toString();
        const idGrupo = new Types.ObjectId().toString();

        it('admin global recebe o nome de usuário e de grupo de qualquer empresa', async () => {
          const deps = createDeps({
            listGrants: jest
              .fn()
              .mockResolvedValue([
                mockGrant({ principalType: PrincipalType.USER, principalId: idUsuario }),
                mockGrant({ principalType: PrincipalType.GROUP, principalId: idGrupo }),
              ]),
            findUsers: jest
              .fn()
              .mockResolvedValue([
                { _id: idUsuario, name: 'Ana Souza', email: 'ana@tnb.com.br', tenantId: 'tnb' },
              ]),
            findGroupsByIds: jest
              .fn()
              .mockResolvedValue([{ _id: idGrupo, name: 'Financeiro', tenantId: 'tenante' }]),
          });
          const handlers = createAdminGrantsHandlers(deps);
          const { req, res, json } = createReqRes({
            user: { _id: new Types.ObjectId(), role: 'admin' },
          });

          await handlers.listGrants(req, res);

          const [linhaUsuario, linhaGrupo] = json.mock.calls[0][0].grants;
          expect(linhaUsuario.principalName).toBe('Ana Souza');
          expect(linhaGrupo.principalName).toBe('Financeiro');
        });

        /* O caso que a E6 existe para impedir: a linha é visível (grant fantasma
         * pré-existente, criado antes do gate do B/C), mas o NOME é dado pessoal
         * de outra empresa e não pode vazar. */
        it('admin de empresa NÃO recebe o nome de principal de outra empresa', async () => {
          const deps = createDeps({
            listGrants: jest
              .fn()
              .mockResolvedValue([
                mockGrant({ principalType: PrincipalType.USER, principalId: idUsuario }),
                mockGrant({ principalType: PrincipalType.GROUP, principalId: idGrupo }),
              ]),
            findUsers: jest
              .fn()
              .mockResolvedValue([
                { _id: idUsuario, name: 'Ana Souza', email: 'ana@tnb.com.br', tenantId: 'tnb' },
              ]),
            findGroupsByIds: jest
              .fn()
              .mockResolvedValue([{ _id: idGrupo, name: 'Financeiro', tenantId: 'tnb' }]),
          });
          const handlers = createAdminGrantsHandlers(deps);
          const { req, res, json } = createReqRes({
            user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'tenante' },
          });

          await handlers.listGrants(req, res);

          const [linhaUsuario, linhaGrupo] = json.mock.calls[0][0].grants;
          expect(linhaUsuario.principalName).toBeNull();
          expect(linhaGrupo.principalName).toBeNull();
          /* E o nome não pode aparecer em NENHUM outro campo da resposta. */
          expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('Ana Souza');
          expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('Financeiro');
        });

        it('admin de empresa recebe o nome do principal da própria empresa', async () => {
          const deps = createDeps({
            listGrants: jest
              .fn()
              .mockResolvedValue([
                mockGrant({ principalType: PrincipalType.USER, principalId: idUsuario }),
              ]),
            findUsers: jest
              .fn()
              .mockResolvedValue([
                { _id: idUsuario, name: 'Ana Souza', email: 'ana@tnb.com.br', tenantId: 'tnb' },
              ]),
          });
          const handlers = createAdminGrantsHandlers(deps);
          const { req, res, json } = createReqRes({
            user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'tnb' },
          });

          await handlers.listGrants(req, res);

          expect(json.mock.calls[0][0].grants[0].principalName).toBe('Ana Souza');
        });

        /* Cascata, não `tenantId` cru: provisionado por SCIM e nunca logado não
         * tem o campo carimbado. Comparar o campo vazio esconderia o nome de
         * metade do time do próprio admin. */
        it('usuário sem tenantId carimbado é resolvido pela cascata e o nome aparece', async () => {
          const deps = createDeps({
            listGrants: jest
              .fn()
              .mockResolvedValue([
                mockGrant({ principalType: PrincipalType.USER, principalId: idUsuario }),
              ]),
            findUsers: jest
              .fn()
              .mockResolvedValue([
                { _id: idUsuario, name: 'Bruno Lima', email: 'bruno@tnb.com.br' },
              ]),
            buildTenantCompanyResolver: jest
              .fn()
              .mockResolvedValue(fakeCompanyResolver({ 'bruno@tnb.com.br': 'tnb' })),
          });
          const handlers = createAdminGrantsHandlers(deps);
          const { req, res, json } = createReqRes({
            user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'tnb' },
          });

          await handlers.listGrants(req, res);

          expect(json.mock.calls[0][0].grants[0].principalName).toBe('Bruno Lima');
        });

        it('linha de ROLE não recebe o campo, porque o nome do papel é o próprio id', async () => {
          const deps = createDeps({
            listGrants: jest.fn().mockResolvedValue([mockGrant()]),
          });
          const handlers = createAdminGrantsHandlers(deps);
          const { req, res, json } = createReqRes({
            user: { _id: new Types.ObjectId(), role: 'admin' },
          });

          await handlers.listGrants(req, res);

          expect(json.mock.calls[0][0].grants[0]).not.toHaveProperty('principalName');
          expect(deps.findUsers).not.toHaveBeenCalled();
          expect(deps.findGroupsByIds).not.toHaveBeenCalled();
        });

        /* Uma consulta por tipo, não uma por linha: é o ponto da Tarefa 0. */
        it('busca em lote: uma chamada para N usuários e N grupos', async () => {
          const outroUsuario = new Types.ObjectId().toString();
          const outroGrupo = new Types.ObjectId().toString();
          const deps = createDeps({
            listGrants: jest
              .fn()
              .mockResolvedValue([
                mockGrant({ principalType: PrincipalType.USER, principalId: idUsuario }),
                mockGrant({ principalType: PrincipalType.USER, principalId: outroUsuario }),
                mockGrant({ principalType: PrincipalType.GROUP, principalId: idGrupo }),
                mockGrant({ principalType: PrincipalType.GROUP, principalId: outroGrupo }),
              ]),
          });
          const handlers = createAdminGrantsHandlers(deps);
          const { req, res } = createReqRes({
            user: { _id: new Types.ObjectId(), role: 'admin' },
          });

          await handlers.listGrants(req, res);

          expect(deps.findUsers).toHaveBeenCalledTimes(1);
          expect(deps.findGroupsByIds).toHaveBeenCalledTimes(1);
          expect(deps.findUsers).toHaveBeenCalledWith(
            { _id: { $in: [idUsuario, outroUsuario] } },
            'name email tenantId idOnTheSource',
          );
          expect(deps.findGroupsByIds).toHaveBeenCalledWith([idGrupo, outroGrupo], {
            name: 1,
            tenantId: 1,
          });
        });
      });

      /**
       * `tenantId` + `crossTenantRead` é o "admin global" do schema: lê todas as
       * empresas, escreve só na própria
       * (`packages/data-schemas/src/schema/user.ts`). Esta rota pinava esse ator
       * pelo `tenantId` dele na LEITURA e apagava metade do contrato — mesmo
       * defeito que `api/server/utils/tenantScope.js` tinha, em uma função
       * homônima mas separada, e que por isso precisou de correção própria.
       */
      it('crossTenantRead caller with a tenantId sees every tenant', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          user: {
            _id: new Types.ObjectId(),
            role: 'admin',
            tenantId: 'empresa-b',
            crossTenantRead: true,
          },
        });

        await handlers.listGrants(req, res);

        expect(deps.listGrants).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: undefined, allTenants: true }),
        );
      });

      it('crossTenantRead caller can narrow to another tenant by query', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          query: { tenantId: 'empresa-a' },
          user: {
            _id: new Types.ObjectId(),
            role: 'admin',
            tenantId: 'empresa-b',
            crossTenantRead: true,
          },
        });

        await handlers.listGrants(req, res);

        expect(deps.listGrants).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-a', allTenants: false }),
        );
      });

      it('returns 400 for an invalid tenantId query param', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          query: { tenantId: 'Empresa A!' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.listGrants(req, res);

        expect(status).toHaveBeenCalledWith(400);
        expect(json).toHaveBeenCalledWith({ error: expect.stringContaining('tenantId') });
        expect(deps.listGrants).not.toHaveBeenCalled();
      });
    });

    it('returns 401 when user is not authenticated', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();
      (req as unknown as Record<string, unknown>).user = undefined;

      await handlers.listGrants(req, res);

      expect(status).toHaveBeenCalledWith(401);
      expect(json).toHaveBeenCalledWith({ error: 'Authentication required' });
    });

    it('returns 500 on error', async () => {
      const deps = createDeps({
        listGrants: jest.fn().mockRejectedValue(new Error('db error')),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listGrants(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to list grants' });
    });

    it('returns 500 when getHeldCapabilities throws', async () => {
      const deps = createDeps({
        getHeldCapabilities: jest.fn().mockRejectedValue(new Error('db error')),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listGrants(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to list grants' });
    });

    it('uses cached principals when available', async () => {
      const cachedPrincipals = [
        { principalType: PrincipalType.USER, principalId: new Types.ObjectId() },
        { principalType: PrincipalType.ROLE, principalId: 'admin' },
      ];
      const deps = createDeps({
        getCachedPrincipals: jest.fn().mockReturnValue(cachedPrincipals),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes();

      await handlers.listGrants(req, res);

      expect(deps.getUserPrincipals).not.toHaveBeenCalled();
      expect(deps.getHeldCapabilities).toHaveBeenCalledWith(
        expect.objectContaining({ principals: cachedPrincipals }),
      );
    });
  });

  describe('getEffectiveCapabilities', () => {
    it('uses cached principals when available', async () => {
      const cachedPrincipals = [
        { principalType: PrincipalType.USER, principalId: new Types.ObjectId() },
        { principalType: PrincipalType.ROLE, principalId: 'admin' },
      ];
      const deps = createDeps({
        getCachedPrincipals: jest.fn().mockReturnValue(cachedPrincipals),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes();

      await handlers.getEffectiveCapabilities(req, res);

      expect(deps.getUserPrincipals).not.toHaveBeenCalled();
      expect(deps.getCapabilitiesForPrincipals).toHaveBeenCalledWith(
        expect.objectContaining({ principals: cachedPrincipals }),
      );
    });

    it('returns expanded capabilities for the user', async () => {
      const manageRolesGrant = mockGrant({ capability: SystemCapabilities.MANAGE_ROLES });
      const deps = createDeps({
        getCapabilitiesForPrincipals: jest.fn().mockResolvedValue([manageRolesGrant]),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.getEffectiveCapabilities(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const response = json.mock.calls[0][0];
      const expected = expandImplications([SystemCapabilities.MANAGE_ROLES]);
      expect(response.capabilities).toEqual(expect.arrayContaining(expected));
      expect(response.capabilities).toContain(SystemCapabilities.READ_ROLES);
    });

    it('returns empty capabilities when user has no grants', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.getEffectiveCapabilities(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ capabilities: [] });
    });

    it('queries all principals in a single batch', async () => {
      const userId = new Types.ObjectId();
      const principals = [
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.ROLE, principalId: 'editor' },
      ];
      const deps = createDeps({
        getUserPrincipals: jest.fn().mockResolvedValue(principals),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes();

      await handlers.getEffectiveCapabilities(req, res);

      expect(deps.getCapabilitiesForPrincipals).toHaveBeenCalledTimes(1);
      expect(deps.getCapabilitiesForPrincipals).toHaveBeenCalledWith(
        expect.objectContaining({
          principals: [
            { principalType: PrincipalType.USER, principalId: userId },
            { principalType: PrincipalType.ROLE, principalId: 'editor' },
          ],
        }),
      );
    });

    it('passes tenantId to getCapabilitiesForPrincipals', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({
        user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'tenant-1' },
      });

      await handlers.getEffectiveCapabilities(req, res);

      expect(deps.getCapabilitiesForPrincipals).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1' }),
      );
    });

    it('skips principals without principalId', async () => {
      const principals = [
        { principalType: PrincipalType.PUBLIC },
        { principalType: PrincipalType.ROLE, principalId: 'editor' },
      ];
      const deps = createDeps({
        getUserPrincipals: jest.fn().mockResolvedValue(principals),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes();

      await handlers.getEffectiveCapabilities(req, res);

      expect(deps.getCapabilitiesForPrincipals).toHaveBeenCalledWith(
        expect.objectContaining({
          principals: [{ principalType: PrincipalType.ROLE, principalId: 'editor' }],
        }),
      );
    });

    it('returns empty capabilities when all principals lack principalId', async () => {
      const deps = createDeps({
        getUserPrincipals: jest.fn().mockResolvedValue([{ principalType: PrincipalType.PUBLIC }]),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.getEffectiveCapabilities(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ capabilities: [] });
      expect(deps.getCapabilitiesForPrincipals).not.toHaveBeenCalled();
    });

    it('deduplicates capabilities across principals', async () => {
      const readUsersGrant = mockGrant({ capability: SystemCapabilities.READ_USERS });
      const deps = createDeps({
        getUserPrincipals: jest.fn().mockResolvedValue([
          { principalType: PrincipalType.USER, principalId: new Types.ObjectId() },
          { principalType: PrincipalType.ROLE, principalId: 'editor' },
        ]),
        getCapabilitiesForPrincipals: jest.fn().mockResolvedValue([readUsersGrant, readUsersGrant]),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.getEffectiveCapabilities(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const response = json.mock.calls[0][0];
      const readUsersCount = response.capabilities.filter(
        (c: string) => c === SystemCapabilities.READ_USERS,
      ).length;
      expect(readUsersCount).toBe(1);
    });

    it('deduplicates when user holds both parent and implied capability', async () => {
      const manageGrant = mockGrant({ capability: SystemCapabilities.MANAGE_ROLES });
      const readGrant = mockGrant({ capability: SystemCapabilities.READ_ROLES });
      const deps = createDeps({
        getCapabilitiesForPrincipals: jest.fn().mockResolvedValue([manageGrant, readGrant]),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.getEffectiveCapabilities(req, res);

      expect(status).toHaveBeenCalledWith(200);
      const response = json.mock.calls[0][0];
      const readRolesCount = response.capabilities.filter(
        (c: string) => c === SystemCapabilities.READ_ROLES,
      ).length;
      expect(readRolesCount).toBe(1);
    });

    it('returns 401 when user is not authenticated', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();
      (req as unknown as Record<string, unknown>).user = undefined;

      await handlers.getEffectiveCapabilities(req, res);

      expect(status).toHaveBeenCalledWith(401);
      expect(json).toHaveBeenCalledWith({ error: 'Authentication required' });
    });

    it('returns 500 on unexpected error', async () => {
      const deps = createDeps({
        getUserPrincipals: jest.fn().mockRejectedValue(new Error('db error')),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.getEffectiveCapabilities(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to get effective capabilities' });
    });

    it('returns 500 when getCapabilitiesForPrincipals throws', async () => {
      const deps = createDeps({
        getCapabilitiesForPrincipals: jest.fn().mockRejectedValue(new Error('db error')),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.getEffectiveCapabilities(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to get effective capabilities' });
    });
  });

  describe('getPrincipalGrants', () => {
    it('returns grants for a role principal', async () => {
      const grants = [mockGrant()];
      const deps = createDeps({
        getCapabilitiesForPrincipal: jest.fn().mockResolvedValue(grants),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { principalType: PrincipalType.ROLE, principalId: 'editor' },
      });

      await handlers.getPrincipalGrants(req, res);

      expect(deps.getCapabilitiesForPrincipal).toHaveBeenCalledWith(
        expect.objectContaining({
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
        }),
      );
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ grants });
    });

    it('returns grants for a user principal', async () => {
      const grants = [mockGrant({ principalType: PrincipalType.USER, principalId: validObjectId })];
      const deps = createDeps({
        getCapabilitiesForPrincipal: jest.fn().mockResolvedValue(grants),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { principalType: PrincipalType.USER, principalId: validObjectId },
      });

      await handlers.getPrincipalGrants(req, res);

      expect(deps.getCapabilitiesForPrincipal).toHaveBeenCalledWith(
        expect.objectContaining({
          principalType: PrincipalType.USER,
          principalId: validObjectId,
        }),
      );
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ grants });
    });

    it('returns grants for a group principal', async () => {
      const grants = [
        mockGrant({ principalType: PrincipalType.GROUP, principalId: validObjectId }),
      ];
      const deps = createDeps({
        getCapabilitiesForPrincipal: jest.fn().mockResolvedValue(grants),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { principalType: PrincipalType.GROUP, principalId: validObjectId },
      });

      await handlers.getPrincipalGrants(req, res);

      expect(deps.getCapabilitiesForPrincipal).toHaveBeenCalledWith(
        expect.objectContaining({
          principalType: PrincipalType.GROUP,
          principalId: validObjectId,
        }),
      );
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ grants });
    });

    it('checks READ_USERS capability for user principal type', async () => {
      const deps = createDeps({
        getCapabilitiesForPrincipal: jest.fn().mockResolvedValue([]),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({
        params: { principalType: PrincipalType.USER, principalId: validObjectId },
      });

      await handlers.getPrincipalGrants(req, res);

      expect(deps.hasCapabilityForPrincipals).toHaveBeenCalledWith(
        expect.objectContaining({ capability: SystemCapabilities.READ_USERS }),
      );
    });

    it('checks READ_GROUPS capability for group principal type', async () => {
      const deps = createDeps({
        getCapabilitiesForPrincipal: jest.fn().mockResolvedValue([]),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({
        params: { principalType: PrincipalType.GROUP, principalId: validObjectId },
      });

      await handlers.getPrincipalGrants(req, res);

      expect(deps.hasCapabilityForPrincipals).toHaveBeenCalledWith(
        expect.objectContaining({ capability: SystemCapabilities.READ_GROUPS }),
      );
    });

    it('passes tenantId to dep calls', async () => {
      const deps = createDeps({
        getCapabilitiesForPrincipal: jest.fn().mockResolvedValue([]),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({
        params: { principalType: PrincipalType.ROLE, principalId: 'editor' },
        user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'tenant-1' },
      });

      await handlers.getPrincipalGrants(req, res);

      expect(deps.hasCapabilityForPrincipals).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1' }),
      );
      expect(deps.getCapabilitiesForPrincipal).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1' }),
      );
    });

    describe('tenant visibility', () => {
      it('global caller sees tenant-scoped rows (allTenants view)', async () => {
        const grants = [
          mockGrant({ tenantId: 'empresa-a' }),
          mockGrant({ tenantId: 'empresa-b', capability: SystemCapabilities.READ_USAGE }),
          mockGrant(),
        ];
        const deps = createDeps({
          getCapabilitiesForPrincipal: jest.fn().mockResolvedValue(grants),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          params: { principalType: PrincipalType.ROLE, principalId: 'editor' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.getPrincipalGrants(req, res);

        expect(deps.getCapabilitiesForPrincipal).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: undefined, allTenants: true }),
        );
        expect(status).toHaveBeenCalledWith(200);
        expect(json).toHaveBeenCalledWith({ grants });
      });

      it('global caller honors ?tenantId= to narrow the view', async () => {
        const deps = createDeps({
          getCapabilitiesForPrincipal: jest.fn().mockResolvedValue([]),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          params: { principalType: PrincipalType.ROLE, principalId: 'editor' },
          query: { tenantId: 'empresa-a' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.getPrincipalGrants(req, res);

        expect(deps.getCapabilitiesForPrincipal).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-a', allTenants: false }),
        );
      });

      it('tenant caller stays pinned and never gets the allTenants view', async () => {
        const deps = createDeps({
          getCapabilitiesForPrincipal: jest.fn().mockResolvedValue([]),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          params: { principalType: PrincipalType.ROLE, principalId: 'editor' },
          query: { tenantId: 'empresa-a' },
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-b' },
        });

        await handlers.getPrincipalGrants(req, res);

        expect(deps.getCapabilitiesForPrincipal).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-b', allTenants: false }),
        );
      });

      it('returns 400 for an invalid tenantId query param', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          params: { principalType: PrincipalType.ROLE, principalId: 'editor' },
          query: { tenantId: 'BAD tenant' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.getPrincipalGrants(req, res);

        expect(status).toHaveBeenCalledWith(400);
        expect(deps.getCapabilitiesForPrincipal).not.toHaveBeenCalled();
      });
    });

    it('returns 400 for invalid principal type', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { principalType: 'invalid', principalId: 'abc' },
      });

      await handlers.getPrincipalGrants(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid principal type' });
    });

    it('returns 400 when principalId is missing', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { principalType: PrincipalType.ROLE, principalId: '' },
      });

      await handlers.getPrincipalGrants(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Principal ID is required' });
    });

    it('accepts string principalId for role type', async () => {
      const deps = createDeps({
        getCapabilitiesForPrincipal: jest.fn().mockResolvedValue([]),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status } = createReqRes({
        params: { principalType: PrincipalType.ROLE, principalId: 'custom-role-name' },
      });

      await handlers.getPrincipalGrants(req, res);

      expect(status).toHaveBeenCalledWith(200);
    });

    it('returns 401 when user is not authenticated', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { principalType: PrincipalType.ROLE, principalId: 'editor' },
      });
      (req as unknown as Record<string, unknown>).user = undefined;

      await handlers.getPrincipalGrants(req, res);

      expect(status).toHaveBeenCalledWith(401);
      expect(json).toHaveBeenCalledWith({ error: 'Authentication required' });
    });

    it('returns 403 when caller lacks READ capability', async () => {
      const deps = createDeps({
        hasCapabilityForPrincipals: jest.fn().mockResolvedValue(false),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { principalType: PrincipalType.ROLE, principalId: 'editor' },
      });

      await handlers.getPrincipalGrants(req, res);

      expect(status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledWith({ error: 'Insufficient permissions' });
      expect(deps.hasCapabilityForPrincipals).toHaveBeenCalledWith(
        expect.objectContaining({ capability: SystemCapabilities.READ_ROLES }),
      );
    });

    it('returns 500 on unexpected error', async () => {
      const deps = createDeps({
        getCapabilitiesForPrincipal: jest.fn().mockRejectedValue(new Error('db error')),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { principalType: PrincipalType.ROLE, principalId: 'editor' },
      });

      await handlers.getPrincipalGrants(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to get grants' });
    });
  });

  describe('assignGrant', () => {
    const validBody = {
      principalType: PrincipalType.ROLE,
      principalId: 'editor',
      capability: SystemCapabilities.READ_USERS,
    };

    it('assigns a grant and returns 201', async () => {
      const grant = mockGrant();
      const deps = createDeps({
        grantCapability: jest.fn().mockResolvedValue({ grant, created: true }),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: validBody });

      await handlers.assignGrant(req, res);

      expect(deps.grantCapability).toHaveBeenCalledWith(
        expect.objectContaining({
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
          capability: SystemCapabilities.READ_USERS,
        }),
      );
      expect(status).toHaveBeenCalledWith(201);
      expect(json).toHaveBeenCalledWith({ grant });
    });

    describe('USER principal', () => {
      it('accepts user principal type with MANAGE_USERS capability', async () => {
        const grant = mockGrant({ principalType: PrincipalType.USER, principalId: validObjectId });
        const deps = createDeps({
          grantCapability: jest.fn().mockResolvedValue({ grant, created: true }),
          getHeldCapabilities: jest
            .fn()
            .mockResolvedValue(
              new Set([SystemCapabilities.MANAGE_USERS, SystemCapabilities.READ_USAGE]),
            ),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          body: {
            principalType: PrincipalType.USER,
            principalId: validObjectId,
            capability: SystemCapabilities.READ_USAGE,
          },
        });

        await handlers.assignGrant(req, res);

        expect(deps.grantCapability).toHaveBeenCalledWith(
          expect.objectContaining({
            principalType: PrincipalType.USER,
            principalId: validObjectId,
            capability: SystemCapabilities.READ_USAGE,
          }),
        );
        expect(status).toHaveBeenCalledWith(201);
        expect(json).toHaveBeenCalledWith({ grant });
      });

      it('returns 403 when caller lacks MANAGE_USERS for user principal', async () => {
        const deps = createDeps({
          getHeldCapabilities: jest
            .fn()
            .mockResolvedValue(new Set([SystemCapabilities.MANAGE_ROLES])),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          body: {
            principalType: PrincipalType.USER,
            principalId: validObjectId,
            capability: SystemCapabilities.READ_USAGE,
          },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(403);
        expect(json).toHaveBeenCalledWith({ error: 'Insufficient permissions' });
        expect(deps.grantCapability).not.toHaveBeenCalled();
      });

      it('checks MANAGE_USERS capability for user principal type', async () => {
        const deps = createDeps({
          getHeldCapabilities: jest
            .fn()
            .mockResolvedValue(
              new Set([SystemCapabilities.MANAGE_USERS, SystemCapabilities.READ_USAGE]),
            ),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          body: {
            principalType: PrincipalType.USER,
            principalId: validObjectId,
            capability: SystemCapabilities.READ_USAGE,
          },
        });

        await handlers.assignGrant(req, res);

        expect(deps.getHeldCapabilities).toHaveBeenCalledWith(
          expect.objectContaining({
            capabilities: expect.arrayContaining([SystemCapabilities.MANAGE_USERS]),
          }),
        );
      });
    });

    describe('GROUP principal', () => {
      it('accepts group principal type with MANAGE_GROUPS capability', async () => {
        const grant = mockGrant({ principalType: PrincipalType.GROUP, principalId: validObjectId });
        const deps = createDeps({
          grantCapability: jest.fn().mockResolvedValue({ grant, created: true }),
          getHeldCapabilities: jest
            .fn()
            .mockResolvedValue(
              new Set([SystemCapabilities.MANAGE_GROUPS, SystemCapabilities.READ_USAGE]),
            ),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          body: {
            principalType: PrincipalType.GROUP,
            principalId: validObjectId,
            capability: SystemCapabilities.READ_USAGE,
          },
        });

        await handlers.assignGrant(req, res);

        expect(deps.grantCapability).toHaveBeenCalledWith(
          expect.objectContaining({
            principalType: PrincipalType.GROUP,
            principalId: validObjectId,
            capability: SystemCapabilities.READ_USAGE,
          }),
        );
        expect(status).toHaveBeenCalledWith(201);
        expect(json).toHaveBeenCalledWith({ grant });
      });

      it('returns 403 when caller lacks MANAGE_GROUPS for group principal', async () => {
        const deps = createDeps({
          getHeldCapabilities: jest
            .fn()
            .mockResolvedValue(new Set([SystemCapabilities.MANAGE_ROLES])),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          body: {
            principalType: PrincipalType.GROUP,
            principalId: validObjectId,
            capability: SystemCapabilities.READ_USAGE,
          },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(403);
        expect(json).toHaveBeenCalledWith({ error: 'Insufficient permissions' });
        expect(deps.grantCapability).not.toHaveBeenCalled();
      });

      it('checks MANAGE_GROUPS capability for group principal type', async () => {
        const deps = createDeps({
          getHeldCapabilities: jest
            .fn()
            .mockResolvedValue(
              new Set([SystemCapabilities.MANAGE_GROUPS, SystemCapabilities.READ_USAGE]),
            ),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          body: {
            principalType: PrincipalType.GROUP,
            principalId: validObjectId,
            capability: SystemCapabilities.READ_USAGE,
          },
        });

        await handlers.assignGrant(req, res);

        expect(deps.getHeldCapabilities).toHaveBeenCalledWith(
          expect.objectContaining({
            capabilities: expect.arrayContaining([SystemCapabilities.MANAGE_GROUPS]),
          }),
        );
      });
    });

    describe('tenant-scoped grants', () => {
      it('global actor: honors tenantId from body', async () => {
        const grant = mockGrant({ tenantId: 'empresa-a' });
        const deps = createDeps({
          grantCapability: jest.fn().mockResolvedValue({ grant, created: true }),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: { ...validBody, tenantId: 'empresa-a' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.assignGrant(req, res);

        expect(deps.grantCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-a' }),
        );
        expect(status).toHaveBeenCalledWith(201);
      });

      it('tenant-scoped actor: pins to own tenantId despite body', async () => {
        const grant = mockGrant({ tenantId: 'empresa-b' });
        const deps = createDeps({
          grantCapability: jest.fn().mockResolvedValue({ grant, created: true }),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: { ...validBody, tenantId: 'empresa-a' },
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-b' },
        });

        await handlers.assignGrant(req, res);

        expect(deps.grantCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-b' }),
        );
        expect(status).toHaveBeenCalledWith(201);
      });

      it('returns 400 for a tenantId that violates the slug pattern', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          body: { ...validBody, tenantId: 'Empresa A' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(400);
        expect(json).toHaveBeenCalledWith({ error: expect.stringContaining('tenantId') });
        expect(deps.grantCapability).not.toHaveBeenCalled();
      });

      it('returns 400 for a tenantId longer than 64 chars', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: { ...validBody, tenantId: 'a'.repeat(65) },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(400);
        expect(deps.grantCapability).not.toHaveBeenCalled();
      });

      it('ignores empty string tenantId from body', async () => {
        const grant = mockGrant({ tenantId: undefined });
        const deps = createDeps({
          grantCapability: jest.fn().mockResolvedValue({ grant, created: true }),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: { ...validBody, tenantId: '  ' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.assignGrant(req, res);

        expect(deps.grantCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: undefined }),
        );
        expect(status).toHaveBeenCalledWith(201);
      });
    });

    describe('gate de empresa do alvo (defesa em profundidade)', () => {
      const targetId = new Types.ObjectId().toString();

      function userBody(overrides: Record<string, unknown> = {}) {
        return {
          principalType: PrincipalType.USER,
          principalId: targetId,
          capability: SystemCapabilities.READ_USERS,
          ...overrides,
        };
      }

      it('ator de empresa: alvo USER de OUTRA empresa responde 404 e não grava', async () => {
        const deps = createDeps({
          findUsers: jest
            .fn()
            .mockResolvedValue([{ _id: targetId, tenantId: 'empresa-b', email: 'b@b.com' }]),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          body: userBody(),
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(404);
        expect(json).toHaveBeenCalledWith({ error: 'Principal not found' });
        expect(deps.grantCapability).not.toHaveBeenCalled();
      });

      it('ator de empresa: alvo USER da PRÓPRIA empresa segue funcionando', async () => {
        const deps = createDeps({
          findUsers: jest
            .fn()
            .mockResolvedValue([{ _id: targetId, tenantId: 'empresa-a', email: 'a@a.com' }]),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: userBody(),
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(201);
        expect(deps.grantCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-a' }),
        );
      });

      /* O caso que o gate NÃO pode quebrar: provisionado por SCIM, nunca logou,
       * `tenantId` ausente no documento. Lido cru, o campo vazio recusaria alguém
       * que é da empresa do ator. É por isso que o gate usa a cascata. */
      it('ator de empresa: alvo sem tenantId carimbado, resolvido pela cascata, é aceito', async () => {
        const deps = createDeps({
          findUsers: jest
            .fn()
            .mockResolvedValue([{ _id: targetId, tenantId: null, email: 'scim@empresa-a.com' }]),
          buildTenantCompanyResolver: jest
            .fn()
            .mockResolvedValue(fakeCompanyResolver({ 'scim@empresa-a.com': 'empresa-a' })),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: userBody(),
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(201);
      });

      /* Anti-enumeração: "não existe" e "existe em outra empresa" respondem
       * idêntico, senão o 404 vira oráculo de existência de conta. */
      it('ator de empresa: alvo inexistente responde igual ao de outra empresa', async () => {
        const deps = createDeps({ findUsers: jest.fn().mockResolvedValue([]) });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          body: userBody(),
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(404);
        expect(json).toHaveBeenCalledWith({ error: 'Principal not found' });
      });

      it('ator de empresa: alvo GROUP de OUTRA empresa responde 404', async () => {
        const deps = createDeps({
          findGroupById: jest.fn().mockResolvedValue({ _id: targetId, tenantId: 'empresa-b' }),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: userBody({
            principalType: PrincipalType.GROUP,
            capability: SystemCapabilities.READ_GROUPS,
          }),
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(404);
        expect(deps.grantCapability).not.toHaveBeenCalled();
      });

      it('ator de empresa: alvo GROUP da PRÓPRIA empresa segue funcionando', async () => {
        const deps = createDeps({
          findGroupById: jest.fn().mockResolvedValue({ _id: targetId, tenantId: 'empresa-a' }),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: userBody({
            principalType: PrincipalType.GROUP,
            capability: SystemCapabilities.READ_GROUPS,
          }),
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(201);
      });

      /* Admin global (QA 2026-09-24): o gate compara com a empresa onde o grant é
       * GRAVADO. Sem isso ele gravava, pela API, grant fantasma para ID inexistente
       * ou para gente de outra empresa sob a empresa escolhida. */
      it('ator global, grant de plataforma, alvo existente: grava', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: userBody(),
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(201);
        expect(deps.grantCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: undefined }),
        );
      });

      it('ator global, alvo inexistente: 404 e não grava', async () => {
        const deps = createDeps({ findUsers: jest.fn().mockResolvedValue([]) });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          body: userBody(),
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(404);
        expect(json).toHaveBeenCalledWith({ error: 'Principal not found' });
        expect(deps.grantCapability).not.toHaveBeenCalled();
      });

      it('ator global, grant na empresa A para pessoa da empresa B: 404 e não grava', async () => {
        const deps = createDeps({
          findUsers: jest
            .fn()
            .mockResolvedValue([{ _id: targetId, tenantId: 'empresa-b', email: 'b@b.com' }]),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: userBody(),
          query: { tenantId: 'empresa-a' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(404);
        expect(deps.grantCapability).not.toHaveBeenCalled();
      });

      it('ator global, grant na empresa A para pessoa da A (por domínio): grava na A', async () => {
        const deps = createDeps({
          findUsers: jest.fn().mockResolvedValue([{ _id: targetId, email: 'scim@a.com' }]),
          buildTenantCompanyResolver: jest
            .fn()
            .mockResolvedValue(fakeCompanyResolver({ 'scim@a.com': 'empresa-a' })),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: userBody(),
          query: { tenantId: 'empresa-a' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(201);
        expect(deps.grantCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-a' }),
        );
      });

      it('admin promovido (crossTenantRead): escrita pinada na própria empresa, alvo de outra ⇒ 404', async () => {
        const deps = createDeps({
          findUsers: jest
            .fn()
            .mockResolvedValue([{ _id: targetId, tenantId: 'empresa-b', email: 'b@b.com' }]),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: userBody(),
          user: {
            _id: new Types.ObjectId(),
            role: 'admin',
            tenantId: 'empresa-a',
            crossTenantRead: true,
          },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(404);
        expect(deps.grantCapability).not.toHaveBeenCalled();
      });

      it('ator de empresa com ROLE: gate não é consultado (ROLE não tem empresa)', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: validBody,
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.assignGrant(req, res);

        expect(status).toHaveBeenCalledWith(201);
        expect(deps.findUsers).not.toHaveBeenCalled();
        expect(deps.findGroupById).not.toHaveBeenCalled();
      });

      /* Sob isolamento estrito o alvo legítimo pode ser invisível para o ator;
       * sem `runAsSystem` a leitura voltaria vazia e o gate daria 404 em quem é da
       * própria empresa. Mesmo motivo documentado em `updateUserRoleHandler`. */
      it('lê o alvo sob runAsSystem', async () => {
        /* `jest.fn` não preserva o genérico de `runAsSystem`, daí o cast: o dublê
         * continua sendo pass-through, só precisa também ser um spy. */
        const runAsSystem = jest.fn((fn: () => Promise<unknown>) => fn());
        const deps = createDeps({
          runAsSystem: runAsSystem as unknown as AdminGrantsDeps['runAsSystem'],
          findUsers: jest
            .fn()
            .mockResolvedValue([{ _id: targetId, tenantId: 'empresa-a', email: 'a@a.com' }]),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          body: userBody(),
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.assignGrant(req, res);

        expect(runAsSystem).toHaveBeenCalled();
      });
    });

    it('passes grantedBy from the authenticated user', async () => {
      const userId = new Types.ObjectId();
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({ body: validBody, user: { _id: userId, role: 'admin' } });

      await handlers.assignGrant(req, res);

      expect(deps.grantCapability).toHaveBeenCalledWith(
        expect.objectContaining({ grantedBy: userId.toString() }),
      );
    });

    it('passes tenantId to all dep calls', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({
        body: validBody,
        user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'tenant-1' },
      });

      await handlers.assignGrant(req, res);

      expect(deps.getHeldCapabilities).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1' }),
      );
      expect(deps.grantCapability).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1' }),
      );
    });

    it('accepts section-level config capabilities', async () => {
      const grant = mockGrant({
        capability: 'manage:configs:endpoints' as ISystemGrant['capability'],
      });
      const deps = createDeps({
        grantCapability: jest.fn().mockResolvedValue({ grant, created: true }),
        getHeldCapabilities: jest
          .fn()
          .mockResolvedValue(
            new Set([SystemCapabilities.MANAGE_ROLES, 'manage:configs:endpoints']),
          ),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status } = createReqRes({
        body: { ...validBody, capability: 'manage:configs:endpoints' },
      });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(201);
    });

    it('accepts config assignment capabilities', async () => {
      const grant = mockGrant({ capability: 'assign:configs:group' as ISystemGrant['capability'] });
      const deps = createDeps({
        grantCapability: jest.fn().mockResolvedValue({ grant, created: true }),
        getHeldCapabilities: jest
          .fn()
          .mockResolvedValue(new Set([SystemCapabilities.MANAGE_ROLES, 'assign:configs:group'])),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status } = createReqRes({
        body: { ...validBody, capability: 'assign:configs:group' },
      });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(201);
    });

    it('returns 400 for invalid extended capability string', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { ...validBody, capability: 'manage:configs:' },
      });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid capability' });
    });

    it('returns 400 for missing principalType', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { principalId: 'editor', capability: SystemCapabilities.READ_USERS },
      });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid principal type' });
    });

    it('returns 400 for invalid principalType', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { ...validBody, principalType: 'invalid' },
      });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid principal type' });
    });

    it('returns 400 for missing principalId', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { principalType: PrincipalType.ROLE, capability: SystemCapabilities.READ_USERS },
      });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Principal ID is required' });
    });

    it('returns 400 for invalid capability', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { ...validBody, capability: 'not:a:real:capability' },
      });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid capability' });
    });

    it('returns 400 when a USER principalId is not a valid ObjectId', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: {
          principalType: PrincipalType.USER,
          principalId: 'abc',
          capability: SystemCapabilities.READ_USAGE,
        },
      });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid principal ID' });
      expect(deps.grantCapability).not.toHaveBeenCalled();
    });

    it('returns 400 when a GROUP principalId is not a valid ObjectId', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: {
          principalType: PrincipalType.GROUP,
          principalId: 'not-an-objectid',
          capability: SystemCapabilities.READ_USAGE,
        },
      });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid principal ID' });
    });

    it('returns 401 when user is not authenticated', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: validBody });
      (req as unknown as Record<string, unknown>).user = undefined;

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(401);
      expect(json).toHaveBeenCalledWith({ error: 'Authentication required' });
      expect(deps.grantCapability).not.toHaveBeenCalled();
    });

    it('returns 403 when caller lacks manage capability', async () => {
      const deps = createDeps({
        getHeldCapabilities: jest.fn().mockResolvedValue(new Set()),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: validBody });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledWith({ error: 'Insufficient permissions' });
      expect(deps.grantCapability).not.toHaveBeenCalled();
    });

    it('returns 403 when caller lacks the capability being granted', async () => {
      const deps = createDeps({
        getHeldCapabilities: jest
          .fn()
          .mockResolvedValue(new Set([SystemCapabilities.MANAGE_ROLES])),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: validBody });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledWith({ error: 'Cannot grant a capability you do not possess' });
      expect(deps.grantCapability).not.toHaveBeenCalled();
    });

    it('allows granting an implied capability the caller holds transitively', async () => {
      const deps = createDeps({
        getHeldCapabilities: jest
          .fn()
          .mockResolvedValue(
            new Set([SystemCapabilities.MANAGE_ROLES, SystemCapabilities.READ_ROLES]),
          ),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status } = createReqRes({
        body: {
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
          capability: SystemCapabilities.READ_ROLES,
        },
      });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(201);
      expect(deps.getHeldCapabilities).toHaveBeenCalledWith(
        expect.objectContaining({
          capabilities: expect.arrayContaining([SystemCapabilities.READ_ROLES]),
        }),
      );
    });

    it('checks MANAGE_ROLES for role principal type', async () => {
      const deps = createDeps({
        getHeldCapabilities: jest
          .fn()
          .mockResolvedValue(
            new Set([SystemCapabilities.MANAGE_ROLES, SystemCapabilities.READ_USERS]),
          ),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({ body: validBody });

      await handlers.assignGrant(req, res);

      expect(deps.getHeldCapabilities).toHaveBeenCalledWith(
        expect.objectContaining({
          capabilities: expect.arrayContaining([SystemCapabilities.MANAGE_ROLES]),
        }),
      );
    });

    it('returns 400 when role does not exist', async () => {
      const deps = createDeps({
        checkRoleExists: jest.fn().mockResolvedValue(false),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: validBody });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Role not found' });
      expect(deps.grantCapability).not.toHaveBeenCalled();
    });

    it('skips role existence check when checkRoleExists is not provided', async () => {
      const { checkRoleExists: _, ...depsWithoutCheck } = createDeps();
      const deps = { ...depsWithoutCheck, checkRoleExists: undefined };
      const handlers = createAdminGrantsHandlers(deps as AdminGrantsDeps);
      const { req, res, status } = createReqRes({ body: validBody });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(201);
    });

    it('returns 500 when checkRoleExists throws', async () => {
      const deps = createDeps({
        checkRoleExists: jest.fn().mockRejectedValue(new Error('db error')),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: validBody });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to assign grant' });
    });

    it('returns 500 when grantCapability returns null', async () => {
      const deps = createDeps({
        grantCapability: jest.fn().mockResolvedValue({ grant: null, created: false }),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: validBody });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Grant operation returned no result' });
    });

    it('returns 500 on unexpected error', async () => {
      const deps = createDeps({
        grantCapability: jest.fn().mockRejectedValue(new Error('db error')),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: validBody });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to assign grant' });
    });
  });

  describe('revokeGrant', () => {
    const validParams = {
      principalType: PrincipalType.ROLE,
      principalId: 'editor',
      capability: SystemCapabilities.READ_USERS,
    };

    it('returns 200 idempotently and skips audit emission when the grant does not exist', async () => {
      const recordAuditEntry = jest.fn().mockResolvedValue(undefined);
      const deps = createDeps({
        revokeCapability: jest.fn().mockResolvedValue({ deletedCount: 0 }),
        recordAuditEntry,
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: validParams });

      await handlers.revokeGrant(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true });
      /** A no-op revoke must not produce an audit row. The whole point of the
       * `deletedCount > 0` gate is to avoid logging fictitious revocations. */
      expect(recordAuditEntry).not.toHaveBeenCalled();
    });

    describe('gate de empresa do alvo (defesa em profundidade)', () => {
      const targetId = new Types.ObjectId().toString();

      const userParams = {
        principalType: PrincipalType.USER,
        principalId: targetId,
        capability: SystemCapabilities.READ_USERS,
      };

      it('ator de empresa: alvo USER de OUTRA empresa responde 404 e não revoga', async () => {
        const deps = createDeps({
          findUsers: jest
            .fn()
            .mockResolvedValue([{ _id: targetId, tenantId: 'empresa-b', email: 'b@b.com' }]),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          params: userParams,
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.revokeGrant(req, res);

        expect(status).toHaveBeenCalledWith(404);
        expect(json).toHaveBeenCalledWith({ error: 'Principal not found' });
        expect(deps.revokeCapability).not.toHaveBeenCalled();
      });

      it('ator de empresa: alvo USER da PRÓPRIA empresa segue revogando', async () => {
        const deps = createDeps({
          findUsers: jest
            .fn()
            .mockResolvedValue([{ _id: targetId, tenantId: 'empresa-a', email: 'a@a.com' }]),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          params: userParams,
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.revokeGrant(req, res);

        expect(status).toHaveBeenCalledWith(200);
        expect(deps.revokeCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-a' }),
        );
      });

      it('ator de empresa: alvo GROUP de OUTRA empresa responde 404', async () => {
        const deps = createDeps({
          findGroupById: jest.fn().mockResolvedValue({ _id: targetId, tenantId: 'empresa-b' }),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          params: { ...userParams, principalType: PrincipalType.GROUP },
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.revokeGrant(req, res);

        expect(status).toHaveBeenCalledWith(404);
        expect(deps.revokeCapability).not.toHaveBeenCalled();
      });

      it('ator global, alvo inexistente e sem linha no escopo: 404', async () => {
        const deps = createDeps({ findUsers: jest.fn().mockResolvedValue([]) });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          params: userParams,
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.revokeGrant(req, res);

        expect(status).toHaveBeenCalledWith(404);
        expect(deps.revokeCapability).not.toHaveBeenCalled();
      });

      /* Limpeza de grant fantasma já gravado: a linha é do próprio escopo, então
       * revogar é sempre legítimo — mesmo o alvo não existindo mais. */
      it('ator de empresa: revoga linha órfã do PRÓPRIO escopo mesmo com alvo inexistente', async () => {
        const deps = createDeps({
          findUsers: jest.fn().mockResolvedValue([]),
          getCapabilitiesForPrincipal: jest
            .fn()
            .mockResolvedValue([
              { capability: userParams.capability, tenantId: 'empresa-a', principalId: targetId },
            ]),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          params: userParams,
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.revokeGrant(req, res);

        expect(status).toHaveBeenCalledWith(200);
        expect(deps.revokeCapability).toHaveBeenCalledWith(
          expect.objectContaining({ principalId: targetId, tenantId: 'empresa-a' }),
        );
      });

      /* A linha de OUTRA empresa não conta: senão a checagem viraria um jeito de
       * contornar o gate. */
      it('ator de empresa: linha existente só em OUTRA empresa não libera o revoke', async () => {
        const deps = createDeps({
          findUsers: jest
            .fn()
            .mockResolvedValue([{ _id: targetId, tenantId: 'empresa-b', email: 'b@b.com' }]),
          getCapabilitiesForPrincipal: jest
            .fn()
            .mockResolvedValue([
              { capability: userParams.capability, tenantId: 'empresa-b', principalId: targetId },
            ]),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          params: userParams,
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-a' },
        });

        await handlers.revokeGrant(req, res);

        expect(status).toHaveBeenCalledWith(404);
        expect(deps.revokeCapability).not.toHaveBeenCalled();
      });
    });

    it('revokes a grant and returns 200', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: validParams });

      await handlers.revokeGrant(req, res);

      expect(deps.revokeCapability).toHaveBeenCalledWith(
        expect.objectContaining({
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
          capability: SystemCapabilities.READ_USERS,
        }),
      );
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true });
    });

    it('passes tenantId to dep calls', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({
        params: validParams,
        user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'tenant-1' },
      });

      await handlers.revokeGrant(req, res);

      expect(deps.hasCapabilityForPrincipals).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1' }),
      );
      expect(deps.revokeCapability).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1' }),
      );
    });

    describe('tenant resolution', () => {
      it('global caller: revokes only the tenant given in ?tenantId=', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          params: validParams,
          query: { tenantId: 'empresa-a' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.revokeGrant(req, res);

        expect(deps.revokeCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-a' }),
        );
        expect(status).toHaveBeenCalledWith(200);
      });

      it('global caller: falls back to the request body tenantId', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          params: validParams,
          body: { tenantId: 'empresa-b' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.revokeGrant(req, res);

        expect(deps.revokeCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-b' }),
        );
      });

      it('global caller with no tenantId revokes the platform-level grant', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          params: validParams,
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.revokeGrant(req, res);

        expect(deps.revokeCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: undefined }),
        );
      });

      it('tenant-scoped caller stays pinned despite the query param', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res } = createReqRes({
          params: validParams,
          query: { tenantId: 'empresa-a' },
          user: { _id: new Types.ObjectId(), role: 'admin', tenantId: 'empresa-b' },
        });

        await handlers.revokeGrant(req, res);

        expect(deps.revokeCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'empresa-b' }),
        );
      });

      it('returns 400 for an invalid tenantId', async () => {
        const deps = createDeps();
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status, json } = createReqRes({
          params: validParams,
          query: { tenantId: 'EMPRESA A' },
          user: { _id: new Types.ObjectId(), role: 'admin' },
        });

        await handlers.revokeGrant(req, res);

        expect(status).toHaveBeenCalledWith(400);
        expect(json).toHaveBeenCalledWith({ error: expect.stringContaining('tenantId') });
        expect(deps.revokeCapability).not.toHaveBeenCalled();
      });
    });

    it('returns 400 when a USER principalId is not a valid ObjectId', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: {
          principalType: PrincipalType.USER,
          principalId: 'abc',
          capability: SystemCapabilities.READ_USERS,
        },
      });

      await handlers.revokeGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid principal ID' });
      expect(deps.revokeCapability).not.toHaveBeenCalled();
    });

    it('accepts section-level config capability with colons', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status } = createReqRes({
        params: { ...validParams, capability: 'manage:configs:endpoints' },
      });

      await handlers.revokeGrant(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(deps.revokeCapability).toHaveBeenCalledWith(
        expect.objectContaining({ capability: 'manage:configs:endpoints' }),
      );
    });

    it('returns 400 for missing principalType', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: {
          principalType: '',
          principalId: 'editor',
          capability: SystemCapabilities.READ_USERS,
        },
      });

      await handlers.revokeGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid principal type' });
    });

    it('returns 400 for missing principalId', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: {
          principalType: PrincipalType.ROLE,
          principalId: '',
          capability: SystemCapabilities.READ_USERS,
        },
      });

      await handlers.revokeGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Principal ID is required' });
    });

    it('returns 400 for invalid capability', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { ...validParams, capability: 'fake' },
      });

      await handlers.revokeGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid capability' });
    });

    it('returns 400 for missing capability param', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { principalType: PrincipalType.ROLE, principalId: 'editor' },
      });

      await handlers.revokeGrant(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid capability' });
    });

    it('returns 401 when user is not authenticated', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: validParams });
      (req as unknown as Record<string, unknown>).user = undefined;

      await handlers.revokeGrant(req, res);

      expect(status).toHaveBeenCalledWith(401);
      expect(json).toHaveBeenCalledWith({ error: 'Authentication required' });
      expect(deps.revokeCapability).not.toHaveBeenCalled();
    });

    it('returns 403 when caller lacks manage capability', async () => {
      const deps = createDeps({
        hasCapabilityForPrincipals: jest.fn().mockResolvedValue(false),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: validParams });

      await handlers.revokeGrant(req, res);

      expect(status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledWith({ error: 'Insufficient permissions' });
      expect(deps.revokeCapability).not.toHaveBeenCalled();
    });

    it('revokes grant for user principal type', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: {
          principalType: PrincipalType.USER,
          principalId: validObjectId,
          capability: SystemCapabilities.READ_USERS,
        },
      });

      await handlers.revokeGrant(req, res);

      expect(deps.revokeCapability).toHaveBeenCalledWith(
        expect.objectContaining({
          principalType: PrincipalType.USER,
          principalId: validObjectId,
          capability: SystemCapabilities.READ_USERS,
        }),
      );
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true });
    });

    it('revokes grant for group principal type', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: {
          principalType: PrincipalType.GROUP,
          principalId: validObjectId,
          capability: SystemCapabilities.READ_USERS,
        },
      });

      await handlers.revokeGrant(req, res);

      expect(deps.revokeCapability).toHaveBeenCalledWith(
        expect.objectContaining({
          principalType: PrincipalType.GROUP,
          principalId: validObjectId,
          capability: SystemCapabilities.READ_USERS,
        }),
      );
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true });
    });

    it('checks MANAGE_USERS capability when revoking user principal grant', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({
        params: {
          principalType: PrincipalType.USER,
          principalId: validObjectId,
          capability: SystemCapabilities.READ_USERS,
        },
      });

      await handlers.revokeGrant(req, res);

      expect(deps.hasCapabilityForPrincipals).toHaveBeenCalledWith(
        expect.objectContaining({ capability: SystemCapabilities.MANAGE_USERS }),
      );
    });

    it('checks MANAGE_GROUPS capability when revoking group principal grant', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res } = createReqRes({
        params: {
          principalType: PrincipalType.GROUP,
          principalId: validObjectId,
          capability: SystemCapabilities.READ_USERS,
        },
      });

      await handlers.revokeGrant(req, res);

      expect(deps.hasCapabilityForPrincipals).toHaveBeenCalledWith(
        expect.objectContaining({ capability: SystemCapabilities.MANAGE_GROUPS }),
      );
    });

    it('returns 500 on unexpected error', async () => {
      const deps = createDeps({
        revokeCapability: jest.fn().mockRejectedValue(new Error('db error')),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: validParams });

      await handlers.revokeGrant(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to revoke grant' });
    });
  });

  describe('audit emission', () => {
    const assignBody = {
      principalType: PrincipalType.ROLE,
      principalId: 'editor',
      capability: SystemCapabilities.READ_USERS,
    };

    function reqUser(overrides: { name?: string; username?: string; email?: string } = {}) {
      return {
        _id: new Types.ObjectId(),
        role: 'admin',
        tenantId: 'tenant-1',
        ...overrides,
      } as { _id: Types.ObjectId; role: string; tenantId?: string };
    }

    it('emits a grant.assigned entry after a successful assignment', async () => {
      const recordAuditEntry = jest.fn().mockResolvedValue(undefined);
      const deps = createDeps({ recordAuditEntry });
      const handlers = createAdminGrantsHandlers(deps);
      const user = reqUser({ name: 'Alice Admin' });
      const { req, res } = createReqRes({ body: assignBody, user });

      await handlers.assignGrant(req, res);

      expect(recordAuditEntry).toHaveBeenCalledTimes(1);
      expect(recordAuditEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'grant.assigned',
          outcome: 'success',
          actor: { type: 'user', id: user._id.toString(), name: 'Alice Admin' },
          /** ROLE targets carry the human-readable name in `principalId`, so the
           * audit target id and name are both that role name. */
          target: { type: PrincipalType.ROLE, id: 'editor', name: 'editor' },
          metadata: { capability: SystemCapabilities.READ_USERS },
          tenantId: 'tenant-1',
        }),
      );
    });

    it('emits a grant.removed entry when deletedCount > 0', async () => {
      const recordAuditEntry = jest.fn().mockResolvedValue(undefined);
      const deps = createDeps({
        revokeCapability: jest.fn().mockResolvedValue({ deletedCount: 1 }),
        recordAuditEntry,
      });
      const handlers = createAdminGrantsHandlers(deps);
      const user = reqUser({ username: 'alice' });
      const { req, res } = createReqRes({ params: assignBody, user });

      await handlers.revokeGrant(req, res);

      expect(recordAuditEntry).toHaveBeenCalledTimes(1);
      expect(recordAuditEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'grant.removed',
          actor: expect.objectContaining({ type: 'user', name: 'alice' }),
          target: { type: PrincipalType.ROLE, id: 'editor', name: 'editor' },
        }),
      );
    });

    it('does not emit when recordAuditEntry is not configured', async () => {
      const deps = createDeps();
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status } = createReqRes({ body: assignBody, user: reqUser() });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(201);
    });

    it('does not audit re-assigning a capability the role already holds', async () => {
      const recordAuditEntry = jest.fn().mockResolvedValue(undefined);
      const deps = createDeps({
        recordAuditEntry,
        // the upsert reports created:false → idempotent re-assert, no change
        grantCapability: jest.fn().mockResolvedValue({ grant: mockGrant(), created: false }),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status } = createReqRes({ body: assignBody, user: reqUser() });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(201);
      expect(recordAuditEntry).not.toHaveBeenCalled();
    });

    it('fail-open: a failed audit write does not fail the grant', async () => {
      const recordAuditEntry = jest.fn().mockRejectedValue(new Error('audit down'));
      const deps = createDeps({ recordAuditEntry });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status } = createReqRes({ body: assignBody, user: reqUser() });

      await handlers.assignGrant(req, res);

      expect(status).toHaveBeenCalledWith(201);
    });

    it('fail-closed: a failed assign audit rolls back the grant and 500s', async () => {
      const recordAuditEntry = jest.fn().mockRejectedValue(new Error('audit down'));
      const deps = createDeps({ recordAuditEntry, auditFailClosed: true });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status } = createReqRes({ body: assignBody, user: reqUser() });

      await handlers.assignGrant(req, res);

      expect(recordAuditEntry).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ failClosed: true }),
      );
      // compensating rollback removes the grant we just created
      expect(deps.revokeCapability).toHaveBeenCalledWith(
        expect.objectContaining({
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
          capability: SystemCapabilities.READ_USERS,
        }),
      );
      expect(status).toHaveBeenCalledWith(500);
    });

    it('fail-closed: a failed revoke audit restores the grant and 500s', async () => {
      const recordAuditEntry = jest.fn().mockRejectedValue(new Error('audit down'));
      const grantCapability = jest.fn().mockResolvedValue({ grant: { id: 'g1' }, created: true });
      const deps = createDeps({
        recordAuditEntry,
        auditFailClosed: true,
        grantCapability,
        revokeCapability: jest.fn().mockResolvedValue({ deletedCount: 1 }),
      });
      const handlers = createAdminGrantsHandlers(deps);
      const { req, res, status } = createReqRes({ params: assignBody, user: reqUser() });

      await handlers.revokeGrant(req, res);

      // compensating re-grant restores access removed before the audit failed
      expect(grantCapability).toHaveBeenCalledWith(
        expect.objectContaining({
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
          capability: SystemCapabilities.READ_USERS,
        }),
      );
      expect(status).toHaveBeenCalledWith(500);
    });

    /* AI Hub: admin global (sem empresa) gravando em `?tenantId=X`. A entrada de
     * auditoria cai na cadeia de X e a compensação do fail-closed desfaz o grant
     * em X — com a empresa do ator (undefined) ela apagaria o grant de PLATAFORMA. */
    describe('admin global com ?tenantId=X', () => {
      const globalAdmin = () => ({ _id: new Types.ObjectId(), role: 'admin' });

      it('assign: audita e compensa na empresa X', async () => {
        const recordAuditEntry = jest.fn().mockRejectedValue(new Error('audit down'));
        const deps = createDeps({ recordAuditEntry, auditFailClosed: true });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: assignBody,
          query: { tenantId: 'tnb' },
          user: globalAdmin(),
        });

        await handlers.assignGrant(req, res);

        expect(deps.grantCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'tnb' }),
        );
        expect(recordAuditEntry).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'grant.assigned', tenantId: 'tnb' }),
          expect.objectContaining({ failClosed: true }),
        );
        expect(deps.revokeCapability).toHaveBeenCalledWith(
          expect.objectContaining({ principalId: 'editor', tenantId: 'tnb' }),
        );
        expect(status).toHaveBeenCalledWith(500);
      });

      it('revoke: audita e restaura na empresa X', async () => {
        const recordAuditEntry = jest.fn().mockRejectedValue(new Error('audit down'));
        const grantCapability = jest.fn().mockResolvedValue({ grant: { id: 'g1' }, created: true });
        const deps = createDeps({
          recordAuditEntry,
          auditFailClosed: true,
          grantCapability,
          revokeCapability: jest.fn().mockResolvedValue({ deletedCount: 1 }),
        });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          params: assignBody,
          query: { tenantId: 'tnb' },
          user: globalAdmin(),
        });

        await handlers.revokeGrant(req, res);

        expect(deps.revokeCapability).toHaveBeenCalledWith(
          expect.objectContaining({ principalId: 'editor', tenantId: 'tnb' }),
        );
        expect(recordAuditEntry).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'grant.removed', tenantId: 'tnb' }),
          expect.objectContaining({ failClosed: true }),
        );
        expect(grantCapability).toHaveBeenCalledWith(
          expect.objectContaining({ principalId: 'editor', tenantId: 'tnb' }),
        );
        expect(status).toHaveBeenCalledWith(500);
      });

      it('admin de empresa: ?tenantId é ignorado, tudo fica na própria empresa', async () => {
        const recordAuditEntry = jest.fn().mockResolvedValue(undefined);
        const deps = createDeps({ recordAuditEntry });
        const handlers = createAdminGrantsHandlers(deps);
        const { req, res, status } = createReqRes({
          body: assignBody,
          query: { tenantId: 'tnb' },
          user: reqUser(),
        });

        await handlers.assignGrant(req, res);

        expect(deps.grantCapability).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'tenant-1' }),
        );
        expect(recordAuditEntry).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: 'tenant-1' }),
        );
        expect(status).toHaveBeenCalledWith(201);
      });
    });
  });
});
