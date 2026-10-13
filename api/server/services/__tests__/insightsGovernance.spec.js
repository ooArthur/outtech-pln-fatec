const { SystemCapabilities } = require('@librechat/data-schemas');
const { createGovernedInsightsReader } = require('../insightsGovernance');

/**
 * AI Hub: a primeira mensagem das conversas no Insights é conteúdo de conversa de outra
 * pessoa — só com `read:conversations`, e cada uma exibida grava `conversation_viewed`.
 */
const conversation = (overrides = {}) => ({
  conversationId: 'conv-1',
  agentId: 'agent-1',
  agentName: 'RH',
  date: '2026-09-01T12:00:00.000Z',
  userId: 'owner-1',
  name: 'Fulana',
  email: 'fulana@empresa.test',
  firstMessage: 'Como peço férias?',
  messages: 4,
  totalTokens: 120,
  ...overrides,
});

const insights = (conversations) => ({
  agents: [{ id: 'agent-1', name: 'RH' }],
  summary: { totalUsers: 1, totalConversations: 1, totalMessages: 4, totalTokens: 120 },
  daily: [],
  topUsers: [],
  churnedUsers: [],
  latest: { conversations, page: 1, pageSize: 10, pages: 1 },
});

const req = (user = {}) => ({
  user: { id: 'viewer-1', role: 'USER', tenantId: 'empresa-a', name: 'Ciclano', ...user },
});

function setup({ allowed = false, result = insights([conversation()]) } = {}) {
  const deps = {
    getInsights: jest.fn(async () => result),
    hasCapability: jest.fn(async () => allowed),
    recordAdminAudit: jest.fn(async () => undefined),
  };
  return { deps, read: createGovernedInsightsReader(deps) };
}

describe('createGovernedInsightsReader', () => {
  it('sem read:conversations a primeira mensagem não sai e nada é auditado', async () => {
    const { deps, read } = setup({ allowed: false });

    const result = await read(req(), { tenantId: 'empresa-a', agentIds: ['agent-1'] });

    expect(deps.getInsights).toHaveBeenCalledWith({ tenantId: 'empresa-a', agentIds: ['agent-1'] });
    expect(deps.hasCapability).toHaveBeenCalledWith(
      { id: 'viewer-1', role: 'USER', tenantId: 'empresa-a', idOnTheSource: null },
      SystemCapabilities.READ_CONVERSATIONS,
    );
    expect(result.latest.firstMessageRestricted).toBe(true);
    expect(result.latest.conversations).toEqual([conversation({ firstMessage: '' })]);
    /* Uso e identificação seguem como no upstream (delegação auditada do ADMIN). */
    expect(result.summary).toEqual(insights([]).summary);
    expect(deps.recordAdminAudit).not.toHaveBeenCalled();
  });

  it('com read:conversations devolve o conteúdo e grava conversation_viewed por conversa', async () => {
    const result = insights([
      conversation(),
      conversation({ conversationId: 'conv-2', userId: 'owner-2', agentId: 'agent-2' }),
      conversation({ conversationId: 'conv-3', firstMessage: '' }),
    ]);
    const { deps, read } = setup({ allowed: true, result });

    const returned = await read(req({ role: 'ADMIN', name: undefined, email: 'admin@a.test' }), {});

    expect(returned).toBe(result);
    expect(returned.latest).not.toHaveProperty('firstMessageRestricted');
    expect(deps.recordAdminAudit).toHaveBeenCalledTimes(2);
    expect(deps.recordAdminAudit).toHaveBeenCalledWith({
      action: 'conversation_viewed',
      actorId: 'viewer-1',
      actorName: 'admin@a.test',
      targetPrincipalType: 'user',
      targetPrincipalId: 'owner-2',
      conversationId: 'conv-2',
      tenantId: 'empresa-a',
      metadata: { messages: 1, source: 'insights', agentId: 'agent-2' },
    });
    expect(deps.recordAdminAudit).not.toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-3' }),
    );
  });

  it('sem primeira mensagem na página não consulta permissão nem audita', async () => {
    for (const result of [insights([]), insights([conversation({ firstMessage: '' })])]) {
      const { deps, read } = setup({ allowed: true, result });

      await expect(read(req(), {})).resolves.toBe(result);
      expect(deps.hasCapability).not.toHaveBeenCalled();
      expect(deps.recordAdminAudit).not.toHaveBeenCalled();
    }
  });

  it('se a auditoria não grava, a primeira mensagem não sai (falha fechado)', async () => {
    const result = insights([conversation(), conversation({ conversationId: 'conv-2' })]);
    const { deps, read } = setup({ allowed: true, result });
    deps.recordAdminAudit.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const returned = await read(req({ role: 'ADMIN' }), {});

    expect(returned.latest.firstMessageRestricted).toBe(true);
    expect(returned.latest.conversations.map((c) => c.firstMessage)).toEqual(['', '']);
    expect(returned.summary).toEqual(result.summary);
  });

  it('a falha de permissão propaga (o handler responde 500, sem conteúdo)', async () => {
    const { deps, read } = setup();
    deps.hasCapability.mockRejectedValueOnce(new Error('db down'));

    await expect(read(req(), {})).rejects.toThrow('db down');
    expect(deps.recordAdminAudit).not.toHaveBeenCalled();
  });
});
