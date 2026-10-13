// Pin the legacy USD->BRL rate so BRL tests never make a real network fetch.
process.env.USD_BRL_RATE = '5';
// Pin the analytics time zone to UTC in this file. These tests are about pipeline
// shape, currency and tenant scoping — not about where a day starts — and their
// fixtures key buckets by UTC date. Without pinning, they would silently depend on
// the machine's relation to the default zone (America/Sao_Paulo). The zone itself
// is covered by `GET /timeline & /spend-timeline analytics time zone` below and by
// `server/utils/analyticsWindow.spec.js`.
process.env.ANALYTICS_TIMEZONE = 'UTC';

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
  SystemCapabilities: {
    ACCESS_ADMIN: 'access:admin',
    READ_USAGE: 'read:usage',
  },
  isValidTenantId: (value) =>
    typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value),
  TENANT_ID_ERROR_MESSAGE: 'invalid tenantId',
  /* A cascata de empresa (`~/server/utils/tenantResolution`) lê os sem-empresa
   * fora do contexto de isolamento, e as leituras de uso/custo no caminho com
   * empresa também. O contexto é transparente aqui — o que estes testes afirmam
   * é o FILTRO que chega ao Mongo e QUAIS leituras pediram a escapada. */
  runAsSystem: jest.fn((fn) => fn()),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

jest.mock('@librechat/api', () => ({
  NO_TENANT_BUCKET: '__none__',
  /* `getKnownTenantIds` e `resolveTenant`/`parseTenantGroupMap` são os REAIS: a
   * correção de `/tenants` consiste em trocar o campo cru por essa leitura de
   * configuração, e a da cascata consiste em usar a MESMA ordem de resolução do
   * backfill e do SCIM — um dublê provaria só que a rota chama alguma função.
   * Todas são puras (leem env / objetos em memória, sem I/O). */
  getKnownTenantIds: jest.requireActual('@librechat/api').getKnownTenantIds,
  resolveTenant: jest.requireActual('@librechat/api').resolveTenant,
  parseTenantGroupMap: jest.requireActual('@librechat/api').parseTenantGroupMap,
}));

let mockUser = { id: 'admin1' };
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));

// App config carries the admin-managed costTracking override (DB layer).
let mockAppConfig = {};
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(() => Promise.resolve(mockAppConfig)),
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (req, _res, next) => next(),
}));

const mockUserCount = jest.fn();
const mockUserFind = jest.fn();
const mockTxAggregate = jest.fn();
const mockTxDistinct = jest.fn();
const mockBalanceFind = jest.fn();

/* `~/db/models` é a porta que a cascata de empresa usa (`tenantResolution.js`),
 * separada de `mongoose.models` só no teste — em produção são o mesmo modelo.
 * Mockado aqui porque carregar o módulo real chamaria `createModels`, que o mock
 * de `@librechat/data-schemas` acima não expõe. */
const mockCascadeUserFind = jest.fn();
const mockCascadeGroupFind = jest.fn();
jest.mock('~/db/models', () => ({
  User: { find: (...a) => mockCascadeUserFind(...a) },
  Group: { find: (...a) => mockCascadeGroupFind(...a) },
}));

jest.mock('mongoose', () => {
  function ObjectId(value) {
    this.value = value;
  }
  ObjectId.isValid = (v) => /^[a-f0-9]{24}$/.test(v);
  /* Um ObjectId real serializa para o hex; sem isto `String(match.user)` daria
   * "[object Object]" e uma asserção sobre o id viraria comparação de lixo. */
  ObjectId.prototype.toString = function () {
    return this.value;
  };
  return {
    Types: { ObjectId },
    models: {
      User: {
        countDocuments: (...a) => mockUserCount(...a),
        find: (...a) => mockUserFind(...a),
      },
      Transaction: {
        aggregate: (...a) => mockTxAggregate(...a),
        distinct: (...a) => mockTxDistinct(...a),
      },
      Balance: { find: (...a) => mockBalanceFind(...a) },
    },
  };
});

const { runAsSystem } = require('@librechat/data-schemas');
const router = require('./analytics');

function makeApp() {
  const app = express();
  app.use('/api/admin/analytics', router);
  return app;
}

const leanOf = (result) => ({ lean: () => Promise.resolve(result) });

/**
 * `_id` com `.equals`, que é o que `buildUserScopeFilter` chama ao cruzar o
 * escopo de empresa com `?userId=`. O `ObjectId` do mock de mongoose é só um
 * invólucro de `value`, então a comparação é feita por esse campo.
 */
const oid = (hex) => ({
  value: hex,
  equals: (other) => String(other?.value ?? other) === hex,
  toString: () => hex,
});

const userDoc = (over = {}) => ({
  _id: oid(over.id ?? 'id-x'),
  name: over.name ?? 'Pessoa',
  email: over.email ?? 'pessoa@empresa-a.test',
  role: over.role ?? 'USER',
  provider: 'openid',
  tenantId: over.tenantId ?? null,
  createdAt: over.createdAt ?? new Date('2025-01-01'),
  ...(over.idOnTheSource ? { idOnTheSource: over.idOnTheSource } : {}),
});

/**
 * Semeia a cascata de empresa: quem tem `tenantId` carimbado, quem não tem
 * nenhum, e os grupos. As duas leituras de `User` são separadas pelo filtro
 * (`tenantId: null` é a dos sem-empresa), igual em produção.
 */
function seedCascade({ stamped = [], unstamped = [], groups = [] } = {}) {
  mockCascadeUserFind.mockImplementation((filter) =>
    leanOf(
      filter?.tenantId === null
        ? unstamped
        : stamped.filter((u) => u.tenantId === filter?.tenantId),
    ),
  );
  mockCascadeGroupFind.mockReturnValue(leanOf(groups));
}

/** Estágios de um pipeline de agregação, por conveniência das asserções. */
const groupOf = (pipeline) => pipeline.find((stage) => stage.$group)?.$group;
const matchOf = (pipeline) => pipeline[0]?.$match ?? {};
const sameShape = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* As quebras por empresa (visão padrão do admin global) agora são DUAS leituras
 * por relatório: as transações carimbadas e as sem carimbo. A forma do
 * `$match.tenantId` é o que as identifica sem ambiguidade. */
const isStampedBreakdown = (pipeline) =>
  sameShape(matchOf(pipeline).tenantId, { $nin: [null, ''] });
const isUnstampedBreakdown = (pipeline) =>
  sameShape(matchOf(pipeline).tenantId, { $in: [null, ''] });
const isTenantBreakdownPipeline = (pipeline) =>
  isStampedBreakdown(pipeline) || isUnstampedBreakdown(pipeline);

/**
 * Ids da empresa dentro de um filtro — serve tanto para o filtro de PESSOAS
 * (`{ user: { $in } }`) quanto para o de CUSTO (`$or` com o degrau sem carimbo).
 */
