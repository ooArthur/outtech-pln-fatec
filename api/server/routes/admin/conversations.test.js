const express = require('express');
const request = require('supertest');

jest.mock('@librechat/data-schemas', () => ({
  /* Dublê, não o módulo real: este arquivo mocka `mongoose`, e carregar o barril de
   * `@librechat/data-schemas` registraria os schemas contra o mongoose dublado
   * ("mongoose.Schema is not a constructor"). Mesma razão pela qual
   * `isValidTenantId` abaixo também é reimplementado aqui.
   *
   * A definição REAL está sob teste em `server/utils/__tests__/tenantScope.spec.js`,
   * que não mocka o barril — é lá que uma mudança de semântica de `isGlobalAdmin`
   * aparece, não aqui. */
  isGlobalAdmin: (actor) => !!actor && (!actor.tenantId || actor.crossTenantRead === true),
  SystemCapabilities: { ACCESS_ADMIN: 'access:admin', READ_CONVERSATIONS: 'read:conversations' },
  // resolveTenantScope (used by GET /models/:model) runs for real in these tests
  // and calls isValidTenantId on any global-admin ?tenantId= query.
  isValidTenantId: (v) => typeof v === 'string' && /^[A-Za-z0-9_-]+$/.test(v),
}));

let mockUser = { id: 'admin1' };
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));

let mockAllowCapability = true;
jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (req, res, next) =>
    mockAllowCapability ? next() : res.status(403).json({ message: 'forbidden' }),
}));

const mockRecordAdminAudit = jest.fn().mockResolvedValue(undefined);
jest.mock('~/server/services/AdminAuditLog', () => ({
  recordAdminAudit: (...a) => mockRecordAdminAudit(...a),
}));

// The route imports getStrategyFunctions from Files/strategies at load time,
// which transitively pulls the Firebase + models chain (createMethods) that is
// not resolvable under jest. Mocking it keeps the suite loadable; the file
// streaming path is not exercised by these tests.
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(() => ({})),
}));

const mockConvFind = jest.fn();
const mockConvFindOne = jest.fn();
const mockMsgFind = jest.fn();
const mockTxAggregate = jest.fn();
const mockUserFind = jest.fn();
jest.mock('mongoose', () => {
  function ObjectId(value) {
    this.value = value;
  }
  ObjectId.isValid = (v) => /^[a-f0-9]{24}$/.test(v);
  return {
    Types: { ObjectId },
    models: {
      Conversation: {
        find: (...a) => mockConvFind(...a),
        findOne: (...a) => mockConvFindOne(...a),
      },
      Message: { find: (...a) => mockMsgFind(...a) },
      Transaction: { aggregate: (...a) => mockTxAggregate(...a) },
      User: { find: (...a) => mockUserFind(...a) },
    },
  };
});

const router = require('./conversations');

function makeApp() {
  const app = express();
  app.use('/api/admin/conversations', router);
  return app;
}

function chain(result) {
  const q = {
    select: () => q,
    sort: () => q,
    limit: () => q,
    lean: () => Promise.resolve(result),
  };
  return q;
}

const VALID_ID = 'a'.repeat(24);

beforeEach(() => {
  mockAllowCapability = true;
  mockUser = { id: 'admin1' };
  mockConvFind.mockReset();
  mockConvFindOne.mockReset();
  mockMsgFind.mockReset();
  mockTxAggregate.mockReset();
  mockTxAggregate.mockResolvedValue([]);
  mockUserFind.mockReset();
  mockUserFind.mockReturnValue(chain([]));
  mockRecordAdminAudit.mockClear();
});

