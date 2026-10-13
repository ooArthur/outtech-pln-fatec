const mockCanUseModel = jest.fn();

jest.mock('@librechat/api', () => ({
  createModelAccess: () => ({ canUseModel: mockCanUseModel }),
}));

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn() },
}));

jest.mock('~/models', () => ({
  getGovernedResourceMap: jest.fn(),
  getUserPrincipals: jest.fn(),
  getEffectivePermissionsForResources: jest.fn(),
}));

const enforceModelAccess = require('./enforceModelAccess');

const createRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

describe('enforceModelAccess', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('allows the request when canUseModel returns true', async () => {
    mockCanUseModel.mockResolvedValue(true);
    const req = {
      user: { id: 'u1', role: 'USER', tenantId: 't1' },
      body: { endpoint: 'openAI', model: 'gpt-4o' },
    };
    const res = createRes();
    const next = jest.fn();

    await enforceModelAccess(req, res, next);

    expect(mockCanUseModel).toHaveBeenCalledWith('openAI', 'gpt-4o', {
      id: 'u1',
      role: 'USER',
      tenantId: 't1',
    });
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('blocks with 403 when canUseModel returns false', async () => {
    mockCanUseModel.mockResolvedValue(false);
    const req = {
      user: { id: 'u1', role: 'USER' },
      body: { endpoint: 'anthropic', model: 'claude-opus' },
    };
    const res = createRes();
    const next = jest.fn();

    await enforceModelAccess(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      message: 'You do not have access to this model.',
    });
  });

  it('resolves provider and model from a persisted agent, not req.body', async () => {
    mockCanUseModel.mockResolvedValue(false);
    const req = {
      user: { id: 'u1' },
      body: {
        endpoint: 'agents',
        model: 'gpt-4o-mini', // decoy: should be ignored in favor of the agent
        endpointOption: {
          agent: Promise.resolve({ provider: 'bedrock', model: 'claude-opus' }),
        },
      },
    };
    const res = createRes();
    const next = jest.fn();

    await enforceModelAccess(req, res, next);

    expect(mockCanUseModel).toHaveBeenCalledWith(
      'bedrock',
      'claude-opus',
      expect.objectContaining({ id: 'u1' }),
    );
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('falls back to model_parameters.model when no agent model is present', async () => {
    mockCanUseModel.mockResolvedValue(true);
    const req = {
      user: { id: 'u1' },
      body: {
        endpoint: 'openAI',
        endpointOption: { model_parameters: { model: 'gpt-4o' } },
      },
    };
    const res = createRes();
    const next = jest.fn();

    await enforceModelAccess(req, res, next);

    expect(mockCanUseModel).toHaveBeenCalledWith('openAI', 'gpt-4o', expect.anything());
    expect(next).toHaveBeenCalled();
  });

  it('skips enforcement when there is no authenticated user', async () => {
    const req = { body: { endpoint: 'openAI', model: 'gpt-4o' } };
    const res = createRes();
    const next = jest.fn();

    await enforceModelAccess(req, res, next);

    expect(mockCanUseModel).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it('skips enforcement when no model can be resolved', async () => {
    const req = { user: { id: 'u1' }, body: { endpoint: 'openAI' } };
    const res = createRes();
    const next = jest.fn();

    await enforceModelAccess(req, res, next);

    expect(mockCanUseModel).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it('fails closed with 500 when the access check throws', async () => {
    mockCanUseModel.mockRejectedValue(new Error('db down'));
    const req = {
      user: { id: 'u1' },
      body: { endpoint: 'openAI', model: 'gpt-4o' },
    };
    const res = createRes();
    const next = jest.fn();

    await enforceModelAccess(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });
});
