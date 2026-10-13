/**
 * Audit Log por empresa — ponta a ponta, com Mongo e modelo REAIS.
 *
 * ⚠️ Por que as asserções são sobre o CORPO DA RESPOSTA e não sobre o filtro
 * pedido: `AdminAuditLog` NÃO tem o plugin `applyTenantIsolation` (ver
 * `api/models/AdminAuditLog.js`). O filtro que a rota passa para
 * `listAdminAudit` é a ÚNICA barreira de isolamento desta trilha — não há
 * segunda linha de defesa no modelo, ao contrário de analytics/budget. Um teste
 * que mockasse o serviço afirmaria o argumento e provaria nada sobre o que sai.
 *
 * Critério de aceite: tem que ficar VERMELHO se a rota voltar a ler
 * `req.user.tenantId` cru (o admin global perde a visão global), se o ator pinado
 * conseguir alargar o escopo por query, se o array de `tenantId` degradar em
 * silêncio para "todas as empresas", ou se `tenantId` sair do JSON/CSV.
 */

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const EMPRESA_A = 'empresa-a';
const EMPRESA_B = 'empresa-b';

let mockUser = { id: 'admin', tenantId: undefined };

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));

let mongod;

const app = () => {
  const router = require('../auditLogs');
  const instance = express();
  instance.use('/api/admin/audit-logs', router);
  return instance;
};

/** Semeia pela coleção: o ponto é controlar exatamente qual carimbo cada entrada tem. */
const seed = (docs) => mongoose.connection.collection('adminauditlogs').insertMany(docs);

