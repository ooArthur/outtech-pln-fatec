/**
 * Regression test for Task 7 (RBAC): proves that validateModel already enforces
 * model-level access control on invocation, because getModelsConfig(req) (Task 6)
 * returns the access-FILTERED model list. A governed model absent from that list
 * triggers the existing ILLEGAL_MODEL_REQUEST violation path.
 */
jest.mock('@librechat/api', () => ({
  handleError: jest.fn(),
}));

const mockGetModelsConfig = jest.fn();
jest.mock('~/server/controllers/ModelController', () => ({
  getModelsConfig: (...a) => mockGetModelsConfig(...a),
}));

jest.mock('~/server/services/Config', () => ({
  getEndpointsConfig: jest.fn(async () => ({ anthropic: { userProvide: false } })),
}));

jest.mock('~/cache', () => ({ logViolation: jest.fn() }));

const { handleError } = require('@librechat/api');
const { logViolation } = require('~/cache');
const validateModel = require('../validateModel');

function mkRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn(), send: jest.fn() };
}

describe('validateModel — RBAC access enforcement (Task 7)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('blocks a governed model the user cannot access', async () => {
    mockGetModelsConfig.mockResolvedValue({ anthropic: ['claude-haiku'] }); // opus filtered out
    const req = { body: { endpoint: 'anthropic', model: 'claude-opus-4' }, user: { id: 'u1' } };
    const res = mkRes();
    const next = jest.fn();

    await validateModel(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(logViolation).toHaveBeenCalled();
    expect(handleError).toHaveBeenCalledWith(res, { text: 'Illegal model request' });
  });

  it('allows a model present in the filtered list', async () => {
    mockGetModelsConfig.mockResolvedValue({ anthropic: ['claude-haiku'] });
    const req = { body: { endpoint: 'anthropic', model: 'claude-haiku' }, user: { id: 'u1' } };
    const res = mkRes();
    const next = jest.fn();

    await validateModel(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(handleError).not.toHaveBeenCalled();
  });
});