const idsInScope = (filter) => {
  if (filter?.user?.$in) {
    return filter.user.$in.map((id) => String(id));
  }
  const branch = (filter?.$or ?? []).find((option) => option.user?.$in);
  return (branch?.user?.$in ?? []).map((id) => String(id));
};

/** Empresa cujo carimbo próprio o filtro de custo aceita (o degrau da órfã). */
const stampedCompanyOf = (filter) =>
  (filter?.$or ?? []).find((option) => typeof option.tenantId === 'string')?.tenantId;

beforeEach(() => {
  mockUser = { id: 'admin1' };
  mockAppConfig = {};
  delete process.env.COST_CURRENCY;
  delete process.env.COST_USD_RATE;
  mockUserCount.mockReset().mockResolvedValue(0);
  mockUserFind.mockReset().mockReturnValue(leanOf([]));
  mockTxAggregate.mockReset().mockResolvedValue([]);
  mockTxDistinct.mockReset().mockResolvedValue([]);
  mockBalanceFind.mockReset().mockReturnValue(leanOf([]));
  mockCascadeUserFind.mockReset();
  mockCascadeGroupFind.mockReset();
  seedCascade();
  delete process.env.TENANT_DOMAIN_MAP;
  delete process.env.TENANT_GROUP_MAP;
});

afterEach(() => {
  delete process.env.TENANT_DOMAIN_MAP;
  delete process.env.TENANT_GROUP_MAP;
});

/**
 * Escopo por empresa nos 4 endpoints de uso/custo.
 *
 * A empresa deixou de ser filtrada pelo campo `tenantId` do próprio documento de
 * `Transaction`/`Balance`/`User` e passou a ser o CONJUNTO DE DONOS resolvido
 * pela cascata (`tenantId` gravado → domínio de e-mail → grupo), filtrado por
 * `user: { $in: ids }` — mesma técnica que `budget.js` (`GET /usage`) já usa.
 *
 * Motivo, achado ao vivo em 2026-09-18: `tenantId` só é carimbado quando havia
 * contexto de empresa no momento da escrita, então uma transação de quem foi
 * provisionado por SCIM e nunca logou nasce SEM `tenantId`. A tela de Usuários
 * mostrava 2 pessoas em `testco` e Análises mostrava "Total de Usuários: 0" — a
 * mesma empresa, o mesmo banco, dois números.
 *
 * Critério de aceite: estes testes têm que ficar VERMELHOS se qualquer um dos 4
 * endpoints voltar a filtrar `tenantId` cru.
 */
