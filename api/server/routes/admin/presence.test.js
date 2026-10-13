jest.mock('@librechat/data-schemas', () => ({
  /* Vem do módulo REAL de propósito. `resolveTenantScope` consulta a definição
   * canônica de admin global, e reimplementá-la aqui recriaria a divergência que
   * ela existe para acabar: o dublê diria "é global" onde o código de produção diz
   * "não é", e o teste passaria descrevendo um sistema que não existe. */
  isGlobalAdmin: jest.requireActual('@librechat/data-schemas').isGlobalAdmin,
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
  SystemCapabilities: { ACCESS_ADMIN: 'access:admin', READ_USAGE: 'read:usage' },
  isValidTenantId: (value) =>
    typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value),
  TENANT_ID_ERROR_MESSAGE: 'invalid tenantId',
}));

// `mockUser` é `let` (não `const`) para que cada teste reatribua o ator antes
// da requisição — o mesmo padrão usado em auditLogs.test.js.
let mockUser = { tenantId: null };
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));

const mockCountOnline = jest.fn();
const mockCountOnlineByTenant = jest.fn();
jest.mock('@librechat/api', () => ({
  countOnline: (...args) => mockCountOnline(...args),
  countOnlineByTenant: (...args) => mockCountOnlineByTenant(...args),
  // `getPresenceDeps` é a única fonte de `PresenceDeps` (finding: prefixo de
  // Redis duplicado) — as rotas não montam mais `{ client, keyPrefix }` à mão.
  getPresenceDeps: () => ({ client: null, keyPrefix: '' }),
}));

const mockDistinct = jest.fn();
jest.mock('~/db/models', () => ({
  User: { distinct: (...args) => mockDistinct(...args) },
}));

const express = require('express');
const request = require('supertest');
const { resolvePresenceScope } = require('./presence');

describe('resolvePresenceScope', () => {
  it('admin de empresa é pinado ao próprio tenant, ignorando a query', () => {
    const scope = resolvePresenceScope({ user: { tenantId: 'tnb' }, query: { tenantId: 'tna' } });
    expect(scope).toEqual({ tenantId: 'tnb', aggregate: false });
  });

  it('admin global sem query lê o consolidado', () => {
    const scope = resolvePresenceScope({ user: {}, query: {} });
    expect(scope).toEqual({ tenantId: null, aggregate: true });
  });

  it('admin global com query lê a empresa pedida', () => {
    const scope = resolvePresenceScope({ user: {}, query: { tenantId: 'tna' } });
    expect(scope).toEqual({ tenantId: 'tna', aggregate: false });
  });
});

/*
 * Testes de rota: exercitam `router.get('/', …)` de ponta a ponta via
 * supertest, não só o helper puro acima. Cobrem as 3 propriedades que
 * importam de verdade em produção — pinagem de tenant, `null` chegando
 * intacto ao JSON, e o balde `__none__` sobrevivendo à via consolidada —
 * porque um erro em qualquer uma delas seria invisível só olhando
 * `resolvePresenceScope` isolado.
 */
describe('GET /api/admin/presence', () => {
  let app;

  beforeEach(() => {
    mockUser = { tenantId: null };
    app = express();
    app.use('/api/admin/presence', require('./presence'));
  });

  it('pina o admin de empresa ao próprio tenant end-to-end, ignorando ?tenantId=', async () => {
    mockUser = { tenantId: 'tnb' };
    mockCountOnline.mockResolvedValue(7);

    const res = await request(app).get('/api/admin/presence').query({ tenantId: 'tna' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ online: 7 });
    // Prova que a query foi ignorada: countOnline precisa ter recebido 'tnb',
    // nunca 'tna'. Se a pinagem estivesse invertida, isto quebraria.
    expect(mockCountOnline).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: 'tnb' }),
    );
  });

  it('devolve null (Redis indisponível) sem virar 0 na resposta', async () => {
    mockUser = { tenantId: 'tnb' };
    mockCountOnline.mockResolvedValue(null);

    const res = await request(app).get('/api/admin/presence');

    expect(res.status).toBe(200);
    // Assert no corpo já parseado do JSON — se algo no caminho coagisse
    // null para 0, `toBeNull()` falharia aqui.
    expect(res.body.online).toBeNull();
    expect(res.body.online).not.toBe(0);
  });

  it('inclui o balde __none__ no consolidado do admin global', async () => {
    mockUser = {};
    // Sem `null` na lista devolvida pelo distinct — de propósito, para provar
    // que é o append explícito em presence.js que traz o balde "sem empresa",
    // e não um acaso do mock.
    mockDistinct.mockResolvedValue(['tna', 'tnb']);
    mockCountOnlineByTenant.mockResolvedValue({ tna: 2, tnb: 1, __none__: 3 });

    const res = await request(app).get('/api/admin/presence');

    expect(res.status).toBe(200);
    expect(res.body.byTenant).toHaveProperty('__none__', 3);
    expect(mockDistinct).toHaveBeenCalledWith('tenantId');
    const [, params] = mockCountOnlineByTenant.mock.calls[0];
    expect(params.tenantIds).toEqual(expect.arrayContaining(['tna', 'tnb', null]));
  });

  /**
   * Mesma política de `analytics.js` (aba irmã): um `?tenantId=` malformado
   * vira 400 antes de qualquer leitura no Redis. Sem isto,
   * `?tenantId=a&tenantId=b` chega como array (`['a', 'b']`), vira a chave
   * `…presence:a,b` no `presenceKey`, e a rota devolveria `{ online: 0 }` — um
   * zero confiante para uma empresa que nem existe.
   */
  it('rejeita ?tenantId= malformado com 400 sem consultar o Redis', async () => {
    mockUser = { tenantId: null };

    const res = await request(app).get('/api/admin/presence').query({ tenantId: 'Empresa A!' });

    expect(res.status).toBe(400);
    expect(mockCountOnline).not.toHaveBeenCalled();
    expect(mockCountOnlineByTenant).not.toHaveBeenCalled();
  });

  /**
   * `?tenantId=a&tenantId=b` chega em `req.query.tenantId` como array, não
   * string — mesmo comportamento de `analytics.js`. Nem `validateTenantIdQuery`
   * nem `resolvePresenceScope` tratam array como slug válido, então cai no
   * consolidado (`aggregate: true`), nunca vira a chave de Redis
   * `…presence:a,b` que devolveria um `{ online: 0 }` para uma empresa
   * inexistente.
   */
  it('trata ?tenantId= repetido (array) como ausente — nunca vira chave crua no Redis', async () => {
    mockUser = { tenantId: null };
    mockDistinct.mockResolvedValue([]);
    mockCountOnlineByTenant.mockResolvedValue({ __none__: 0 });

    const res = await request(app).get('/api/admin/presence?tenantId=a&tenantId=b');

    expect(res.status).toBe(200);
    expect(mockCountOnline).not.toHaveBeenCalled();
    expect(mockCountOnlineByTenant).toHaveBeenCalled();
  });
});