describe('GET /users/:userId', () => {
  it('returns mapped conversations', async () => {
    mockConvFind.mockReturnValue(
      chain([{ conversationId: 'c1', title: 'Hi', isArchived: false, tags: [] }]),
    );
    const res = await request(makeApp()).get(`/api/admin/conversations/users/${VALID_ID}`);
    expect(res.status).toBe(200);
    expect(res.body.conversations).toHaveLength(1);
    expect(res.body.conversations[0].conversationId).toBe('c1');
    expect(res.body.conversations[0].totalTokens).toBe(0);
  });

  it('attaches per-conversation token totals and sorts by tokens desc', async () => {
    mockConvFind.mockReturnValue(
      chain([
        { conversationId: 'low', title: 'Low', isArchived: false, tags: [] },
        { conversationId: 'high', title: 'High', isArchived: false, tags: [] },
      ]),
    );
    mockTxAggregate.mockResolvedValue([
      { _id: 'high', tokens: 1_200_000 },
      { _id: 'low', tokens: 5_000 },
    ]);
    const res = await request(makeApp()).get(`/api/admin/conversations/users/${VALID_ID}`);
    expect(res.status).toBe(200);
    expect(res.body.conversations.map((c) => c.conversationId)).toEqual(['high', 'low']);
    expect(res.body.conversations[0].totalTokens).toBe(1_200_000);
    expect(res.body.conversations[1].totalTokens).toBe(5_000);
  });

  it('rejects an invalid userId', async () => {
    const res = await request(makeApp()).get('/api/admin/conversations/users/not-an-id');
    expect(res.status).toBe(400);
  });

  it('returns 403 without the capability', async () => {
    mockAllowCapability = false;
    const res = await request(makeApp()).get(`/api/admin/conversations/users/${VALID_ID}`);
    expect(res.status).toBe(403);
  });
});

describe('GET /models/:model', () => {
  it('lists conversations that used the model, with owner attached', async () => {
    mockConvFind.mockReturnValue(
      chain([{ conversationId: 'c1', title: 'Hi', isArchived: false, tags: [], user: 'u1' }]),
    );
    mockUserFind.mockReturnValue(chain([{ _id: 'u1', name: 'Alice', email: 'alice@x.com' }]));
    const res = await request(makeApp()).get('/api/admin/conversations/models/sonnet-5');
    expect(res.status).toBe(200);
    expect(mockConvFind.mock.calls[0][0]).toEqual({
      model: 'sonnet-5',
      updatedAt: { $gte: expect.any(Date) },
    });
    expect(res.body.conversations).toHaveLength(1);
    expect(res.body.conversations[0].owner).toEqual({
      id: 'u1',
      name: 'Alice',
      email: 'alice@x.com',
    });
  });

  it('decodes an URL-encoded model id (slashes, spaces)', async () => {
    mockConvFind.mockReturnValue(chain([]));
    const res = await request(makeApp()).get(
      `/api/admin/conversations/models/${encodeURIComponent('bedrock/claude sonnet')}`,
    );
    expect(res.status).toBe(200);
    expect(mockConvFind.mock.calls[0][0]).toEqual({
      model: 'bedrock/claude sonnet',
      updatedAt: { $gte: expect.any(Date) },
    });
  });

  it('rejects a blank model', async () => {
    const res = await request(makeApp()).get(
      `/api/admin/conversations/models/${encodeURIComponent('   ')}`,
    );
    expect(res.status).toBe(400);
  });

  it('sorts conversations by token total desc', async () => {
    mockConvFind.mockReturnValue(
      chain([
        { conversationId: 'low', title: 'Low', isArchived: false, tags: [], user: 'u1' },
        { conversationId: 'high', title: 'High', isArchived: false, tags: [], user: 'u2' },
      ]),
    );
    mockTxAggregate.mockResolvedValue([
      { _id: 'high', tokens: 900_000 },
      { _id: 'low', tokens: 1_000 },
    ]);
    const res = await request(makeApp()).get('/api/admin/conversations/models/gpt-x');
    expect(res.body.conversations.map((c) => c.conversationId)).toEqual(['high', 'low']);
  });

  it('records conversations_listed with targetPrincipalType model', async () => {
    mockConvFind.mockReturnValue(chain([]));
    const res = await request(makeApp()).get('/api/admin/conversations/models/gpt-x');
    expect(res.status).toBe(200);
    expect(mockRecordAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'conversations_listed',
        targetPrincipalType: 'model',
        targetPrincipalId: 'gpt-x',
      }),
    );
  });

  it('returns 403 without the capability', async () => {
    mockAllowCapability = false;
    const res = await request(makeApp()).get('/api/admin/conversations/models/gpt-x');
    expect(res.status).toBe(403);
  });
});