describe('GET /overview — escopo por empresa pela cascata', () => {
  /**
   * Admin global PINADO numa empresa (`tenantId` + `crossTenantRead`) num endpoint
   * que passa por `resolveTenantScope`.
   *
   * O unitário de `resolveTenantScope` cobre a função; isto cobre o CONSUMIDOR, que
   * é onde o efeito aparece: se a exceção do `crossTenantRead` se perder, este ator
   * volta a ser pinado em `A`, a tela mostra um número menor e plausível, e não há
   * erro em lugar nenhum. Sem este teste, nenhum dos endpoints de Análises exercia
   * esse ator.
   */
  it('admin global com crossTenantRead não é pinado: sem parâmetro, roda sem filtro de empresa', async () => {
    mockUser = { id: 'admin1', tenantId: 'A', crossTenantRead: true };
    seedCascade({ stamped: [userDoc({ id: 'u-ana', tenantId: 'A' })] });

    const res = await request(makeApp()).get('/api/admin/analytics/overview');
    expect(res.status).toBe(200);

    /* Sem empresa em escopo, `resolveCompanyScope` devolve `null` e nenhum filtro
     * por dono entra — é o caminho em que as quebras `byTenant` rodam. Um ator
     * pinado produziria `{ user: { $in: [u-ana] } }` aqui. */
    for (const call of mockTxAggregate.mock.calls) {
      if (isTenantBreakdownPipeline(call[0])) {
        continue;
      }
      expect(idsInScope(matchOf(call[0]))).toEqual([]);
      expect(stampedCompanyOf(matchOf(call[0]))).toBeUndefined();
    }
    for (const call of mockTxDistinct.mock.calls) {
      expect(idsInScope(call[1])).toEqual([]);
    }
    // A visão de admin global existe: as quebras por empresa foram pedidas.
    expect(mockTxAggregate.mock.calls.some((call) => isTenantBreakdownPipeline(call[0]))).toBe(
      true,
    );
  });

  it('filtra transações pelos DONOS da empresa, e ainda aceita a órfã carimbada', async () => {
    mockUser = { id: 'admin1', tenantId: 'A' };
    seedCascade({ stamped: [userDoc({ id: 'u-ana', tenantId: 'A' })] });

    const res = await request(makeApp()).get('/api/admin/analytics/overview');
    expect(res.status).toBe(200);

    for (const call of mockTxAggregate.mock.calls) {
      if (isTenantBreakdownPipeline(call[0])) {
        continue;
      }
      const match = call[0][0].$match;
      // Nada de `tenantId` solto no topo: o campo cru não decide mais sozinho.
      expect(match).not.toHaveProperty('tenantId');
      expect(idsInScope(match)).toEqual(['u-ana']);
      // Degrau da órfã: gasto carimbado da empresa cujo dono foi apagado.
      expect(stampedCompanyOf(match)).toBe('A');
    }
    // "Usuários ativos" conta só quem existe — sem o degrau da órfã, senão
    // passaria de `totalUsers` na mesma tela.
    for (const call of mockTxDistinct.mock.calls) {
      expect(call[1]).not.toHaveProperty('tenantId');
      expect(call[1]).not.toHaveProperty('$or');
      expect(idsInScope(call[1])).toEqual(['u-ana']);
    }
  });

  it('conta usuário resolvido só por domínio de e-mail, que o campo cru perdia', async () => {
    mockUser = { id: 'admin1', tenantId: 'testco' };
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'testco.test': 'testco' });
    seedCascade({
      stamped: [userDoc({ id: 'u-carimbado', tenantId: 'testco' })],
      // Sem `tenantId` no documento: só o domínio do e-mail diz a empresa.
      unstamped: [userDoc({ id: 'u-dominio', email: 'bruno@testco.test' })],
    });

    const res = await request(makeApp()).get('/api/admin/analytics/overview');

    expect(res.status).toBe(200);
    // Era exatamente aqui que a tela dizia 0 numa empresa com gente dentro.
    expect(res.body.totalUsers).toBe(2);
    const scoped = mockTxDistinct.mock.calls.map((c) => idsInScope(c[1]));
    for (const ids of scoped) {
      expect(ids.sort()).toEqual(['u-carimbado', 'u-dominio']);
    }
  });

  it('conta usuário resolvido só por grupo (SCIM que nunca logou)', async () => {
    mockUser = { id: 'admin1', tenantId: 'testco' };
    process.env.TENANT_GROUP_MAP = JSON.stringify({ All_Users_TestCo: 'testco' });
    seedCascade({
      unstamped: [userDoc({ id: 'u-grupo', email: 'ana@dominio-nao-mapeado.test' })],
      groups: [{ name: 'All_Users_TestCo', memberIds: ['u-grupo'] }],
    });

    const res = await request(makeApp()).get('/api/admin/analytics/overview');

    expect(res.status).toBe(200);
    expect(res.body.totalUsers).toBe(1);
    expect(idsInScope(mockTxDistinct.mock.calls[0][1])).toEqual(['u-grupo']);
  });

  it('conta admins e cadastros recentes dentro do escopo, sem countDocuments', async () => {
    mockUser = { id: 'admin1', tenantId: 'A' };
    seedCascade({
      stamped: [
        userDoc({ id: 'u-admin', tenantId: 'A', role: 'ADMIN', createdAt: new Date() }),
        userDoc({ id: 'u-antigo', tenantId: 'A', createdAt: new Date('2020-01-01') }),
      ],
    });

    const res = await request(makeApp()).get('/api/admin/analytics/overview');

    expect(res.status).toBe(200);
    expect(res.body.totalUsers).toBe(2);
    expect(res.body.totalAdmins).toBe(1);
    expect(res.body.recentSignups).toBe(1);
    // Derivado do conjunto já resolvido — três consultas a menos, e por `tenantId`
    // cru elas dariam o número errado de qualquer forma.
    expect(mockUserCount).not.toHaveBeenCalled();
  });

  it('ISOLAMENTO: quem resolve para outra empresa não entra no escopo', async () => {
    mockUser = { id: 'admin1' };
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({
      'empresa-a.test': 'empresa-a',
      'empresa-b.test': 'empresa-b',
    });
    seedCascade({
      stamped: [
        userDoc({ id: 'u-a', tenantId: 'empresa-a' }),
        userDoc({ id: 'u-b', tenantId: 'empresa-b' }),
      ],
      unstamped: [
        userDoc({ id: 'u-b-dominio', email: 'carla@empresa-b.test' }),
        userDoc({ id: 'u-a-dominio', email: 'ana@empresa-a.test' }),
      ],
    });

    const res = await request(makeApp()).get('/api/admin/analytics/overview?tenantId=empresa-a');

    expect(res.status).toBe(200);
    for (const call of mockTxDistinct.mock.calls) {
      const ids = idsInScope(call[1]);
      expect(ids).not.toContain('u-b');
      expect(ids).not.toContain('u-b-dominio');
      expect(ids.sort()).toEqual(['u-a', 'u-a-dominio']);
    }
  });

  it('cruza empresa e ?userId= por interseção, sem um apagar o outro', async () => {
    mockUser = { id: 'admin1', tenantId: 'A' };
    const target = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    seedCascade({
      stamped: [userDoc({ id: target, tenantId: 'A' }), userDoc({ id: 'u-outro', tenantId: 'A' })],
    });

    const res = await request(makeApp()).get(`/api/admin/analytics/overview?userId=${target}`);

    expect(res.status).toBe(200);
    for (const call of mockTxDistinct.mock.calls) {
      // O drill-down continua valendo: uma pessoa, não a empresa inteira.
      expect(String(call[1].user)).toBe(target);
      expect(call[1].user.$in).toBeUndefined();
    }
  });

  it('?userId= de fora da empresa não casa nada, em vez de escapar do escopo', async () => {
    mockUser = { id: 'admin1', tenantId: 'A' };
    const outsider = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    seedCascade({ stamped: [userDoc({ id: 'u-ana', tenantId: 'A' })] });

    const res = await request(makeApp()).get(`/api/admin/analytics/overview?userId=${outsider}`);

    expect(res.status).toBe(200);
    for (const call of mockTxDistinct.mock.calls) {
      expect(call[1].user).toEqual({ $in: [] });
    }
  });

  it('applies no tenant filter for a single-tenant admin (undefined tenantId)', async () => {
    mockUser = { id: 'admin1' };

    const res = await request(makeApp()).get('/api/admin/analytics/overview');

    expect(res.status).toBe(200);
    for (const call of mockUserCount.mock.calls) {
      expect(call[0]).not.toHaveProperty('tenantId');
    }
    for (const call of mockTxAggregate.mock.calls) {
      if (isTenantBreakdownPipeline(call[0])) {
        continue;
      }
      expect(call[0][0].$match).not.toHaveProperty('tenantId');
      expect(call[0][0].$match).not.toHaveProperty('user');
      expect(call[0][0].$match).not.toHaveProperty('$or');
    }
    for (const call of mockTxDistinct.mock.calls) {
      expect(call[1]).not.toHaveProperty('tenantId');
      expect(call[1]).not.toHaveProperty('user');
    }
    // Sem empresa em escopo a cascata nem é montada — o caminho padrão do admin
    // global (onde os `byTenant` rodam) não paga por ela.
    expect(mockCascadeGroupFind).not.toHaveBeenCalled();
    expect(mockUserCount).toHaveBeenCalled();
    // E nenhuma leitura pede contexto de sistema: sem `$in` que substitua o
    // plugin de isolamento, o comportamento tem que seguir o de hoje.
    expect(runAsSystem).not.toHaveBeenCalled();
  });

  it('lê uso/custo fora do contexto de isolamento quando há empresa em escopo', async () => {
    /* `Transaction` aplica `applyTenantIsolation`, que tem `pre('aggregate')`:
     * dentro do contexto de um admin FIXADO numa empresa o plugin injetaria
     * `tenantId` e o ANDaria com o `$in` novo — e a transação sem empresa
     * carimbada, exatamente a que a cascata existe para trazer, continuaria
     * fora. O plugin também NÃO tem `pre('distinct')`, então sem a escapada
     * `activeUsersInPeriod` e `totalPromptTokens` contariam populações
     * diferentes na MESMA resposta. */
    mockUser = { id: 'admin1', tenantId: 'A' };
    seedCascade({ stamped: [userDoc({ id: 'u-ana', tenantId: 'A' })] });

    const res = await request(makeApp()).get('/api/admin/analytics/overview');

    expect(res.status).toBe(200);
    // 5 leituras de uso (2 aggregates de token, 2 distinct, 1 topModels) + as 2
    // escapadas internas da cascata (sem-empresa e grupos).
    expect(runAsSystem.mock.calls.length).toBeGreaterThanOrEqual(5);
  });

  it('empresa sem nenhum usuário resolvido não puxa gasto de outra empresa', async () => {
    /* `[]` precisa virar `{ $in: [] }` no degrau dos donos. Um `if (ids?.length)`
     * no lugar de `if (ids)` transformaria empresa vazia em filtro ausente —
     * leitura da plataforma inteira, com a suíte verde. O degrau da órfã segue
     * valendo: gasto carimbado para a empresa continua sendo dela. */
    mockUser = { id: 'admin1' };
    seedCascade({ stamped: [userDoc({ id: 'u-b', tenantId: 'empresa-b' })] });

    const res = await request(makeApp()).get('/api/admin/analytics/overview?tenantId=empresa-a');

    expect(res.status).toBe(200);
    expect(res.body.totalUsers).toBe(0);
    for (const call of mockTxDistinct.mock.calls) {
      expect(call[1].user).toEqual({ $in: [] });
    }
    for (const call of mockTxAggregate.mock.calls) {
      if (isTenantBreakdownPipeline(call[0])) {
        continue;
      }
      const match = call[0][0].$match;
      expect(idsInScope(match)).toEqual([]);
      expect(stampedCompanyOf(match)).toBe('empresa-a');
      // E nunca a empresa-b, por nenhum dos dois degraus.
      expect(JSON.stringify(match)).not.toContain('empresa-b');
    }
  });
});