const entry = ({ actorName, tenantId, action = 'grant_assigned' }) => ({
  action,
  actorId: 'ator-1',
  actorName,
  capability: 'read:users',
  ...(tenantId === undefined ? {} : { tenantId }),
  createdAt: new Date(),
});

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  require('~/models/AdminAuditLog');

  await seed([
    entry({ actorName: 'Ana da A', tenantId: EMPRESA_A }),
    entry({ actorName: 'Bia da A', tenantId: EMPRESA_A }),
    entry({ actorName: 'Bruno da B', tenantId: EMPRESA_B }),
    /* Entrada sem carimbo: escrita por ator global / deployment single-tenant. */
    entry({ actorName: 'Root sem empresa', tenantId: undefined }),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(() => {
  mockUser = { id: 'admin', tenantId: undefined };
});

const names = (entries) => entries.map((e) => e.actorName).sort();

describe('GET /api/admin/audit-logs — escopo por empresa', () => {
  it('ator pinado numa empresa vê só a própria', async () => {
    mockUser = { id: 'admin-a', tenantId: EMPRESA_A };

    const res = await request(app()).get('/api/admin/audit-logs').expect(200);

    expect(names(res.body.entries)).toEqual(['Ana da A', 'Bia da A']);
  });

  /* O isolamento em si: o parâmetro do ator pinado é IGNORADO, não honrado. */
  it('ator pinado não alarga o escopo passando ?tenantId= de outra empresa', async () => {
    mockUser = { id: 'admin-a', tenantId: EMPRESA_A };

    const res = await request(app())
      .get('/api/admin/audit-logs')
      .query({ tenantId: EMPRESA_B })
      .expect(200);

    expect(names(res.body.entries)).toEqual(['Ana da A', 'Bia da A']);
  });

  it('ator com crossTenantRead vê todas as empresas', async () => {
    mockUser = { id: 'admin-global', tenantId: EMPRESA_A, crossTenantRead: true };

    const res = await request(app()).get('/api/admin/audit-logs').expect(200);

    expect(names(res.body.entries)).toEqual([
      'Ana da A',
      'Bia da A',
      'Bruno da B',
      'Root sem empresa',
    ]);
  });

  it('ator com crossTenantRead pode focar numa empresa via ?tenantId=', async () => {
    mockUser = { id: 'admin-global', tenantId: EMPRESA_A, crossTenantRead: true };

    const res = await request(app())
      .get('/api/admin/audit-logs')
      .query({ tenantId: EMPRESA_B })
      .expect(200);

    expect(names(res.body.entries)).toEqual(['Bruno da B']);
  });

  it('ator sem empresa nenhuma vê todas as empresas', async () => {
    mockUser = { id: 'root', tenantId: undefined };

    const res = await request(app()).get('/api/admin/audit-logs').expect(200);

    expect(res.body.entries).toHaveLength(4);
  });

  /* Sem esta guarda o array atravessa `typeof q === 'string'`, `resolveTenantScope`
   * o reduz a vazio, e um pedido de DUAS empresas responde com TODAS — sem erro. */
  it('?tenantId= repetido (array) responde 400, não degrada para todas', async () => {
    mockUser = { id: 'admin-global', tenantId: EMPRESA_A, crossTenantRead: true };

    const res = await request(app())
      .get('/api/admin/audit-logs?tenantId=empresa-a&tenantId=empresa-b')
      .expect(400);

    expect(res.body.message).toMatch(/tenantId/);
  });

  it('?tenantId= com slug inválido responde 400', async () => {
    mockUser = { id: 'admin-global', tenantId: EMPRESA_A, crossTenantRead: true };

    const res = await request(app())
      .get('/api/admin/audit-logs')
      .query({ tenantId: 'Empresa A' })
      .expect(400);

    expect(res.body.message).toMatch(/tenantId/);
  });
});

describe('tenantId nas entradas retornadas', () => {
  it('aparece no JSON de cada entrada', async () => {
    mockUser = { id: 'admin-global', tenantId: EMPRESA_A, crossTenantRead: true };

    const res = await request(app()).get('/api/admin/audit-logs').expect(200);

    const byName = Object.fromEntries(res.body.entries.map((e) => [e.actorName, e.tenantId]));
    expect(byName['Ana da A']).toBe(EMPRESA_A);
    expect(byName['Bruno da B']).toBe(EMPRESA_B);
    expect(byName['Root sem empresa']).toBeUndefined();
  });

  it('aparece no cabeçalho e nas linhas do CSV exportado', async () => {
    mockUser = { id: 'admin-global', tenantId: EMPRESA_A, crossTenantRead: true };

    const res = await request(app()).get('/api/admin/audit-logs/export').expect(200);

    const [header, ...lines] = res.body.csv.split('\n');
    expect(header.split(',')).toContain('tenantId');

    const column = header.split(',').indexOf('tenantId');
    const linhaDaB = lines.find((l) => l.includes('Bruno da B'));
    expect(linhaDaB.split(',')[column]).toBe(`"${EMPRESA_B}"`);
  });
});

describe('GET /api/admin/audit-logs/export — mesmo escopo da listagem', () => {
  /* Um export mais amplo que a tela seria vazamento: as duas rotas têm de
   * concordar, e é por isso que este caso existe separado. */
  it('ator pinado exporta só a própria empresa', async () => {
    mockUser = { id: 'admin-a', tenantId: EMPRESA_A };

    const res = await request(app()).get('/api/admin/audit-logs/export').expect(200);

    expect(res.body.csv).toContain('Ana da A');
    expect(res.body.csv).not.toContain('Bruno da B');
    expect(res.body.csv).not.toContain('Root sem empresa');
  });

  it('ator pinado não alarga o export por query', async () => {
    mockUser = { id: 'admin-a', tenantId: EMPRESA_A };

    const res = await request(app())
      .get('/api/admin/audit-logs/export')
      .query({ tenantId: EMPRESA_B })
      .expect(200);

    expect(res.body.csv).not.toContain('Bruno da B');
  });

  it('?tenantId= repetido (array) responde 400 também no export', async () => {
    mockUser = { id: 'admin-global', tenantId: EMPRESA_A, crossTenantRead: true };

    const res = await request(app())
      .get('/api/admin/audit-logs/export?tenantId=empresa-a&tenantId=empresa-b')
      .expect(400);

    expect(res.body.csv).toBeUndefined();
  });
});
