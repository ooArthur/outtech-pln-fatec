jest.mock('~/server/services/Config', () => ({
  loadDefaultModels: jest.fn(async () => ({ anthropic: ['claude-opus-4', 'claude-haiku'] })),
  loadConfigModels: jest.fn(async () => ({ litellm: ['llama-3'] })),
}));

const mockFilter = jest.fn(async (cfg) => ({ ...cfg, anthropic: ['claude-haiku'] }));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createModelAccess: () => ({ filterModelsByAccess: mockFilter }),
}));

const { loadModels } = require('../ModelController');

it('filters merged models by user access', async () => {
  const req = { user: { id: 'u1', role: 'user' } };
  const out = await loadModels(req);
  expect(mockFilter).toHaveBeenCalled();
  expect(out.anthropic).toEqual(['claude-haiku']);
  expect(out.litellm).toEqual(['llama-3']);
});

it('skips filtering when no user on request', async () => {
  mockFilter.mockClear();
  const out = await loadModels({});
  expect(mockFilter).not.toHaveBeenCalled();
  expect(out.anthropic).toEqual(['claude-opus-4', 'claude-haiku']);
});