describe('GET /users — escopo por empresa pela cascata', () => {
  it('filtra Transaction e Balance pelos donos, e reusa a lista já resolvida', async () => {
    mockUser = { id: 'admin1', tenantId: 'A' };
    seedCascade({ stamped: [userDoc({ id: 'u-ana', tenantId: 'A', name: 'Ana' })] });

    const res = await request(makeApp()).get('/api/admin/analytics/users');

    expect(res.status).toBe(200);
    expect(mockTxAggregate.mock.calls[0][0][0].$match).not.toHaveProperty('tenantId');
    expect(idsInScope(mockTxAggregate.mock.calls[0][0][0].$match)).toEqual(['u-ana']);
    expect(mockBalanceFind.mock.calls[0][0]).not.toHaveProperty('tenantId');
    expect(idsInScope(mockBalanceFind.mock.calls[0][0])).toEqual(['u-ana']);
    // A lista veio da cascata; reconsultar `User` aqui devolveria menos gente do
    // que as transações que acabamos de somar.
    expect(mockUserFind).not.toHaveBeenCalled();
    expect(res.body.users.map((u) => u.name)).toEqual(['Ana']);
  });

  it('inclui na tabela quem só o grupo resolve', async () => {
    mockUser = { id: 'admin1', tenantId: 'testco' };
    process.env.TENANT_GROUP_MAP = JSON.stringify({ All_Users_TestCo: 'testco' });
    seedCascade({
      unstamped: [
        userDoc({
          id: 'u-grupo',
          name: 'Bruno',
          email: 'bruno@nao-mapeado.test',
          idOnTheSource: 'entra-bruno',
        }),
      ],
      groups: [{ name: 'All_Users_TestCo', memberIds: ['entra-bruno'] }],
    });

    const res = await request(makeApp()).get('/api/admin/analytics/users');

    expect(res.status).toBe(200);
    expect(res.body.users.map((u) => u.name)).toEqual(['Bruno']);
    // A lista agora vem da cascata, cuja projeção carrega `idOnTheSource` para
    // casar grupo. Ele é insumo de resolução e não pode sair na resposta.
    expect(res.body.users[0]).not.toHaveProperty('idOnTheSource');
  });

  it('leaves queries global for a single-tenant admin', async () => {
    mockUser = { id: 'admin1' };
    const res = await request(makeApp()).get('/api/admin/analytics/users');
    expect(res.status).toBe(200);
    expect(mockTxAggregate.mock.calls[0][0][0].$match).not.toHaveProperty('tenantId');
    expect(mockTxAggregate.mock.calls[0][0][0].$match).not.toHaveProperty('user');
    expect(mockUserFind.mock.calls[0][0]).not.toHaveProperty('tenantId');
    expect(mockBalanceFind.mock.calls[0][0]).not.toHaveProperty('tenantId');
    expect(mockBalanceFind.mock.calls[0][0]).not.toHaveProperty('user');
  });
});

describe('GET /timeline & /spend-timeline — escopo por empresa pela cascata', () => {
  it.each([['timeline'], ['spend-timeline']])(
    'filtra %s pelos donos da empresa, incluindo quem só o grupo resolve',
    async (path) => {
      mockUser = { id: 'admin1', tenantId: 'testco' };
      process.env.TENANT_GROUP_MAP = JSON.stringify({ All_Users_TestCo: 'testco' });
      seedCascade({
        stamped: [userDoc({ id: 'u-carimbado', tenantId: 'testco' })],
        unstamped: [userDoc({ id: 'u-grupo', email: 'ana@nao-mapeado.test' })],
        groups: [{ name: 'All_Users_TestCo', memberIds: ['u-grupo'] }],
      });

      const res = await request(makeApp()).get(`/api/admin/analytics/${path}`);

      expect(res.status).toBe(200);
      const match = mockTxAggregate.mock.calls[0][0][0].$match;
      expect(match).not.toHaveProperty('tenantId');
      expect(idsInScope(match).sort()).toEqual(['u-carimbado', 'u-grupo']);
    },
  );

  it.each([['timeline'], ['spend-timeline']])(
    'ISOLAMENTO: %s com ?tenantId=empresa-a não alcança empresa-b',
    async (path) => {
      mockUser = { id: 'admin1' };
      process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'empresa-b.test': 'empresa-b' });
      seedCascade({
        stamped: [
          userDoc({ id: 'u-a', tenantId: 'empresa-a' }),
          userDoc({ id: 'u-b', tenantId: 'empresa-b' }),
        ],
        unstamped: [userDoc({ id: 'u-b-dominio', email: 'carla@empresa-b.test' })],
      });

      const res = await request(makeApp()).get(`/api/admin/analytics/${path}?tenantId=empresa-a`);

      expect(res.status).toBe(200);
      const ids = idsInScope(mockTxAggregate.mock.calls[0][0][0].$match);
      expect(ids).toEqual(['u-a']);
    },
  );

  it('spend-timeline cruza empresa e ?userId= por interseção', async () => {
    mockUser = { id: 'admin1', tenantId: 'A' };
    const target = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    seedCascade({
      stamped: [userDoc({ id: target, tenantId: 'A' }), userDoc({ id: 'u-outro', tenantId: 'A' })],
    });

    const res = await request(makeApp()).get(
      `/api/admin/analytics/spend-timeline?userId=${target}`,
    );

    expect(res.status).toBe(200);
    const match = mockTxAggregate.mock.calls[0][0][0].$match;
    expect(String(match.user)).toBe(target);
    expect(match.user.$in).toBeUndefined();
  });
});

