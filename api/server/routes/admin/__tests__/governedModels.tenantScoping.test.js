const express = require('express');
const request = require('supertest');

/**
 * Fase 0f — tenant-scoping da atribuição: um modelo da Tenante só pode ser
 * segmentado para grupo/usuário da Tenante.
 *
 * ⚠️ Filtrar a lista de candidatos no painel é usabilidade, não controle: o
 * `principalId` vem no corpo da requisição. Estes testes cobrem o controle no
 * servidor.
 */

const GOVERNED = {
  _id: 'x',
  resourceType: 'model',
  endpoint: 'AcmeAI',
  modelId: 'tenante-claude-sonnet-5',
  tenantId: 'tenante',
};

const mockDb = {
  listGovernedModels: jest.fn(async () => []),
  createGovernedModel: jest.fn(async (d) => ({ _id: 'new', ...d })),
  deleteGovernedModel: jest.fn(async () => ({ deletedCount: 1 })),
  getGovernedModelById: jest.fn(async () => GOVERNED),
  findEntriesByResource: jest.fn(async () => []),
  revokePermission: jest.fn(async () => ({ deletedCount: 1 })),
  findUsers: jest.fn(async () => []),
  findGroupById: jest.fn(async () => ({ _id: 'g1', tenantId: 'tenante' })),
  getUserById: jest.fn(async () => ({ _id: 'u1', tenantId: 'tenante' })),
};
const mockPermissionService = { grantPermission: jest.fn(async () => ({ _id: 'acl1' })) };

jest.mock('~/models', () => mockDb);
jest.mock('~/server/services/PermissionService', () => mockPermissionService);
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'admin1', role: 'ADMIN', tenantId: '' };
    next();
  },
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
  SystemCapabilities: { ACCESS_ADMIN: 'ACCESS_ADMIN' },
  /**
   * A rota executa as escritas de ACL dentro do contexto de tenant do recurso, para que o
   * `AclEntry` nasça com o tenant certo. Aqui basta um passthrough — quem exercita o
   * carimbo de verdade é `governedModels.tenantAls.spec.js`, com Mongo e ALS reais.
   */
  tenantStorage: { run: (_ctx, fn) => fn() },
}));

const router = require('../governedModels');

const app = () => {
  const a = express();
  a.use(express.json());
  a.use('/api/admin/governed-models', router);
  return a;
};

const grant = (body) => request(app()).post('/api/admin/governed-models/x/grant').send(body);

const groupGrant = { principalType: 'group', principalId: 'g1', accessRoleId: 'model_viewer' };
const userGrant = { principalType: 'user', principalId: 'u1', accessRoleId: 'model_viewer' };

beforeEach(() => {
  mockPermissionService.grantPermission.mockClear();
  mockDb.getGovernedModelById.mockResolvedValue(GOVERNED);
  mockDb.findGroupById.mockResolvedValue({ _id: 'g1', tenantId: 'tenante' });
  mockDb.getUserById.mockResolvedValue({ _id: 'u1', tenantId: 'tenante' });
});

describe('grant — tenant do principal vs. tenant do modelo', () => {
  it('aceita grupo do mesmo tenant do modelo', async () => {
    const res = await grant(groupGrant);

    expect(res.status).toBe(200);
    expect(mockPermissionService.grantPermission).toHaveBeenCalled();
  });

  it('rejeita grupo de outro tenant', async () => {
    mockDb.findGroupById.mockResolvedValue({ _id: 'g1', tenantId: 'tenantf' });

    const res = await grant(groupGrant);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/different tenant/);
    expect(mockPermissionService.grantPermission).not.toHaveBeenCalled();
  });

  it('rejeita usuário de outro tenant', async () => {
    mockDb.getUserById.mockResolvedValue({ _id: 'u1', tenantId: 'tenantf' });

    const res = await grant(userGrant);

    expect(res.status).toBe(400);
    expect(mockPermissionService.grantPermission).not.toHaveBeenCalled();
  });

  it('aceita usuário do mesmo tenant do modelo', async () => {
    const res = await grant(userGrant);

    expect(res.status).toBe(200);
    expect(mockPermissionService.grantPermission).toHaveBeenCalled();
  });

  it('rejeita principal inexistente em vez de conceder', async () => {
    mockDb.findGroupById.mockResolvedValue(null);

    const res = await grant(groupGrant);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not found/);
    expect(mockPermissionService.grantPermission).not.toHaveBeenCalled();
  });

  it('aceita principal global (sem tenant) — role de sistema não pode ser bloqueada', async () => {
    mockDb.findGroupById.mockResolvedValue({ _id: 'g1' });

    const res = await grant(groupGrant);

    expect(res.status).toBe(200);
    expect(mockPermissionService.grantPermission).toHaveBeenCalled();
  });

  it('modelo global (sem tenantId) aceita principal de qualquer tenant', async () => {
    mockDb.getGovernedModelById.mockResolvedValue({ ...GOVERNED, tenantId: undefined });
    mockDb.findGroupById.mockResolvedValue({ _id: 'g1', tenantId: 'tenantf' });

    const res = await grant(groupGrant);

    expect(res.status).toBe(200);
    expect(mockPermissionService.grantPermission).toHaveBeenCalled();
  });

  it('não consulta o principal quando o modelo é global — sem custo desnecessário', async () => {
    mockDb.getGovernedModelById.mockResolvedValue({ ...GOVERNED, tenantId: undefined });
    mockDb.findGroupById.mockClear();

    await grant(groupGrant);

    expect(mockDb.findGroupById).not.toHaveBeenCalled();
  });

  it('role passa sem checagem, por getRoleByName não ser tenant-aware', async () => {
    const res = await grant({
      principalType: 'role',
      principalId: 'USER',
      accessRoleId: 'model_viewer',
    });

    expect(res.status).toBe(200);
    expect(mockPermissionService.grantPermission).toHaveBeenCalled();
  });

  /**
   * `public` alcança todo usuário autenticado de qualquer empresa
   * (`getUserPrincipals` sempre empurra o principal PUBLIC), então num recurso de
   * um tenant ele desfaz a segmentação inteira.
   */
  it('rejeita acesso public num modelo de tenant', async () => {
    const res = await grant({ principalType: 'public', accessRoleId: 'model_viewer' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/public access cannot be granted/);
    expect(mockPermissionService.grantPermission).not.toHaveBeenCalled();
  });

  it('rejeita public mesmo quando um principalId é enviado junto', async () => {
    const res = await grant({
      principalType: 'public',
      principalId: 'qualquer-coisa',
      accessRoleId: 'model_viewer',
    });

    expect(res.status).toBe(400);
    expect(mockPermissionService.grantPermission).not.toHaveBeenCalled();
  });

  it('permite public num modelo global, onde não há limite de tenant a violar', async () => {
    mockDb.getGovernedModelById.mockResolvedValue({ ...GOVERNED, tenantId: undefined });

    const res = await grant({ principalType: 'public', accessRoleId: 'model_viewer' });

    expect(res.status).toBe(200);
    expect(mockPermissionService.grantPermission).toHaveBeenCalled();
  });
});
