const request = require('supertest');
const express = require('express');

const mockFindOneAndUpdate = jest.fn().mockResolvedValue({});
jest.mock('~/db/models', () => ({
  BrandingAsset: {
    findOneAndUpdate: (...args) => mockFindOneAndUpdate(...args),
    findOne: jest.fn(),
  },
}));

/* O ator vem do cabeçalho de teste: `global` ou `empresa` (admin de empresa). */
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user =
      req.headers['x-test-actor'] === 'empresa'
        ? { id: 'u-tnb', role: 'ADMIN', tenantId: 'tnb' }
        : { id: 'u-global', role: 'ADMIN' };
    next();
  },
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));

/* Política de áreas controlável: por padrão a Personalização está liberada. */
const mockAreaAllowed = jest.fn(() => true);
jest.mock('~/server/middleware/areaRestrictions', () => ({
  requireAreaAllowed: (area) => (req, res, next) =>
    mockAreaAllowed(area, req.user)
      ? next()
      : res.status(403).json({ code: 'AREA_RESTRICTED', area }),
}));

describe('POST /api/admin/branding/asset', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use('/api/admin/branding', require('./branding'));
  });

  beforeEach(() => {
    mockFindOneAndUpdate.mockClear();
    mockAreaAllowed.mockReset();
    mockAreaAllowed.mockReturnValue(true);
  });

  it('rejects a non-image upload with 400', async () => {
    const res = await request(app)
      .post('/api/admin/branding/asset')
      .attach('file', Buffer.from('hello'), { filename: 'x.txt', contentType: 'text/plain' });
    expect(res.status).toBe(400);
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('stores a valid png and returns a url', async () => {
    const res = await request(app)
      .post('/api/admin/branding/asset')
      .attach('file', Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
        filename: 'l.png',
        contentType: 'image/png',
      });
    expect(res.status).toBe(200);
    expect(res.body.url).toMatch(/^\/api\/branding\/asset\/[0-9a-f]{16}$/);
    expect(mockFindOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ key: expect.any(String) }),
      expect.objectContaining({ contentType: 'image/png' }),
      expect.objectContaining({ upsert: true }),
    );
  });

  it('returns 400 when no file is attached', async () => {
    const res = await request(app).post('/api/admin/branding/asset');
    expect(res.status).toBe(400);
  });

  /* O admin de empresa não altera o texto da marca pelos handlers de Config; sem a
   * trava aqui, trocaria o LOGOTIPO da plataforma por esta rota. */
  it('Personalização restrita: admin de empresa recebe 403 e nada é gravado', async () => {
    mockAreaAllowed.mockImplementation((_area, user) => !user.tenantId);

    const res = await request(app)
      .post('/api/admin/branding/asset')
      .set('x-test-actor', 'empresa')
      .attach('file', Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
        filename: 'l.png',
        contentType: 'image/png',
      });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'AREA_RESTRICTED', area: 'branding' });
    expect(mockAreaAllowed).toHaveBeenCalledWith('branding', expect.anything());
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('Personalização restrita não barra o admin global', async () => {
    mockAreaAllowed.mockImplementation((_area, user) => !user.tenantId);

    const res = await request(app)
      .post('/api/admin/branding/asset')
      .attach('file', Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
        filename: 'l.png',
        contentType: 'image/png',
      });

    expect(res.status).toBe(200);
    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(1);
  });
});
