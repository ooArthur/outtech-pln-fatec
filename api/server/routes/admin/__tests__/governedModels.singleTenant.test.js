const express = require('express');
const request = require('supertest');

/**
 * Criação de governança por admin GLOBAL (sem tenantId) nos dois modos de deploy.
 *
 * Multiempresa (padrão): a empresa é obrigatória — é a regra que fechou a Fase 0 e
 * não pode mudar. Empresa única (`SINGLE_TENANT_MODE=true`): a entrada nasce sem
 * empresa, que é o formato que os usuários de um deploy de uma empresa só enxergam.
 *
 * `@librechat/api` é o real (não mockado): o teste precisa exercitar a chave de verdade,
 * inclusive a recusa de conviver com mapa de empresas.
 */

const mockDb = {
  createGovernedModel: jest.fn(async (d) => ({ _id: 'new', ...d })),
};

jest.mock('~/models', () => mockDb);
jest.mock('~/server/services/PermissionService', () => ({ grantPermission: jest.fn() }));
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
  tenantStorage: { run: (_ctx, fn) => fn() },
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  /** A checagem de catálogo vivo é outro assunto; sem rede no teste. */
  fetchLiveModelNames: jest.fn(async () => null),
}));

const router = require('../governedModels');

const app = () => {
  const a = express();
  a.use(express.json());
  a.use('/api/admin/governed-models', router);
  return a;
};

const create = (body) =>
  request(app())
    .post('/api/admin/governed-models')
    .send({ resourceType: 'model', endpoint: 'AI Hub', modelId: 'GPT 6 Astra', ...body });

const ENV_KEYS = ['SINGLE_TENANT_MODE', 'TENANT_DOMAIN_MAP', 'TENANT_GROUP_MAP'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeEach(() => {
  mockDb.createGovernedModel.mockClear();
  ENV_KEYS.forEach((k) => delete process.env[k]);
});

afterAll(() => {
  ENV_KEYS.forEach((k) =>
    saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]),
  );
});

describe('multiempresa (chave desligada) — comportamento preservado', () => {
  it('exige empresa do admin global', async () => {
    const res = await create({});

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/tenantId is required for global admins/);
    expect(mockDb.createGovernedModel).not.toHaveBeenCalled();
  });
});

describe('empresa única (SINGLE_TENANT_MODE=true)', () => {
  beforeEach(() => {
    process.env.SINGLE_TENANT_MODE = 'true';
  });

  it('cria a governança sem empresa', async () => {
    const res = await create({});

    expect(res.status).toBe(201);
    expect(mockDb.createGovernedModel).toHaveBeenCalledTimes(1);
    expect(mockDb.createGovernedModel.mock.calls[0][0]).toMatchObject({
      resourceType: 'model',
      modelId: 'GPT 6 Astra',
      createdBy: 'admin1',
    });
    expect(mockDb.createGovernedModel.mock.calls[0][0].tenantId).toBeUndefined();
  });

  it('recusa tenantId enviado pelo cliente', async () => {
    const res = await create({ tenantId: 'qualquer' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not accepted in single-tenant mode/);
    expect(mockDb.createGovernedModel).not.toHaveBeenCalled();
  });

  it('falha fechado se a chave convive com mapa de empresas', async () => {
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'a.example.com': 'tenant-a' });

    const res = await create({});

    expect(res.status).toBe(500);
    expect(mockDb.createGovernedModel).not.toHaveBeenCalled();
  });
});
