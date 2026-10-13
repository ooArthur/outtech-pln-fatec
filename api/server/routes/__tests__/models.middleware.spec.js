const mockRequireJwtAuth = jest.fn((req, res, next) => next());
const mockConfigMiddleware = jest.fn((req, res, next) => next());
const mockModelController = jest.fn((req, res) => res.send({}));
const mockModelPricingController = jest.fn((req, res) => res.send({}));

jest.mock('~/server/middleware/', () => ({
  requireJwtAuth: mockRequireJwtAuth,
  configMiddleware: mockConfigMiddleware,
}));

jest.mock('~/server/controllers/ModelController', () => ({
  modelController: mockModelController,
  modelPricingController: mockModelPricingController,
}));

const express = require('express');
const request = require('supertest');
const router = require('../models');

/**
 * ⚠️ Este teste existe por causa de uma regressão real em produção: o recorte por
 * `modelSpecs` (o que separa o catálogo de cada empresa) lê `req.config`, que só
 * existe se `configMiddleware` rodar. Sem ele a proteção fica no lugar e não
 * surte efeito — sem erro e sem log.
 *
 * A mesma dependência vale para `/pricing`, cuja autorização é o mesmo recorte.
 * Um comentário não impede a remoção do middleware; este teste impede.
 */
describe('models routes middleware chain', () => {
  let app;

  beforeEach(() => {
    mockRequireJwtAuth.mockClear();
    mockConfigMiddleware.mockClear();
    mockModelController.mockClear();
    mockModelPricingController.mockClear();
    app = express();
    app.use('/api/models', router);
  });

  it.each([
    ['/api/models', mockModelController],
    ['/api/models/pricing', mockModelPricingController],
  ])('runs requireJwtAuth and configMiddleware before the handler of %s', async (url, handler) => {
    const res = await request(app).get(url);

    expect(res.status).toBe(200);
    expect(mockRequireJwtAuth).toHaveBeenCalled();
    expect(mockConfigMiddleware).toHaveBeenCalled();
    expect(handler).toHaveBeenCalled();

    const authOrder = mockRequireJwtAuth.mock.invocationCallOrder[0];
    const configOrder = mockConfigMiddleware.mock.invocationCallOrder[0];
    const handlerOrder = handler.mock.invocationCallOrder[0];
    expect(authOrder).toBeLessThan(configOrder);
    expect(configOrder).toBeLessThan(handlerOrder);
  });

  it('does not reach the pricing handler when auth rejects', async () => {
    mockRequireJwtAuth.mockImplementationOnce((req, res) => res.status(401).send({ error: 'no' }));

    const res = await request(app).get('/api/models/pricing');

    expect(res.status).toBe(401);
    expect(mockModelPricingController).not.toHaveBeenCalled();
  });

  it('does not reach the pricing handler when configMiddleware rejects', async () => {
    mockConfigMiddleware.mockImplementationOnce((req, res) =>
      res.status(500).send({ error: 'no' }),
    );

    const res = await request(app).get('/api/models/pricing');

    expect(res.status).toBe(500);
    expect(mockModelPricingController).not.toHaveBeenCalled();
  });
});
