const express = require('express');
const request = require('supertest');

const mockCreateInsightsAccessHandler = jest.fn(() => (_req, res) => res.json({ access: true }));
const mockCreateInsightsHandler = jest.fn(() => (_req, res) => res.json({ summary: {} }));
const mockGetAccessibleAgents = jest.fn();
const mockGetInsights = jest.fn();
const mockHasCapability = jest.fn();
const mockRecordAdminAudit = jest.fn();
let mockResolverCreateCount = 0;
let mockAccessHandlerDeps;
let mockDashboardHandlerDeps;
let mockUser = { id: 'user-id', role: 'USER' };

jest.mock('@librechat/api', () => ({
  createInsightsAccessHandler: (...args) => {
    [mockAccessHandlerDeps] = args;
    return mockCreateInsightsAccessHandler(...args);
  },
  createInsightsAgentAccessResolver: () => {
    mockResolverCreateCount += 1;
    return mockGetAccessibleAgents;
  },
  createInsightsHandler: (...args) => {
    [mockDashboardHandlerDeps] = args;
    return mockCreateInsightsHandler(...args);
  },
  isEnabled: (value) => value === 'true',
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: (...args) => mockHasCapability(...args),
}));

jest.mock('~/server/services/AdminAuditLog', () => ({
  recordAdminAudit: (...args) => mockRecordAdminAudit(...args),
}));

jest.mock('~/models', () => ({
  findAccessibleResources: jest.fn(),
  getAgents: jest.fn(),
  getInsights: (...args) => mockGetInsights(...args),
  getUserPrincipals: jest.fn(),
  hasCapabilityForPrincipals: jest.fn(),
}));

const insightsRouter = require('../insights');

function createApp() {
  const app = express();
  app.use('/api/insights', insightsRouter);
  return app;
}

describe('Insights routes', () => {
  beforeEach(() => {
    mockUser = { id: 'user-id', role: 'USER' };
    mockHasCapability.mockReset();
    mockRecordAdminAudit.mockReset();
  });

  it('serves the access probe and dashboard for authenticated users', async () => {
    const app = createApp();

    await expect(request(app).get('/api/insights/access')).resolves.toMatchObject({
      status: 200,
      body: { access: true },
    });
    await expect(request(app).get('/api/insights')).resolves.toMatchObject({
      status: 200,
      body: { summary: {} },
    });
  });

  it('uses one shared agent access resolver for both handlers', () => {
    expect(mockResolverCreateCount).toBe(1);
    expect(mockAccessHandlerDeps).toEqual(
      expect.objectContaining({ getAccessibleAgents: mockGetAccessibleAgents }),
    );
    expect(mockDashboardHandlerDeps).toEqual(
      expect.objectContaining({ getAccessibleAgents: mockGetAccessibleAgents }),
    );
  });

  /* AI Hub: o painel recebe o getInsights governado, preso a quem pediu
   * (`services/insightsGovernance.js`). */
  it('hands the dashboard a getInsights bound to the requester', async () => {
    mockUser = { id: 'admin-id', role: 'ADMIN', tenantId: 'tenant-a', name: 'Admin' };
    mockGetInsights.mockResolvedValue({
      latest: {
        conversations: [
          { conversationId: 'c1', userId: 'u2', agentId: 'agent-1', firstMessage: 'pergunta' },
        ],
        page: 1,
        pageSize: 10,
        pages: 1,
      },
    });
    await request(createApp()).get('/api/insights');
    const { getInsights } = mockDashboardHandlerDeps;

    mockHasCapability.mockResolvedValueOnce(false);
    const restricted = await getInsights({ tenantId: 'tenant-a' });
    expect(restricted.latest.conversations[0].firstMessage).toBe('');
    expect(restricted.latest.firstMessageRestricted).toBe(true);
    expect(mockRecordAdminAudit).not.toHaveBeenCalled();

    mockHasCapability.mockResolvedValueOnce(true);
    const allowed = await getInsights({ tenantId: 'tenant-a' });
    expect(mockGetInsights).toHaveBeenLastCalledWith({ tenantId: 'tenant-a' });
    expect(mockHasCapability).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'admin-id', tenantId: 'tenant-a' }),
      'read:conversations',
    );
    expect(allowed.latest.conversations[0].firstMessage).toBe('pergunta');
    expect(mockRecordAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'conversation_viewed',
        actorId: 'admin-id',
        conversationId: 'c1',
        targetPrincipalId: 'u2',
        tenantId: 'tenant-a',
      }),
    );
  });
});