describe('GET /overview and /spend-timeline tenant breakdown', () => {
  it('atribui gasto sem carimbo à empresa do dono, não ao balde __none__', async () => {
    /* A visão padrão do admin global antes jogava TODO o gasto sem carimbo em
     * `__none__`. O total global fechava, mas a atribuição por empresa estava
     * errada — e essa mesma empresa, vista com filtro, mostrava outro número.
     * Agora: carimbo próprio vence; sem carimbo, a empresa do dono pela cascata. */
    mockUser = { id: 'admin1' };
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'tenant-a.test': 'tenant-a' });
    seedCascade({
      // Só os donos de transação SEM carimbo precisam ser resolvidos.
      unstamped: [
        userDoc({ id: 'u-sem-carimbo', email: 'ana@tenant-a.test' }),
        userDoc({ id: 'u-sem-empresa', email: 'orfa@nao-mapeado.test' }),
      ],
    });
    mockCascadeUserFind.mockImplementation((filter) =>
      leanOf(
        filter?._id?.$in
          ? [
              userDoc({ id: 'u-sem-carimbo', email: 'ana@tenant-a.test' }),
              userDoc({ id: 'u-sem-empresa', email: 'orfa@nao-mapeado.test' }),
            ].filter((u) => filter._id.$in.some((id) => String(id) === String(u._id)))
          : [],
      ),
    );
    mockTxAggregate.mockImplementation((pipeline) => {
      if (isStampedBreakdown(pipeline)) {
        return Promise.resolve([
          {
            _id: 'tenant-a',
            activeUserIds: ['u-carimbado'],
            totalPromptTokens: 100,
            totalCompletionTokens: 40,
          },
        ]);
      }
      if (isUnstampedBreakdown(pipeline)) {
        return Promise.resolve([
          { _id: 'u-sem-carimbo', totalPromptTokens: 25, totalCompletionTokens: 10 },
          { _id: 'u-sem-empresa', totalPromptTokens: 999, totalCompletionTokens: 999 },
        ]);
      }
      return Promise.resolve([]);
    });

    const res = await request(makeApp()).get('/api/admin/analytics/overview');

    expect(res.status).toBe(200);
    expect(res.body.byTenant).toEqual([
      // O gasto sem carimbo de quem resolve para nenhuma empresa segue na
      // sentinela, para a soma dos baldes continuar igual ao total global.
      { tenantId: '__none__', activeUsers: 1, totalPromptTokens: 999, totalCompletionTokens: 999 },
      // 100 + 25 carimbado + resolvido por domínio, e 2 usuários ativos distintos.
      { tenantId: 'tenant-a', activeUsers: 2, totalPromptTokens: 125, totalCompletionTokens: 50 },
    ]);
  });

  it('não conta o mesmo usuário ativo duas vezes na mesma empresa', async () => {
    mockUser = { id: 'admin1' };
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'tenant-a.test': 'tenant-a' });
    const dono = userDoc({ id: 'u-ambos', email: 'ana@tenant-a.test' });
    mockCascadeUserFind.mockImplementation((filter) => leanOf(filter?._id?.$in ? [dono] : []));
    mockTxAggregate.mockImplementation((pipeline) => {
      if (isStampedBreakdown(pipeline)) {
        // O mesmo dono aparece carimbado…
        return Promise.resolve([
          {
            _id: 'tenant-a',
            activeUserIds: ['u-ambos'],
            totalPromptTokens: 10,
            totalCompletionTokens: 0,
          },
        ]);
      }
      if (isUnstampedBreakdown(pipeline)) {
        // …e sem carimbo, na mesma janela.
        return Promise.resolve([
          { _id: 'u-ambos', totalPromptTokens: 5, totalCompletionTokens: 0 },
        ]);
      }
      return Promise.resolve([]);
    });

    const res = await request(makeApp()).get('/api/admin/analytics/overview');

    expect(res.status).toBe(200);
    // Somar contagens em vez de unir conjuntos daria 2 aqui.
    expect(res.body.byTenant).toEqual([
      { tenantId: 'tenant-a', activeUsers: 1, totalPromptTokens: 15, totalCompletionTokens: 0 },
    ]);
  });

  it('gasto de usuário APAGADO continua na empresa do carimbo', async () => {
    /* Nada no produto apaga `Transaction`. Sem o degrau do carimbo esse gasto
     * sairia do total da empresa e ficaria só no global — a soma das empresas
     * deixaria de fechar com a fatura do provedor. */
    mockUser = { id: 'admin1' };
    // O dono não existe mais: a leitura de usuários não o encontra.
    mockCascadeUserFind.mockImplementation(() => leanOf([]));
    mockTxAggregate.mockImplementation((pipeline) => {
      if (isStampedBreakdown(pipeline)) {
        return Promise.resolve([
          {
            _id: 'tenant-a',
            activeUserIds: ['u-apagado'],
            totalPromptTokens: 70,
            totalCompletionTokens: 30,
          },
        ]);
      }
      return Promise.resolve([]);
    });

    const res = await request(makeApp()).get('/api/admin/analytics/overview');

    expect(res.status).toBe(200);
    expect(res.body.byTenant).toEqual([
      { tenantId: 'tenant-a', activeUsers: 1, totalPromptTokens: 70, totalCompletionTokens: 30 },
    ]);
  });

  it('lê a quebra na MESMA janela dos totais', async () => {
    mockUser = { id: 'admin1' };

    await request(makeApp()).get('/api/admin/analytics/overview');

    const breakdowns = mockTxAggregate.mock.calls.filter(([pipeline]) =>
      isTenantBreakdownPipeline(pipeline),
    );
    expect(breakdowns).toHaveLength(2);
    for (const [pipeline] of breakdowns) {
      expect(matchOf(pipeline)).toEqual(
        expect.objectContaining({ createdAt: { $gte: expect.any(Date) } }),
      );
    }
    expect(groupOf(breakdowns.find(([p]) => isStampedBreakdown(p))[0])).toMatchObject({
      _id: '$tenantId',
      activeUserIds: { $addToSet: '$user' },
    });
    expect(groupOf(breakdowns.find(([p]) => isUnstampedBreakdown(p))[0])).toMatchObject({
      _id: '$user',
    });
  });

  it('returns the global spend breakdown in the configured currency for three tenants', async () => {
    mockUser = { id: 'admin1' };
    mockAppConfig = { costTracking: { currency: 'BRL', usdRate: 5 } };
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'tenant-c.test': 'tenant-c' });
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const outsideMaterializedSlots = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const dono = userDoc({ id: 'u-sem-carimbo', email: 'ana@tenant-c.test' });
    mockCascadeUserFind.mockImplementation((filter) => leanOf(filter?._id?.$in ? [dono] : []));
    mockTxAggregate.mockImplementation((pipeline) => {
      if (isStampedBreakdown(pipeline)) {
        return Promise.resolve([
          { _id: { tenantId: 'tenant-a', bucket: today }, tokenValue: 1_000_000 },
          { _id: { tenantId: 'tenant-a', bucket: yesterday }, tokenValue: 500_000 },
          { _id: { tenantId: 'tenant-b', bucket: today }, tokenValue: 2_000_000 },
          // Fora dos baldes materializados: tem que ser descartado.
          {
            _id: { tenantId: 'tenant-a', bucket: outsideMaterializedSlots },
            tokenValue: 99_000_000,
          },
        ]);
      }
      if (isUnstampedBreakdown(pipeline)) {
        return Promise.resolve([
          { _id: { ownerId: 'u-sem-carimbo', bucket: today }, tokenValue: 250_000 },
          { _id: { ownerId: 'u-inexistente', bucket: today }, tokenValue: 99_000_000 },
        ]);
      }
      return Promise.resolve([
        { _id: yesterday, tokenValue: 500_000 },
        { _id: today, tokenValue: 102_250_000 },
      ]);
    });

    const res = await request(makeApp()).get('/api/admin/analytics/spend-timeline');

    expect(res.status).toBe(200);
    expect(res.body.byTenant).toEqual([
      { tenantId: '__none__', totalCost: 495 },
      { tenantId: 'tenant-a', totalCost: 7.5 },
      { tenantId: 'tenant-b', totalCost: 10 },
      // Resolvido por domínio: antes cairia em `__none__`.
      { tenantId: 'tenant-c', totalCost: 1.25 },
    ]);
    // A soma das empresas fecha com o total do endpoint — é isso que permite
    // conferir o número com a fatura do provedor.
    expect(res.body.byTenant.reduce((sum, tenant) => sum + tenant.totalCost, 0)).toBeCloseTo(
      res.body.totalCost,
      10,
    );

    const breakdowns = mockTxAggregate.mock.calls.filter(([pipeline]) =>
      isTenantBreakdownPipeline(pipeline),
    );
    expect(breakdowns).toHaveLength(2);
    for (const [pipeline] of breakdowns) {
      // A quebra tem que ler a MESMA janela limitada que `totalCost`.
      const { $gte, $lt } = matchOf(pipeline).createdAt;
      expect($gte.getTime()).toBeLessThan($lt.getTime());
      // O fuso configurado tem que chegar ao Mongo: se a chave em JS e o fuso do
      // `$dateToString` discordarem, todo balde lê vazio, sem erro.
      expect(groupOf(pipeline)._id.bucket).toEqual({
        $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' },
      });
      expect(groupOf(pipeline).tokenValue).toEqual({ $sum: router.realCostCreditsExpr() });
    }
    // Carimbada agrupa pelo carimbo; sem carimbo agrupa pelo dono.
    expect(groupOf(breakdowns.find(([p]) => isStampedBreakdown(p))[0])._id.tenantId).toBe(
      '$tenantId',
    );
    expect(groupOf(breakdowns.find(([p]) => isUnstampedBreakdown(p))[0])._id.ownerId).toBe('$user');
  });

  it('omits both breakdowns for a tenant-scoped actor', async () => {
    mockUser = { id: 'admin1', tenantId: 'tenant-a' };

    const overview = await request(makeApp()).get('/api/admin/analytics/overview');
    const spend = await request(makeApp()).get('/api/admin/analytics/spend-timeline');

    expect(overview.status).toBe(200);
    expect(overview.body).not.toHaveProperty('byTenant');
    expect(spend.status).toBe(200);
    expect(spend.body).not.toHaveProperty('byTenant');
    expect(
      mockTxAggregate.mock.calls.some(([pipeline]) => isTenantBreakdownPipeline(pipeline)),
    ).toBe(false);
  });

  it('omits both breakdowns for a global admin with an explicit tenant filter', async () => {
    const overview = await request(makeApp()).get(
      '/api/admin/analytics/overview?tenantId=tenant-b',
    );
    const spend = await request(makeApp()).get(
      '/api/admin/analytics/spend-timeline?tenantId=tenant-b',
    );

    expect(overview.status).toBe(200);
    expect(overview.body).not.toHaveProperty('byTenant');
    expect(spend.status).toBe(200);
    expect(spend.body).not.toHaveProperty('byTenant');
    expect(
      mockTxAggregate.mock.calls.some(([pipeline]) => isTenantBreakdownPipeline(pipeline)),
    ).toBe(false);
  });
});