describe('GET /models/:model tenant isolation', () => {
  it('scopes conversation, transaction AND owner queries to a pinned tenant', async () => {
    mockUser = { id: 'admin1', tenantId: 'A' };
    mockConvFind.mockReturnValue(
      chain([{ conversationId: 'c1', title: 'Hi', isArchived: false, tags: [], user: 'u1' }]),
    );
    mockUserFind.mockReturnValue(chain([{ _id: 'u1', name: 'Alice', email: 'alice@x.com' }]));
    const res = await request(makeApp()).get('/api/admin/conversations/models/sonnet-5');
    expect(res.status).toBe(200);
    expect(mockConvFind.mock.calls[0][0]).toEqual({
      model: 'sonnet-5',
      updatedAt: { $gte: expect.any(Date) },
      tenantId: 'A',
    });
    expect(mockTxAggregate.mock.calls[0][0][0].$match.tenantId).toBe('A');
    expect(mockUserFind.mock.calls[0][0]).toEqual({ _id: { $in: ['u1'] }, tenantId: 'A' });
  });

  it('IGNORES ?tenantId= for a pinned tenant admin (cannot reach another tenant)', async () => {
    mockUser = { id: 'admin1', tenantId: 'A' };
    mockConvFind.mockReturnValue(chain([]));
    const res = await request(makeApp()).get('/api/admin/conversations/models/sonnet-5?tenantId=B');
    expect(res.status).toBe(200);
    // Pinned tenant wins — the query param is discarded, never tenant B.
    expect(mockConvFind.mock.calls[0][0]).toEqual({
      model: 'sonnet-5',
      updatedAt: { $gte: expect.any(Date) },
      tenantId: 'A',
    });
  });

  /* The token aggregation is now restricted to the conversations the list
   * actually returned, so it is skipped entirely on an empty list. These two
   * cases assert on the aggregation's $match, so they need a row. No `user`
   * field: that keeps the owner lookup out of the picture. */
  const oneRow = () => chain([{ conversationId: 'c1', title: 'Hi', isArchived: false, tags: [] }]);

  it('lets a global admin filter by a specific company via ?tenantId=', async () => {
    mockUser = { id: 'admin1' }; // no tenantId => global admin
    mockConvFind.mockReturnValue(oneRow());
    const res = await request(makeApp()).get('/api/admin/conversations/models/sonnet-5?tenantId=B');
    expect(res.status).toBe(200);
    expect(mockConvFind.mock.calls[0][0]).toEqual({
      model: 'sonnet-5',
      updatedAt: { $gte: expect.any(Date) },
      tenantId: 'B',
    });
    expect(mockTxAggregate.mock.calls[0][0][0].$match.tenantId).toBe('B');
  });

  it('applies NO tenant filter for a global admin with no company selected', async () => {
    mockUser = { id: 'admin1' };
    mockConvFind.mockReturnValue(oneRow());
    const res = await request(makeApp()).get('/api/admin/conversations/models/sonnet-5');
    expect(res.status).toBe(200);
    expect(mockConvFind.mock.calls[0][0]).toEqual({
      model: 'sonnet-5',
      updatedAt: { $gte: expect.any(Date) },
    });
    expect(mockConvFind.mock.calls[0][0]).not.toHaveProperty('tenantId');
    expect(mockTxAggregate.mock.calls[0][0][0].$match).not.toHaveProperty('tenantId');
  });
});

/* Shape of the token aggregation. The real exclusion behavior is proved
 * against a live Mongo in ./conversations.period.spec.js; this suite only
 * asserts the query object, like the rest of the file. */
