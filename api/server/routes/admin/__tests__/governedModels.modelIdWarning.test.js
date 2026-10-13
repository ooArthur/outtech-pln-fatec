const express = require('express');
const request = require('supertest');

/**
 * Fase 0a — integridade de `modelId` (causa raiz do incidente Lua/Luna).
 *
 * A checagem avisa e nunca rejeita, e roda nos DOIS pontos: na escrita e na
 * leitura. É a leitura que pega o cenário mais provável do incidente real — a
 * entrada estava correta no cadastro e o modelo foi renomeado/removido do Helm
 * depois.
 */

const mockFetchLiveModelNames = jest.fn();

const mockDb = {
  listGovernedModels: jest.fn(),
  createGovernedModel: jest.fn(async (d) => ({ _id: 'new', ...d })),
  deleteGovernedModel: jest.fn(async () => ({ deletedCount: 1 })),
  getGovernedModelById: jest.fn(async () => null),
  findEntriesByResource: jest.fn(async () => []),
  revokePermission: jest.fn(async () => ({ deletedCount: 1 })),
  findUsers: jest.fn(async () => []),
};

jest.mock('~/models', () => mockDb);
jest.mock('~/server/services/PermissionService', () => ({ grantPermission: jest.fn() }));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'admin1', role: 'ADMIN', tenantId: 'tenante' };
    next();
  },
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
  SystemCapabilities: { ACCESS_ADMIN: 'ACCESS_ADMIN' },
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  fetchLiveModelNames: (...args) => mockFetchLiveModelNames(...args),
}));

const router = require('../governedModels');

const app = () => {
  const a = express();
  a.use(express.json());
  a.use('/api/admin/governed-models', router);
  return a;
};

const LIVE = new Set(['tenante-claude-sonnet-5']);

const entry = (modelId, extra = {}) => ({
  _id: 'x',
  resourceType: 'model',
  endpoint: 'AcmeAI',
  modelId,
  ...extra,
});

beforeEach(() => {
  mockFetchLiveModelNames.mockReset().mockResolvedValue(LIVE);
  mockDb.listGovernedModels.mockReset().mockResolvedValue([]);
});

describe('GET / — aviso de modelId órfão na listagem', () => {
  it('marca a entrada cujo modelId não existe mais no catálogo vivo', async () => {
    mockDb.listGovernedModels.mockResolvedValue([
      entry('tenante-claude-sonnet-5'),
      entry('Lua', { _id: 'y', label: 'Lua' }),
    ]);

    const res = await request(app()).get('/api/admin/governed-models');

    expect(res.status).toBe(200);
    expect(res.body.entries[0].warning).toBeUndefined();
    expect(res.body.entries[1].warning).toContain('Lua');
  });

  it('não marca nada quando o catálogo não pôde ser verificado', async () => {
    mockFetchLiveModelNames.mockResolvedValue(null);
    mockDb.listGovernedModels.mockResolvedValue([entry('Lua')]);

    const res = await request(app()).get('/api/admin/governed-models');

    expect(res.status).toBe(200);
    expect(res.body.entries[0].warning).toBeUndefined();
  });

  it('continua listando normalmente se a consulta ao catálogo explodir', async () => {
    mockFetchLiveModelNames.mockRejectedValue(new Error('boom'));
    mockDb.listGovernedModels.mockResolvedValue([entry('Lua')]);

    const res = await request(app()).get('/api/admin/governed-models');

    /**
     * `fetchLiveModelNames` já promete nunca lançar; este teste garante que a
     * listagem não passa a depender disso — leitura nunca bloqueia.
     */
    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(1);
  });

  it('não marca entrada de endpoint, que não tem modelId', async () => {
    mockDb.listGovernedModels.mockResolvedValue([
      { _id: 'e', resourceType: 'endpoint', endpoint: 'AcmeAI' },
    ]);

    const res = await request(app()).get('/api/admin/governed-models');

    expect(res.body.entries[0].warning).toBeUndefined();
  });
});

describe('POST / — aviso de modelId órfão no cadastro', () => {
  const create = (modelId) =>
    request(app())
      .post('/api/admin/governed-models')
      .send({ resourceType: 'model', endpoint: 'AcmeAI', modelId, label: 'Rótulo' });

  it('ACEITA a escrita e devolve warning quando o modelId não existe', async () => {
    const res = await create('Lua');

    expect(res.status).toBe(201);
    expect(mockDb.createGovernedModel).toHaveBeenCalled();
    expect(res.body.entry.warning).toContain('Lua');
    expect(res.body.entry.modelId).toBe('Lua');
  });

  it('não devolve warning quando o modelId existe', async () => {
    const res = await create('tenante-claude-sonnet-5');

    expect(res.status).toBe(201);
    expect(res.body.entry.warning).toBeUndefined();
  });

  it('não devolve warning quando o catálogo não pôde ser verificado', async () => {
    mockFetchLiveModelNames.mockResolvedValue(null);

    const res = await create('Lua');

    expect(res.status).toBe(201);
    expect(res.body.entry.warning).toBeUndefined();
  });

  it('a escrita não é bloqueada se a consulta ao catálogo explodir', async () => {
    mockFetchLiveModelNames.mockRejectedValue(new Error('boom'));

    const res = await create('Lua');

    expect(res.status).toBe(201);
    expect(mockDb.createGovernedModel).toHaveBeenCalled();
  });
});
