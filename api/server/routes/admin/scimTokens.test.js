const express = require('express');
const request = require('supertest');

jest.mock('@librechat/data-schemas', () => ({
  SystemCapabilities: { MANAGE_SCIM: 'manage:scim' },
  isValidTenantId: (value) =>
    typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value),
  TENANT_ID_ERROR_MESSAGE: 'invalid tenantId',
}));

let mockUser = { id: 'admin1' };
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));

const mockCreateScimToken = jest.fn();
const mockListScimTokens = jest.fn();
const mockRevokeScimToken = jest.fn();
jest.mock('~/models', () => ({
  createScimToken: (...a) => mockCreateScimToken(...a),
  listScimTokens: (...a) => mockListScimTokens(...a),
  revokeScimToken: (...a) => mockRevokeScimToken(...a),
}));

const router = require('./scimTokens');

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/scim/tokens', router);
  return app;
}

describe('admin scim tokens routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { id: 'admin1' }; // reset to global admin
  });

  describe('POST /api/admin/scim/tokens', () => {
    beforeEach(() => {
      mockCreateScimToken.mockResolvedValue({
        token: 'scim_abc',
        record: { _id: '1', name: 'empresa-a' },
      });
    });

    it('global admin can mint a tenant-scoped token', async () => {
      mockUser = { id: 'admin1' }; // sem tenantId ⇒ global
      const res = await request(makeApp())
        .post('/api/admin/scim/tokens')
        .send({ name: 'Empresa A', tenantId: 'empresa-a' });
      expect(res.status).toBe(201);
      expect(mockCreateScimToken).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'empresa-a' }),
      );
    });

    it('tenant admin cannot override own tenant', async () => {
      mockUser = { id: 'admin2', tenantId: 'empresa-b' };
      await request(makeApp())
        .post('/api/admin/scim/tokens')
        .send({ name: 'x', tenantId: 'empresa-a' });
      expect(mockCreateScimToken).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'empresa-b' }),
      );
    });

    it('rejects malformed tenantId', async () => {
      mockUser = { id: 'admin1' };
      const res = await request(makeApp())
        .post('/api/admin/scim/tokens')
        .send({ name: 'x', tenantId: 'Empresa A!!' });
      expect(res.status).toBe(400);
      expect(mockCreateScimToken).not.toHaveBeenCalled();
    });

    it('global admin without tenantId keeps legacy behavior (no tenant)', async () => {
      mockUser = { id: 'admin1' };
      await request(makeApp()).post('/api/admin/scim/tokens').send({ name: 'legacy' });
      expect(mockCreateScimToken).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: undefined }),
      );
    });

    it('POST creates token and returns plaintext once', async () => {
      mockCreateScimToken.mockResolvedValue({
        token: 'scim_' + 'a'.repeat(48),
        record: { _id: 't1', name: 'Entra', tokenPrefix: 'scim_aaaaaaaa' },
      });
      const res = await request(makeApp()).post('/api/admin/scim/tokens').send({ name: 'Entra' });
      expect(res.status).toBe(201);
      expect(res.body.token).toMatch(/^scim_/);
      expect(mockCreateScimToken).toHaveBeenCalledWith({
        name: 'Entra',
        createdBy: 'admin1',
        tenantId: undefined,
      });
    });

    it('POST without name → 400', async () => {
      const res = await request(makeApp()).post('/api/admin/scim/tokens').send({});
      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/admin/scim/tokens', () => {
    it('lists tokens with tenantId filter', async () => {
      mockListScimTokens.mockResolvedValue([
        { _id: 't1', name: 'Entra', tokenPrefix: 'scim_aaaa' },
      ]);
      const res = await request(makeApp()).get('/api/admin/scim/tokens');
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(mockListScimTokens).toHaveBeenCalledWith(undefined);
    });
  });

  describe('DELETE /api/admin/scim/tokens/:id', () => {
    it('revokes with tenantId filter, 404 when unknown', async () => {
      mockRevokeScimToken.mockResolvedValue({ _id: 't1', active: false });
      expect((await request(makeApp()).delete('/api/admin/scim/tokens/t1')).status).toBe(200);
      expect(mockRevokeScimToken).toHaveBeenCalledWith('t1', undefined);

      mockRevokeScimToken.mockResolvedValue(null);
      expect((await request(makeApp()).delete('/api/admin/scim/tokens/nope')).status).toBe(404);
    });
  });
});
