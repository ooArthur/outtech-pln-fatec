/**
 * O fuso configurado decide a que DIA um gasto pertence.
 *
 * Cenário que motivou o fuso configurável: uma transação às 23:00 de São Paulo é
 * 02:00 UTC do dia seguinte. Bucketizando em UTC, o gasto de cada fim de noite
 * aparecia no dia seguinte no gráfico de Custos — para quem lê "10/09" na tela,
 * número errado. Este arquivo prova que o mesmo documento cai em dias diferentes
 * conforme o fuso, e que o default é São Paulo.
 *
 * Diferente de `analytics.byTenant.spec.js`, que fixa UTC de propósito para testar
 * bordas de janela, aqui o fuso é o objeto do teste.
 */

const originalCostCurrency = process.env.COST_CURRENCY;
const originalTimeZone = process.env.ANALYTICS_TIMEZONE;
process.env.COST_CURRENCY = 'USD';
delete process.env.ANALYTICS_TIMEZONE;

const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');

let mockUser = { id: 'global-admin' };
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));

let mockAppConfig = {};
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(() => Promise.resolve(mockAppConfig)),
}));

const router = require('./analytics');

const app = express();
app.use('/api/admin/analytics', router);

let mongoServer;
let Transaction;

// 15:30 UTC = 12:30 em São Paulo, então o dia corrente é 11/09 nos dois fusos —
// o que isola a diferença ao documento de madrugada, em vez de mover a janela toda.
const NOW = new Date('2026-09-11T15:30:00.000Z');
// 02:00 UTC de 11/09 = 23:00 de 10/09 em São Paulo.
const LATE_NIGHT_SP = new Date('2026-09-11T02:00:00.000Z');

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  Object.assign(mongoose.models, createModels(mongoose));
  Transaction = mongoose.models.Transaction;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
  if (originalCostCurrency === undefined) {
    delete process.env.COST_CURRENCY;
  } else {
    process.env.COST_CURRENCY = originalCostCurrency;
  }
  if (originalTimeZone === undefined) {
    delete process.env.ANALYTICS_TIMEZONE;
  } else {
    process.env.ANALYTICS_TIMEZONE = originalTimeZone;
  }
});

beforeEach(async () => {
  mockUser = { id: 'global-admin' };
  mockAppConfig = {};
  delete process.env.ANALYTICS_TIMEZONE;
  await Transaction.deleteMany({});
});

async function seedLateNightSpend() {
  await Transaction.create([
    {
      user: new mongoose.Types.ObjectId(),
      tenantId: 'tenant-a',
      tokenType: 'prompt',
      rawAmount: -10,
      tokenValue: -1_000_000,
      createdAt: LATE_NIGHT_SP,
    },
  ]);
}

const findByLabel = (timeline, label) => timeline.find((item) => item.label === label);

describe('spend-timeline analytics time zone', () => {
  let dateNowSpy;

  beforeEach(() => {
    dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
  });

  afterEach(() => {
    dateNowSpy.mockRestore();
  });

  it('attributes a late-night São Paulo spend to that local day by default', async () => {
    await seedLateNightSpend();

    const res = await request(app).get('/api/admin/analytics/spend-timeline?period=30d');

    expect(res.status).toBe(200);
    // Default é America/Sao_Paulo: 23:00 de 10/09 local pertence a 10/09.
    expect(findByLabel(res.body.timeline, '10/09').cost).toBeCloseTo(1, 10);
    expect(findByLabel(res.body.timeline, '11/09').cost).toBe(0);
    expect(res.body.totalCost).toBeCloseTo(1, 10);
  });

  it('attributes the same document to the next day when configured as UTC', async () => {
    await seedLateNightSpend();
    process.env.ANALYTICS_TIMEZONE = 'UTC';

    const res = await request(app).get('/api/admin/analytics/spend-timeline?period=30d');

    expect(res.status).toBe(200);
    expect(findByLabel(res.body.timeline, '11/09').cost).toBeCloseTo(1, 10);
    expect(findByLabel(res.body.timeline, '10/09').cost).toBe(0);
    // Mesmo dinheiro no total: o fuso move o gasto de dia, não o cria nem o apaga.
    expect(res.body.totalCost).toBeCloseTo(1, 10);
  });

  it('lets the DB config override the env', async () => {
    await seedLateNightSpend();
    process.env.ANALYTICS_TIMEZONE = 'UTC';
    mockAppConfig = { costTracking: { timezone: 'America/Sao_Paulo' } };

    const res = await request(app).get('/api/admin/analytics/spend-timeline?period=30d');

    expect(res.status).toBe(200);
    expect(findByLabel(res.body.timeline, '10/09').cost).toBeCloseTo(1, 10);
  });

  it('degrades an unusable zone to UTC instead of failing the request', async () => {
    await seedLateNightSpend();
    mockAppConfig = { costTracking: { timezone: 'Mars/Olympus_Mons' } };

    const res = await request(app).get('/api/admin/analytics/spend-timeline?period=30d');

    expect(res.status).toBe(200);
    expect(findByLabel(res.body.timeline, '11/09').cost).toBeCloseTo(1, 10);
  });

  it('keeps byTenant reconciled with totalCost under the configured zone', async () => {
    await Transaction.create([
      {
        user: new mongoose.Types.ObjectId(),
        tenantId: 'tenant-a',
        tokenType: 'prompt',
        rawAmount: -10,
        tokenValue: -1_000_000,
        createdAt: LATE_NIGHT_SP,
      },
      {
        user: new mongoose.Types.ObjectId(),
        tenantId: 'tenant-b',
        tokenType: 'prompt',
        rawAmount: -20,
        tokenValue: -2_000_000,
        // 02:30Z de 13/08 = 23:30 de 12/08 em SP, que fica FORA da janela de 30
        // dias em São Paulo (primeiro balde 13/08) mas dentro dela em UTC.
        createdAt: new Date('2026-08-13T02:30:00.000Z'),
      },
    ]);

    const res = await request(app).get('/api/admin/analytics/spend-timeline?period=30d');

    expect(res.status).toBe(200);
    expect(res.body.byTenant).toEqual([{ tenantId: 'tenant-a', totalCost: 1 }]);
    expect(res.body.byTenant.reduce((sum, t) => sum + t.totalCost, 0)).toBeCloseTo(
      res.body.totalCost,
      10,
    );
  });
});

describe('timeline (tokens) analytics time zone', () => {
  let dateNowSpy;

  beforeEach(() => {
    dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
  });

  afterEach(() => {
    dateNowSpy.mockRestore();
  });

  it('buckets tokens by the same local day as the spend chart', async () => {
    await seedLateNightSpend();

    const [tokens, spend] = await Promise.all([
      request(app).get('/api/admin/analytics/timeline?period=30d'),
      request(app).get('/api/admin/analytics/spend-timeline?period=30d'),
    ]);

    expect(tokens.status).toBe(200);
    expect(findByLabel(tokens.body.timeline, '10/09').prompt).toBe(10);
    expect(findByLabel(tokens.body.timeline, '11/09').prompt).toBe(0);
    // Os dois gráficos ficam na mesma tela: um dia não pode começar em momentos
    // diferentes em cada um.
    expect(tokens.body.timeline.map((item) => item.label)).toEqual(
      spend.body.timeline.map((item) => item.label),
    );
  });
});