describe('GET /models/:model token aggregation', () => {
  it('windows the spend sum by createdAt and limits it to the listed conversations', async () => {
    mockUser = { id: 'admin1' };
    mockConvFind.mockReturnValue(
      chain([
        { conversationId: 'c1', title: 'Hi', isArchived: false, tags: [] },
        { conversationId: 'c2', title: 'Yo', isArchived: false, tags: [] },
      ]),
    );

    const res = await request(makeApp()).get('/api/admin/conversations/models/sonnet-5?period=7d');

    expect(res.status).toBe(200);
    // createdAt, not updatedAt: a Transaction is a write-once spend record, so
    // createdAt is when the spend happened.
    expect(mockTxAggregate.mock.calls[0][0][0].$match).toEqual({
      model: 'sonnet-5',
      conversationId: { $in: ['c1', 'c2'] },
      createdAt: { $gte: expect.any(Date) },
    });
  });

  it('skips the aggregation entirely when no conversation matched', async () => {
    mockUser = { id: 'admin1' };
    mockConvFind.mockReturnValue(chain([]));

    const res = await request(makeApp()).get('/api/admin/conversations/models/sonnet-5');

    expect(res.status).toBe(200);
    expect(mockTxAggregate).not.toHaveBeenCalled();
    expect(res.body.conversations).toEqual([]);
  });
});

describe('GET /:conversationId/messages', () => {
  it('returns the thread for an existing conversation', async () => {
    mockConvFindOne.mockReturnValue(chain({ conversationId: 'c1', title: 'Hi', user: 'u1' }));
    mockMsgFind.mockReturnValue(
      chain([{ messageId: 'm1', isCreatedByUser: true, text: 'oi', sender: 'User' }]),
    );
    const res = await request(makeApp()).get('/api/admin/conversations/c1/messages');
    expect(res.status).toBe(200);
    expect(res.body.conversation.conversationId).toBe('c1');
    expect(res.body.messages[0].text).toBe('oi');
  });

  it('returns 404 when the conversation does not exist', async () => {
    mockConvFindOne.mockReturnValue(chain(null));
    const res = await request(makeApp()).get('/api/admin/conversations/missing/messages');
    expect(res.status).toBe(404);
  });

  it('extracts AI text from content blocks when the text field is empty', async () => {
    mockConvFindOne.mockReturnValue(chain({ conversationId: 'c1', title: 'Hi', user: 'u1' }));
    mockMsgFind.mockReturnValue(
      chain([
        { messageId: 'm1', isCreatedByUser: true, text: 'oi', sender: 'User' },
        {
          messageId: 'm2',
          isCreatedByUser: false,
          sender: 'Claude',
          text: '',
          content: [
            { type: 'text', text: 'Olá!' },
            { type: 'text', text: 'Como posso ajudar?' },
          ],
        },
      ]),
    );
    const res = await request(makeApp()).get('/api/admin/conversations/c1/messages');
    expect(res.status).toBe(200);
    expect(res.body.messages[0].text).toBe('oi');
    expect(res.body.messages[1].text).toBe('Olá!\n\nComo posso ajudar?');
  });
});

describe('admin audit recording', () => {
  it("records conversations_listed when listing a user's conversations", async () => {
    mockConvFind.mockReturnValue(
      chain([{ conversationId: 'c1', title: 'Hi', isArchived: false, tags: [] }]),
    );
    const res = await request(makeApp()).get(`/api/admin/conversations/users/${VALID_ID}`);
    expect(res.status).toBe(200);
    expect(mockRecordAdminAudit).toHaveBeenCalledTimes(1);
    expect(mockRecordAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'conversations_listed',
        actorId: 'admin1',
        targetPrincipalType: 'user',
        targetPrincipalId: VALID_ID,
        metadata: { count: 1 },
      }),
    );
  });

  it('records conversation_viewed when reading a thread', async () => {
    mockConvFindOne.mockReturnValue(chain({ conversationId: 'c1', title: 'Hi', user: 'u1' }));
    mockMsgFind.mockReturnValue(
      chain([{ messageId: 'm1', isCreatedByUser: true, text: 'oi', sender: 'User' }]),
    );
    const res = await request(makeApp()).get('/api/admin/conversations/c1/messages');
    expect(res.status).toBe(200);
    expect(mockRecordAdminAudit).toHaveBeenCalledTimes(1);
    expect(mockRecordAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'conversation_viewed',
        actorId: 'admin1',
        targetPrincipalType: 'user',
        targetPrincipalId: 'u1',
        conversationId: 'c1',
        metadata: { messages: 1 },
      }),
    );
  });

  it('não entrega o conteúdo quando a auditoria não grava (falha fechado)', async () => {
    mockConvFindOne.mockReturnValue(chain({ conversationId: 'c1', title: 'Hi', user: 'u1' }));
    mockMsgFind.mockReturnValue(
      chain([{ messageId: 'm1', isCreatedByUser: true, text: 'segredo', sender: 'User' }]),
    );
    mockRecordAdminAudit.mockResolvedValueOnce(false);

    const res = await request(makeApp()).get('/api/admin/conversations/c1/messages');

    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toContain('segredo');
  });
});

