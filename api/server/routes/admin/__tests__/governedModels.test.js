const express = require('express');
const request = require('supertest');

const mockDb = {
  listGovernedModels: jest.fn(async () => [
    { _id: 'x', resourceType: 'model', endpoint: 'anthropic', modelId: 'claude-opus-4' },
  ]),
  createGovernedModel: jest.fn(async (d) => ({ _id: 'new', ...d })),
  deleteGovernedModel: jest.fn(async () => ({ deletedCount: 1 })),
  getGovernedModelById: jest.fn(async () => ({
    _id: 'x',
    resourceType: 'model',
    endpoint: 'anthropic',
    modelId: 'claude-opus-4',
  })),
  findEntriesByResource: jest.fn(async () => [
    { principalType: 'group', principalId: 'g1', permBits: 1, roleId: 'role1' },
  ]),
  revokePermission: jest.fn(async () => ({ deletedCount: 1 })),
};
const mockPermissionService = {
  grantPermission: jest.fn(async () => ({ _id: 'acl1' })),
};
jest.mock('~/models', () => mockDb);
jest.mock('~/server/services/PermissionService', () => mockPermissionService);
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'admin1', role: 'ADMIN', tenantId: 't1' };
    next();
  },
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn(), info: jest.fn() },
  SystemCapabilities: { ACCESS_ADMIN: 'ACCESS_ADMIN' },
}));

const router = require('../governedModels');
function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/admin/governed-models', router);
  return a;
}

it('lists governed models', async () => {
  const res = await request(app()).get('/api/admin/governed-models');
  expect(res.status).toBe(200);
  expect(res.body.entries).toHaveLength(1);
});

it('creates a governed model', async () => {
  const res = await request(app())
    .post('/api/admin/governed-models')
    .send({ resourceType: 'model', endpoint: 'anthropic', modelId: 'claude-opus-4' });
  expect(res.status).toBe(201);
  expect(mockDb.createGovernedModel).toHaveBeenCalledWith(
    expect.objectContaining({
      endpoint: 'anthropic',
      modelId: 'claude-opus-4',
      createdBy: 'admin1',
      tenantId: 't1',
    }),
  );
});

it('deletes a governed model', async () => {
  const res = await request(app()).delete('/api/admin/governed-models/abc');
  expect(res.status).toBe(200);
  expect(res.body.deletedCount).toBe(1);
});

it('grants access to a group, deriving resourceType/resourceId from the governed entry', async () => {
  const res = await request(app())
    .post('/api/admin/governed-models/x/grant')
    .send({ principalType: 'group', principalId: 'g1', accessRoleId: 'model_viewer' });
  expect(res.status).toBe(200);
  expect(mockPermissionService.grantPermission).toHaveBeenCalledWith(
    expect.objectContaining({
      principalType: 'group',
      principalId: 'g1',
      resourceType: 'model',
      resourceId: 'x',
      accessRoleId: 'model_viewer',
      grantedBy: 'admin1',
    }),
  );
});

it('rejects a grant whose accessRoleId resourceType mismatches the entry', async () => {
  const res = await request(app())
    .post('/api/admin/governed-models/x/grant')
    .send({ principalType: 'group', principalId: 'g1', accessRoleId: 'endpoint_viewer' });
  expect(res.status).toBe(400);
});

it('enriches user principals with principalName in the access list', async () => {
  mockDb.findEntriesByResource.mockResolvedValue([
    {
      principalType: 'user',
      principalId: '6a676e396f60f4e274da08d1',
      permBits: 1,
      roleId: 'model_viewer',
    },
    { principalType: 'group', principalId: 'g1', permBits: 1, roleId: 'model_viewer' },
  ]);
  mockDb.findUsers = jest.fn(async () => [
    {
      _id: '6a676e396f60f4e274da08d1',
      name: 'Fulana Silva',
      username: 'fulana',
      email: 'fulana@example.com',
    },
  ]);

  const res = await request(app()).get('/api/admin/governed-models/x/access');
  expect(res.status).toBe(200);
  expect(res.body.principals).toHaveLength(2);
  expect(res.body.principals[0]).toMatchObject({
    principalType: 'user',
    principalId: '6a676e396f60f4e274da08d1',
    principalName: 'Fulana Silva',
  });
  expect(res.body.principals[1]).toMatchObject({
    principalType: 'group',
    principalId: 'g1',
    principalName: null,
  });
});