describe('GET /spend-timeline currency configuration', () => {
  // One bucket for "today" so the timeline has a non-zero cost to assert against.
  // 2_000_000 credits = US$ 2 (1_000_000 tokenCredits = US$ 1).
  const todayKey = () => new Date().toISOString().slice(0, 10);
  const seedSpend = () =>
    mockTxAggregate.mockImplementation((pipeline) =>
      Promise.resolve(
        isTenantBreakdownPipeline(pipeline) ? [] : [{ _id: todayKey(), tokenValue: 2_000_000 }],
      ),
    );

  it('defaults to USD with rate 1 and omits the removed BRL aliases', async () => {
    seedSpend();
    const res = await request(makeApp()).get('/api/admin/analytics/spend-timeline');
    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('USD');
    expect(res.body.usdRate).toBe(1);

    const today = res.body.timeline[res.body.timeline.length - 1];
    expect(today.costUsd).toBeCloseTo(2, 10);
    expect(today.cost).toBeCloseTo(today.costUsd, 10);
    // Os aliases BRL foram removidos do contrato: ausência é o comportamento correto.
    expect(today).not.toHaveProperty('costBrl');
    expect(res.body).not.toHaveProperty('usdToBrl');
    expect(res.body).not.toHaveProperty('totalCostBrl');
    expect(res.body.totalCost).toBeCloseTo(2, 10);
  });

  it('applies the appConfig costTracking override (currency + pinned usdRate)', async () => {
    mockAppConfig = { costTracking: { currency: 'BRL', usdRate: 5 } };
    seedSpend();
    const res = await request(makeApp()).get('/api/admin/analytics/spend-timeline');
    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('BRL');
    expect(res.body.usdRate).toBe(5);
    expect(res.body).not.toHaveProperty('usdToBrl');

    const today = res.body.timeline[res.body.timeline.length - 1];
    expect(today.costUsd).toBeCloseTo(2, 10);
    expect(today.cost).toBeCloseTo(10, 10);
    expect(today).not.toHaveProperty('costBrl');
    expect(res.body.totalCost).toBeCloseTo(10, 10);
    expect(res.body).not.toHaveProperty('totalCostBrl');
  });

  it('honors env COST_CURRENCY=BRL with the legacy USD_BRL_RATE pin', async () => {
    // USD_BRL_RATE=5 is pinned at the top of this file.
    process.env.COST_CURRENCY = 'brl';
    seedSpend();
    const res = await request(makeApp()).get('/api/admin/analytics/spend-timeline');
    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('BRL');
    expect(res.body.usdRate).toBe(5);
    const today = res.body.timeline[res.body.timeline.length - 1];
    expect(today.cost).toBeCloseTo(10, 10);
  });

  it('degrades an invalid currency code to USD', async () => {
    mockAppConfig = { costTracking: { currency: 'RE$' } };
    seedSpend();
    const res = await request(makeApp()).get('/api/admin/analytics/spend-timeline');
    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('USD');
    expect(res.body.usdRate).toBe(1);
    const today = res.body.timeline[res.body.timeline.length - 1];
    expect(today.cost).toBeCloseTo(today.costUsd, 10);
  });
});