describe('tenant isolation (H1)', () => {
  it('scopes the conversation + transaction queries to the admin tenant', async () => {
    mockUser = { id: 'admin1', tenantId: 'A' };
    mockConvFind.mockReturnValue(
      chain([{ conversationId: 'c1', title: 'Hi', isArchived: false, tags: [] }]),
    );
    const res = await request(makeApp()).get(`/api/admin/conversations/users/${VALID_ID}`);
    expect(res.status).toBe(200);
    // Conversation.find must carry the caller's tenantId.
    expect(mockConvFind.mock.calls[0][0]).toEqual({ user: VALID_ID, tenantId: 'A' });
    // Transaction.aggregate $match must also be tenant-scoped.
    const matchStage = mockTxAggregate.mock.calls[0][0][0].$match;
    expect(matchStage.tenantId).toBe('A');
    // The audit entry is stamped with the tenant.
    expect(mockRecordAdminAudit).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'A' }));
  });

  it("does not return another tenant's conversation (findOne scoped => 404)", async () => {
    mockUser = { id: 'admin1', tenantId: 'A' };
    // The DB would not match a tenant-B thread under a tenant-A filter.
    mockConvFindOne.mockReturnValue(chain(null));
    const res = await request(makeApp()).get('/api/admin/conversations/tenantB-thread/messages');
    expect(res.status).toBe(404);
    expect(mockConvFindOne.mock.calls[0][0]).toEqual({
      conversationId: 'tenantB-thread',
      tenantId: 'A',
    });
  });

  it('scopes the message query to the admin tenant', async () => {
    mockUser = { id: 'admin1', tenantId: 'A' };
    mockConvFindOne.mockReturnValue(chain({ conversationId: 'c1', title: 'Hi', user: 'u1' }));
    mockMsgFind.mockReturnValue(
      chain([{ messageId: 'm1', isCreatedByUser: true, text: 'oi', sender: 'User' }]),
    );
    const res = await request(makeApp()).get('/api/admin/conversations/c1/messages');
    expect(res.status).toBe(200);
    expect(mockMsgFind.mock.calls[0][0]).toEqual({ conversationId: 'c1', tenantId: 'A' });
  });

  it('applies NO tenant filter when the admin has no tenantId (single-tenant deploy)', async () => {
    mockUser = { id: 'admin1' }; // undefined tenantId
    mockConvFind.mockReturnValue(
      chain([{ conversationId: 'c1', title: 'Hi', isArchived: false, tags: [] }]),
    );
    const res = await request(makeApp()).get(`/api/admin/conversations/users/${VALID_ID}`);
    expect(res.status).toBe(200);
    // Query must be exactly the original shape — no tenantId key at all.
    expect(mockConvFind.mock.calls[0][0]).toEqual({ user: VALID_ID });
    expect(mockConvFind.mock.calls[0][0]).not.toHaveProperty('tenantId');
    const matchStage = mockTxAggregate.mock.calls[0][0][0].$match;
    expect(matchStage).not.toHaveProperty('tenantId');
  });
});
