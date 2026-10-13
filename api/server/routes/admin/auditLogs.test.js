const express = require('express');
const request = require('supertest');

jest.mock('@librechat/data-schemas', () => ({
  SystemCapabilities: { ACCESS_ADMIN: 'access:admin' },
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

let mockUser = { id: 'admin1', name: 'Admin One' };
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

/**
 * `@librechat/data-schemas` está mockado com um objeto mínimo (acima), então o
 * `tenantScope`/`validateTenantIdQuery` REAIS não carregam aqui — eles dependem de
 * `isGlobalAdmin`/`isValidTenantId`, e um `requireActual` do pacote inteiro monta
 * schemas Mongoose contra o `mongoose` mockado e estoura.
 *
 * Por isso este arquivo mocka os dois helpers e testa só a FIAÇÃO: que a rota
 * entrega ao serviço o escopo que o resolvedor devolveu, e não `req.user.tenantId`
 * cru. A POLÍTICA em si (ator pinado não alarga por query, `crossTenantRead` vê
 * tudo, array responde 400) é coberta com Mongo e modelos reais em
 * `__tests__/auditLogs.tenantScope.spec.js` — é lá que ela tem de estar, porque
 * `AdminAuditLog` não tem `applyTenantIsolation` e o filtro da rota é a única
 * barreira.
 */
let mockResolvedScope;
jest.mock('~/server/utils/tenantScope', () => ({
  resolveTenantScope: jest.fn(() => mockResolvedScope),
}));
jest.mock('~/server/utils/validateTenantIdQuery', () => ({
  validateTenantIdQuery: (_req, _res, next) => next(),
}));

// In-memory store driving the mocked AdminAuditLog model used by the service.
let store = [];
const mockFind = jest.fn();
jest.mock('mongoose', () => ({
  models: {
    AdminAuditLog: { find: (...a) => mockFind(...a) },
  },
}));

const { listAdminAudit, auditEntriesToCsv } = require('~/server/services/AdminAuditLog');
const router = require('./auditLogs');

function makeApp() {
  const app = express();
  app.use('/api/admin/audit-logs', router);
  return app;
}

/**
 * Emulate Mongoose's find().sort().limit().lean() against the in-memory store,
 * applying the same query semantics the service builds (action, createdAt range, $or regex).
 */
function applyQuery(query) {
  let rows = store.slice();
  if (query.tenantId) {
    rows = rows.filter((r) => r.tenantId === query.tenantId);
  }
  if (query.action) {
    rows = rows.filter((r) => r.action === query.action);
  }
  if (query.createdAt) {
    if (query.createdAt.$gte) {
      rows = rows.filter((r) => r.createdAt >= query.createdAt.$gte);
    }
    if (query.createdAt.$lte) {
      rows = rows.filter((r) => r.createdAt <= query.createdAt.$lte);
    }
  }
  if (query.$or) {
    rows = rows.filter((r) =>
      query.$or.some((cond) => {
        const [field, re] = Object.entries(cond)[0];
        return r[field] != null && re.test(String(r[field]));
      }),
    );
  }
  return rows;
}

beforeEach(() => {
  mockAllowCapability = true;
  mockUser = { id: 'admin1', name: 'Admin One' };
  mockResolvedScope = undefined;
  store = [];
  mockFind.mockReset();
  mockFind.mockImplementation((query) => {
    let rows = applyQuery(query || {});
    const q = {
      sort: () => q,
      limit: (n) => {
        rows = rows.slice(0, n);
        return q;
      },
      lean: () => Promise.resolve(rows.slice().sort((a, b) => b.createdAt - a.createdAt)),
    };
    return q;
  });
});

const T1 = new Date('2026-06-01T10:00:00.000Z');
const T2 = new Date('2026-06-10T10:00:00.000Z');
const T3 = new Date('2026-06-20T10:00:00.000Z');

function seed() {
  store = [
    {
      _id: 'id1',
      action: 'conversations_listed',
      actorId: 'admin1',
      actorName: 'Admin One',
      targetPrincipalType: 'user',
      targetPrincipalId: 'u1',
      capability: null,
      conversationId: null,
      createdAt: T1,
    },
    {
      _id: 'id2',
      action: 'conversation_viewed',
      actorId: 'admin2',
      actorName: 'Other Admin',
      targetPrincipalType: 'user',
      targetPrincipalId: 'u2',
      capability: null,
      conversationId: 'conv-xyz',
      createdAt: T2,
    },
    {
      _id: 'id3',
      action: 'grant_assigned',
      actorId: 'admin1',
      actorName: 'Admin One',
      targetPrincipalType: 'group',
      targetPrincipalId: 'g1',
      capability: 'access:admin',
      conversationId: null,
      createdAt: T3,
    },
  ];
}

describe('listAdminAudit', () => {
  it('maps rows to the contract shape (id string + ISO timestamp)', async () => {
    seed();
    const entries = await listAdminAudit({});
    expect(entries).toHaveLength(3);
    const e = entries.find((x) => x.id === 'id3');
    expect(e).toMatchObject({
      id: 'id3',
      action: 'grant_assigned',
      actorId: 'admin1',
      actorName: 'Admin One',
      targetPrincipalType: 'group',
      targetPrincipalId: 'g1',
      capability: 'access:admin',
      timestamp: '2026-06-20T10:00:00.000Z',
    });
    expect(typeof e.id).toBe('string');
  });

  it('filters by action', async () => {
    seed();
    const entries = await listAdminAudit({ action: 'grant_assigned' });
    expect(entries).toHaveLength(1);
    expect(entries[0].action).toBe('grant_assigned');
  });

  it('filters by search across actorName/conversationId/capability', async () => {
    seed();
    expect(await listAdminAudit({ search: 'conv-xyz' })).toHaveLength(1);
    expect(await listAdminAudit({ search: 'access:admin' })).toHaveLength(1);
    expect((await listAdminAudit({ search: 'Admin One' })).length).toBe(2);
  });

  it('filters by date range (from/to inclusive)', async () => {
    seed();
    const entries = await listAdminAudit({
      from: '2026-06-05T00:00:00.000Z',
      to: '2026-06-15T00:00:00.000Z',
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].id).toBe('id2');
  });
});

describe('tenant isolation (H1)', () => {
  function seedTenants() {
    store = [
      { _id: 'a1', action: 'grant_assigned', actorName: 'A Admin', tenantId: 'A', createdAt: T1 },
      { _id: 'b1', action: 'grant_assigned', actorName: 'B Admin', tenantId: 'B', createdAt: T2 },
      // A legacy entry from a single-tenant era with no tenantId set.
      { _id: 'legacy', action: 'conversation_viewed', actorName: 'Old', createdAt: T3 },
    ];
  }

  it('returns only the requested tenant rows (service level)', async () => {
    seedTenants();
    const entries = await listAdminAudit({ tenantId: 'A' });
    expect(entries.map((e) => e.id)).toEqual(['a1']);
  });

  it('returns all rows when no tenantId is given (single-tenant backward compat)', async () => {
    seedTenants();
    const entries = await listAdminAudit({});
    expect(entries).toHaveLength(3);
  });

  /**
   * Fiação, não política: o escopo entregue ao serviço é o que o resolvedor
   * devolveu. Fica VERMELHO se a rota voltar a ler `req.user.tenantId` cru — que
   * é exatamente o bug que fazia o Admin Global não ver o audit log completo.
   */
  it('route passes the resolved scope to the service, not req.user.tenantId', async () => {
    seedTenants();
    mockUser = { id: 'admin1', tenantId: 'A' };
    mockResolvedScope = 'B';

    const res = await request(makeApp()).get('/api/admin/audit-logs');

    expect(res.status).toBe(200);
    expect(res.body.entries.map((e) => e.id)).toEqual(['b1']);
  });

  it('route scopes to the resolved tenant', async () => {
    seedTenants();
    mockUser = { id: 'admin1', tenantId: 'A' };
    mockResolvedScope = 'A';

    const res = await request(makeApp()).get('/api/admin/audit-logs');

    expect(res.status).toBe(200);
    expect(res.body.entries.map((e) => e.id)).toEqual(['a1']);
  });

  /** Escopo "todas as empresas" (Admin Global): resolvedor devolve undefined. */
  it('undefined scope means every company', async () => {
    seedTenants();
    mockUser = { id: 'admin-global', tenantId: 'A', crossTenantRead: true };
    mockResolvedScope = undefined;

    const res = await request(makeApp()).get('/api/admin/audit-logs');

    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(3);
  });

  /** O export não pode ser mais amplo que a listagem. */
  it('export uses the same resolved scope as the listing', async () => {
    seedTenants();
    mockUser = { id: 'admin1', tenantId: 'A' };
    mockResolvedScope = 'A';

    const res = await request(makeApp()).get('/api/admin/audit-logs/export');

    expect(res.status).toBe(200);
    expect(res.body.csv).toContain('A Admin');
    expect(res.body.csv).not.toContain('B Admin');
  });
});

describe('auditEntriesToCsv', () => {
  it('emits a header and quoted/escaped rows', async () => {
    seed();
    const entries = await listAdminAudit({ action: 'grant_assigned' });
    const csv = auditEntriesToCsv(entries);
    const [header, row] = csv.split('\n');
    expect(header).toBe(
      'id,timestamp,action,actorId,actorName,tenantId,targetPrincipalType,targetPrincipalId,targetName,capability,conversationId',
    );
    expect(row).toContain('"grant_assigned"');
    expect(row).toContain('"access:admin"');
  });

  it('escapes embedded double quotes', () => {
    const csv = auditEntriesToCsv([{ actorName: 'He said "hi"' }]);
    expect(csv.split('\n')[1]).toContain('"He said ""hi"""');
  });
});

describe('GET /api/admin/audit-logs', () => {
  it('returns entries', async () => {
    seed();
    const res = await request(makeApp()).get('/api/admin/audit-logs');
    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(3);
  });

  it('passes through filters', async () => {
    seed();
    const res = await request(makeApp()).get('/api/admin/audit-logs?action=conversation_viewed');
    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(1);
    expect(res.body.entries[0].action).toBe('conversation_viewed');
  });

  it('returns 403 without the capability', async () => {
    mockAllowCapability = false;
    const res = await request(makeApp()).get('/api/admin/audit-logs');
    expect(res.status).toBe(403);
  });
});

describe('GET /api/admin/audit-logs/export', () => {
  it('returns a CSV payload', async () => {
    seed();
    const res = await request(makeApp()).get('/api/admin/audit-logs/export');
    expect(res.status).toBe(200);
    expect(typeof res.body.csv).toBe('string');
    expect(res.body.csv.split('\n')[0]).toContain('id,timestamp,action');
  });
});