describe('GET /overview — userId filter and period window', () => {
  const HEX_ID = 'a'.repeat(24);

  it('rejects an invalid userId with 400', async () => {
    const res = await request(makeApp()).get('/api/admin/analytics/overview?userId=not-an-id');
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid userId');
  });

  it('applies the user filter to transaction aggregates and distincts', async () => {
    const res = await request(makeApp()).get(`/api/admin/analytics/overview?userId=${HEX_ID}`);
    expect(res.status).toBe(200);
    for (const call of mockTxAggregate.mock.calls) {
      expect(call[0][0].$match.user).toEqual(expect.objectContaining({ value: HEX_ID }));
    }
    for (const call of mockTxDistinct.mock.calls) {
      expect(call[1].user).toEqual(expect.objectContaining({ value: HEX_ID }));
    }
  });

  it('does not filter user counts by userId', async () => {
    await request(makeApp()).get(`/api/admin/analytics/overview?userId=${HEX_ID}`);
    for (const call of mockUserCount.mock.calls) {
      expect(call[0]?.user).toBeUndefined();
    }
  });

  it('uses the period window for token aggregates (7d)', async () => {
    const before = Date.now();
    await request(makeApp()).get('/api/admin/analytics/overview?period=7d');
    const sevenDays = 7 * 24 * 60 * 60 * 1000;
    const tokenMatch = mockTxAggregate.mock.calls[0][0][0].$match;
    const since = tokenMatch.createdAt.$gte.getTime();
    expect(before - since).toBeGreaterThanOrEqual(sevenDays - 5_000);
    expect(before - since).toBeLessThanOrEqual(sevenDays + 5_000);
  });
});

describe('GET /timeline — userId filter', () => {
  const HEX_ID = 'b'.repeat(24);

  it('rejects an invalid userId with 400', async () => {
    const res = await request(makeApp()).get('/api/admin/analytics/timeline?userId=nope');
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid userId');
  });

  it('applies the user filter to the aggregation match', async () => {
    const res = await request(makeApp()).get(
      `/api/admin/analytics/timeline?period=7d&userId=${HEX_ID}`,
    );
    expect(res.status).toBe(200);
    const match = mockTxAggregate.mock.calls[0][0][0].$match;
    expect(match.user).toEqual(expect.objectContaining({ value: HEX_ID }));
  });

  it('keeps working without userId', async () => {
    const res = await request(makeApp()).get('/api/admin/analytics/timeline?period=7d');
    expect(res.status).toBe(200);
    const match = mockTxAggregate.mock.calls[0][0][0].$match;
    expect(match.user).toBeUndefined();
  });
});

describe('resolveTenantScope: global admin tenantId filter', () => {
  it('allows global admin to filter by query param tenantId', async () => {
    mockUser = { id: 'admin1' };
    seedCascade({
      stamped: [
        userDoc({ id: 'u-a', tenantId: 'empresa-a' }),
        userDoc({ id: 'u-b', tenantId: 'empresa-b' }),
      ],
    });

    const res = await request(makeApp()).get('/api/admin/analytics/overview?tenantId=empresa-a');

    expect(res.status).toBe(200);
    for (const call of mockTxAggregate.mock.calls) {
      if (isTenantBreakdownPipeline(call[0])) {
        continue;
      }
      // A empresa escolhida virou o CONJUNTO DE DONOS, não um filtro de campo.
      expect(idsInScope(call[0][0].$match)).toEqual(['u-a']);
    }
  });

  it('ignores query tenantId when tenant admin is pinned to their own tenant', async () => {
    mockUser = { id: 'a', tenantId: 'empresa-b' };
    seedCascade({
      stamped: [
        userDoc({ id: 'u-a', tenantId: 'empresa-a' }),
        userDoc({ id: 'u-b', tenantId: 'empresa-b' }),
      ],
    });

    const res = await request(makeApp()).get('/api/admin/analytics/overview?tenantId=empresa-a');

    expect(res.status).toBe(200);
    // A empresa do ator vence o parâmetro: o escopo resolvido é o dele.
    expect(mockCascadeUserFind).toHaveBeenCalledWith({ tenantId: 'empresa-b' }, expect.any(String));
    expect(mockCascadeUserFind).not.toHaveBeenCalledWith(
      { tenantId: 'empresa-a' },
      expect.any(String),
    );
    for (const call of mockTxAggregate.mock.calls) {
      if (isTenantBreakdownPipeline(call[0])) {
        continue;
      }
      expect(idsInScope(call[0][0].$match)).toEqual(['u-b']);
    }
  });

  it.each([['/overview'], ['/users'], ['/timeline'], ['/spend-timeline'], ['/tenants']])(
    'rejects a malformed tenantId with 400 on %s',
    async (path) => {
      mockUser = { id: 'admin1' };
      const res = await request(makeApp()).get(
        `/api/admin/analytics${path}?tenantId=${encodeURIComponent('Empresa A!')}`,
      );
      expect(res.status).toBe(400);
      expect(mockTxAggregate).not.toHaveBeenCalled();
    },
  );

  it.each([['/overview'], ['/users'], ['/timeline'], ['/spend-timeline'], ['/tenants']])(
    'rejects an array-shaped tenantId with 400 on %s',
    async (path) => {
      /* `typeof []` é `'object'`, então o array atravessava a validação e adiante
       * `resolveTenantScope` o reduzia a string vazia — um pedido de DUAS
       * empresas respondia com o total de TODAS, sem erro. O desfecho perigoso
       * não é o 400, é a soma silenciosa da plataforma inteira. */
      mockUser = { id: 'admin1' };
      const res = await request(makeApp()).get(
        `/api/admin/analytics${path}?tenantId=empresa-a&tenantId=empresa-b`,
      );
      expect(res.status).toBe(400);
      expect(mockTxAggregate).not.toHaveBeenCalled();
      expect(mockUserCount).not.toHaveBeenCalled();
    },
  );

  it('rejects a tenantId longer than 64 chars', async () => {
    mockUser = { id: 'admin1' };
    const res = await request(makeApp()).get(
      `/api/admin/analytics/overview?tenantId=${'a'.repeat(65)}`,
    );
    expect(res.status).toBe(400);
  });
});

