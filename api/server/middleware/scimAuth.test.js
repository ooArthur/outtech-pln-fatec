const express = require('express');
const request = require('supertest');

const mockFindScimTokenByHash = jest.fn();
const mockTouch = jest.fn(() => Promise.resolve());
jest.mock('~/models', () => ({
  findScimTokenByHash: (...args) => mockFindScimTokenByHash(...args),
  touchScimTokenLastUsed: (...args) => mockTouch(...args),
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  buildTenantContext: jest.fn(() => ({ tenantId: 't1' })),
  runWithTenantContext: jest.fn((ctx, fn) => fn()),
}));
const { hashScimToken } = require('@librechat/data-schemas');
const scimAuth = require('./scimAuth');

function makeApp() {
  const app = express();
  app.get('/scim/v2/ping', scimAuth, (req, res) =>
    res.json({ ok: true, tokenName: req.scimToken.name }),
  );
  return app;
}

describe('scimAuth', () => {
  beforeEach(() => jest.clearAllMocks());

  it('401 with SCIM error envelope when no Authorization header', async () => {
    const res = await request(makeApp()).get('/scim/v2/ping');
    expect(res.status).toBe(401);
    expect(res.body.schemas).toEqual(['urn:ietf:params:scim:api:messages:2.0:Error']);
    expect(res.body.status).toBe('401');
  });

  it('401 when token not found (revoked or invalid — same response)', async () => {
    mockFindScimTokenByHash.mockResolvedValue(null);
    const res = await request(makeApp())
      .get('/scim/v2/ping')
      .set('Authorization', 'Bearer scim_deadbeef');
    expect(res.status).toBe(401);
  });

  it('passes with valid token, sets req.scimToken, looks up by sha256 hash', async () => {
    const token = 'scim_' + 'a'.repeat(48);
    mockFindScimTokenByHash.mockResolvedValue({ _id: 'tk1', name: 'Entra', tenantId: 't1' });
    const res = await request(makeApp())
      .get('/scim/v2/ping')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.tokenName).toBe('Entra');
    expect(mockFindScimTokenByHash).toHaveBeenCalledWith(hashScimToken(token));
    expect(mockTouch).toHaveBeenCalledWith('tk1');
  });
});