/**
 * A fonte desta rota deixou de ser `User.distinct('tenantId')` — o campo cru,
 * carimbado só no login (strategy do SAML) e pelo backfill. Uma empresa cujas
 * pessoas foram todas provisionadas por SCIM e nunca logaram não aparecia no
 * próprio filtro. A fonte agora é `getKnownTenantIds()`: empresa é CONFIGURAÇÃO
 * (`TENANT_DOMAIN_MAP` / `TENANT_GROUP_MAP`), não consequência de quem já logou.
 *
 * `mockDistinct` continua espionado de propósito: os testes afirmam que ele NÃO
 * é mais chamado. Sem isso, um retorno ao campo cru passaria em silêncio.
 */
describe('GET /tenants — lista de empresas (fonte de configuração)', () => {
  const mockDistinct = jest.fn();
  beforeEach(() => {
    // Valor plausível e DIFERENTE da configuração: se a rota voltar ao campo
    // cru, as asserções abaixo mudam de valor em vez de só ficarem vazias.
    mockDistinct.mockReset().mockResolvedValue(['carimbada-no-banco']);
    const mongoose = require('mongoose');
    mongoose.models.User.distinct = mockDistinct;
    delete process.env.TENANT_DOMAIN_MAP;
    delete process.env.TENANT_GROUP_MAP;
  });

  afterEach(() => {
    delete process.env.TENANT_DOMAIN_MAP;
    delete process.env.TENANT_GROUP_MAP;
  });

  it('returns empty array when no tenants are configured', async () => {
    mockUser = { id: 'admin1' };
    const res = await request(makeApp()).get('/api/admin/analytics/tenants');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ tenants: [] });
  });

  it('returns the configured tenants sorted, without touching the raw field', async () => {
    mockUser = { id: 'admin1' };
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({
      'c.test': 'empresa-c',
      'a.test': 'empresa-a',
    });
    process.env.TENANT_GROUP_MAP = JSON.stringify({ All_Users_B: 'empresa-b' });

    const res = await request(makeApp()).get('/api/admin/analytics/tenants');

    expect(res.status).toBe(200);
    expect(res.body.tenants).toEqual(['empresa-a', 'empresa-b', 'empresa-c']);
    expect(mockDistinct).not.toHaveBeenCalled();
  });

  it('inclui empresa que existe só no mapa de grupos — o bug corrigido', async () => {
    mockUser = { id: 'admin1' };
    // Ninguém carimbado com `so-scim`: pela fonte antiga ela não existia.
    process.env.TENANT_GROUP_MAP = JSON.stringify({ All_Users_SoScim: 'so-scim' });

    const res = await request(makeApp()).get('/api/admin/analytics/tenants');

    expect(res.status).toBe(200);
    expect(res.body.tenants).toEqual(['so-scim']);
  });

  it('returns only their own tenant for tenant admin', async () => {
    mockUser = { id: 'a', tenantId: 'empresa-b' };
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'a.test': 'empresa-a' });

    const res = await request(makeApp()).get('/api/admin/analytics/tenants');

    expect(res.status).toBe(200);
    expect(res.body.tenants).toEqual(['empresa-b']);
    expect(mockDistinct).not.toHaveBeenCalled();
  });

  it('devolve a lista completa para o admin global com crossTenantRead', async () => {
    /* `tenantId` próprio + `crossTenantRead` é o admin global do schema: sem esta
     * exceção o dropdown não ofereceria outra empresa, e a correção do
     * `resolveTenantScope` não teria como ser usada pela tela. */
    mockUser = { id: 'a', tenantId: 'empresa-b', crossTenantRead: true };
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({
      'a.test': 'empresa-a',
      'b.test': 'empresa-b',
    });

    const res = await request(makeApp()).get('/api/admin/analytics/tenants');

    expect(res.status).toBe(200);
    expect(res.body.tenants).toEqual(['empresa-a', 'empresa-b']);
  });
});

/**
 * D3/P3 do plano de débitos: `activeUsersLast30Days` contava a janela do `?period=`, não 30
 * dias — e foi essa dissonância entre nome e conteúdo que sustentou por cerca de um mês o
 * bug do ladrilho de 30 dias lendo a query de 24h no painel.
 *
 * Fase de convivência: o backend emite os dois nomes com o mesmo valor. O antigo só pode
 * sair depois que o painel deployado estiver lendo o novo — por isso os testes abaixo
 * afirmam **presença dos dois** e igualdade entre eles, não a remoção.
 */
describe('GET /overview — nomes de usuários ativos', () => {
  beforeEach(() => {
    mockUser = { id: 'admin1' };
  });

  it('emite os nomes novos, que descrevem a janela pedida', async () => {
    const res = await request(makeApp()).get('/api/admin/analytics/overview?period=24h');

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('activeUsersInPeriod');
    expect(res.body).toHaveProperty('prevActiveUsersInPeriod');
    expect(typeof res.body.activeUsersInPeriod).toBe('number');
  });

  it('mantém os nomes antigos com o mesmo valor durante a convivência', async () => {
    const res = await request(makeApp()).get('/api/admin/analytics/overview?period=7d');

    expect(res.body.activeUsersLast30Days).toBe(res.body.activeUsersInPeriod);
    expect(res.body.prevActiveUsersLast30Days).toBe(res.body.prevActiveUsersInPeriod);
  });

  /* A prova de que o nome antigo mentia: com `period=24h` o valor é da janela de 24h, e o
   * campo chamado "Last30Days" carrega exatamente esse número. */
  it('o valor segue a janela do period, apesar do nome antigo', async () => {
    const h24 = await request(makeApp()).get('/api/admin/analytics/overview?period=24h');
    const d30 = await request(makeApp()).get('/api/admin/analytics/overview?period=30d');

    const since24 = mockTxDistinct.mock.calls.at(-4)?.[1]?.createdAt?.$gte;
    const since30 = mockTxDistinct.mock.calls.at(-2)?.[1]?.createdAt?.$gte;

    expect(h24.body.activeUsersLast30Days).toBe(h24.body.activeUsersInPeriod);
    expect(d30.body.activeUsersLast30Days).toBe(d30.body.activeUsersInPeriod);
    // Janelas diferentes foram efetivamente consultadas — o campo não é fixo em 30 dias.
    expect(since24).toBeInstanceOf(Date);
    expect(since30).toBeInstanceOf(Date);
    expect(since24.getTime()).toBeGreaterThan(since30.getTime());
  });
});
