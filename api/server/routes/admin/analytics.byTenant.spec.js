const originalCostCurrency = process.env.COST_CURRENCY;
process.env.COST_CURRENCY = 'USD';
// Pin the analytics time zone to UTC here. Every test in this file is about the
// window edges and tenant reconciliation, with fixtures expressed in UTC; the
// configured zone (default America/Sao_Paulo) is exercised by its own test file
// so that each property fails for one reason.
const originalTimeZone = process.env.ANALYTICS_TIMEZONE;
process.env.ANALYTICS_TIMEZONE = 'UTC';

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

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(() => Promise.resolve({})),
}));

const router = require('./analytics');

const app = express();
app.use('/api/admin/analytics', router);

let mongoServer;
let Transaction;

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
  await Transaction.deleteMany({});
});

async function seedTenantTransactions() {
  const [userA1, userA2, userB, userC, legacyUser] = Array.from(
    { length: 5 },
    () => new mongoose.Types.ObjectId(),
  );
  const now = new Date();
  const outsideWindow = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);

  await Transaction.create([
    {
      user: userA1,
      tenantId: 'tenant-a',
      tokenType: 'prompt',
      rawAmount: -100,
      tokenValue: -1_000_000,
      createdAt: now,
    },
    {
      user: userA1,
      tenantId: 'tenant-a',
      tokenType: 'completion',
      rawAmount: -40,
      tokenValue: -200_000,
      createdAt: now,
    },
    {
      user: userA2,
      tenantId: 'tenant-a',
      tokenType: 'prompt',
      rawAmount: -25,
      tokenValue: -300_000,
      createdAt: now,
    },
    {
      user: userB,
      tenantId: 'tenant-b',
      tokenType: 'prompt',
      rawAmount: -30,
      tokenValue: -2_000_000,
      createdAt: now,
    },
    {
      user: userB,
      tenantId: 'tenant-b',
      tokenType: 'completion',
      rawAmount: -70,
      tokenValue: -9_000_000,
      realCostUsd: 0.25,
      createdAt: now,
    },
    {
      user: userC,
      tenantId: 'tenant-c',
      tokenType: 'prompt',
      rawAmount: -5,
      tokenValue: -250_000,
      createdAt: now,
    },
    {
      user: legacyUser,
      tokenType: 'prompt',
      rawAmount: -999,
      tokenValue: -99_000_000,
      createdAt: now,
    },
    {
      user: userA1,
      tenantId: 'tenant-a',
      tokenType: 'prompt',
      rawAmount: -1_000,
      tokenValue: -50_000_000,
      createdAt: outsideWindow,
    },
  ]);
}

const CREDITS_PER_USD = 1_000_000;

function bucketStart(instant, isHourly) {
  const start = new Date(instant);
  if (isHourly) {
    start.setUTCMinutes(0, 0, 0);
  } else {
    start.setUTCHours(0, 0, 0, 0);
  }
  return start;
}

function bucketKeyOf(instant, isHourly) {
  const iso = new Date(instant).toISOString();
  return isHourly ? iso.slice(0, 13) + ':00' : iso.slice(0, 10);
}

/**
 * Fixture that straddles every window edge that matters for the equivalence
 * check: the current bucket, the first materialized bucket, the bucket right
 * before it (fetched by the old rolling window, never read by the loop), a row
 * outside both windows, and a future-dated row (no materialized bucket).
 */
async function seedWindowBoundaryTransactions(now, slots, slotMs) {
  const isHourly = slotMs === 60 * 60 * 1000;
  const firstBucket = bucketStart(now.getTime() - (slots - 1) * slotMs, isHourly);
  const [userA, userB, userC, legacyUser] = Array.from(
    { length: 4 },
    () => new mongoose.Types.ObjectId(),
  );

  await Transaction.create([
    {
      user: userA,
      tenantId: 'tenant-a',
      tokenType: 'prompt',
      rawAmount: -10,
      tokenValue: -1_000_000,
      createdAt: new Date(now),
    },
    {
      user: userB,
      tenantId: 'tenant-b',
      tokenType: 'prompt',
      rawAmount: -20,
      tokenValue: -2_000_000,
      createdAt: new Date(firstBucket),
    },
    {
      user: userC,
      tenantId: 'tenant-c',
      tokenType: 'completion',
      rawAmount: -70,
      tokenValue: -9_000_000,
      realCostUsd: 0.25,
      createdAt: new Date(firstBucket.getTime() + slotMs / 2),
    },
    {
      // Pre-window partial bucket: inside `now - slots * slotMs`, outside the
      // buckets the timeline reads. Uses the no-tenant sentinel on purpose.
      user: legacyUser,
      tokenType: 'prompt',
      rawAmount: -70,
      tokenValue: -7_000_000,
      createdAt: new Date(firstBucket.getTime() - 1),
    },
    {
      user: userA,
      tenantId: 'tenant-a',
      tokenType: 'prompt',
      rawAmount: -1_000,
      tokenValue: -50_000_000,
      createdAt: new Date(now.getTime() - slots * slotMs - 1000),
    },
    {
      // Future-dated row: fetched by both windows, materialized by neither.
      user: userB,
      tenantId: 'tenant-b',
      tokenType: 'prompt',
      rawAmount: -30,
      tokenValue: -9_000_000,
      createdAt: new Date(now.getTime() + slotMs),
    },
  ]);
}

/**
 * Recomputes the endpoint totals with the *pre-alignment* semantics: fetch
 * `createdAt >= now - slots * slotMs` with no upper bound, then keep only the
 * calendar buckets the timeline loop materializes. Any divergence from the live
 * endpoint would mean the window alignment changed a displayed number.
 *
 * Lifecycle: this is a migration proof, not a permanent invariant. It
 * deliberately re-implements the cost expression in JS, so it only stays honest
 * while `realCostCreditsExpr` is unchanged — if that expression changes, fix
 * this helper or the test may pass for the wrong reason. It is also scoped to the
 * UTC zone pinned at the top of this file: the property it proves is "aligning
 * the window bounds changed no number", which is orthogonal to the configured
 * analytics time zone (covered in `analytics.timezone.spec.js`). Delete both this
 * helper and the equivalence test when the bucket bounds themselves change on
 * purpose; at that point "identical to the old window" is no longer the property
 * we want.
 */
async function legacySpendTotals({ now, slots, slotMs, isHourly }) {
  const rollingSince = new Date(now - slots * slotMs);
  const docs = await Transaction.find({ createdAt: { $gte: rollingSince } }).lean();

  const materialized = new Set();
  for (let i = slots - 1; i >= 0; i--) {
    materialized.add(bucketKeyOf(now - i * slotMs, isHourly));
  }

  const creditsByTenant = new Map();
  let credits = 0;
  let overFetchedCredits = 0;
  for (const doc of docs) {
    // Mirrors realCostCreditsExpr: real cost when reconciled, else the estimate.
    const docCredits =
      doc.realCostUsd == null ? Math.abs(doc.tokenValue) : doc.realCostUsd * CREDITS_PER_USD;
    if (!materialized.has(bucketKeyOf(doc.createdAt, isHourly))) {
      overFetchedCredits += docCredits;
      continue;
    }
    credits += docCredits;
    const bucket =
      typeof doc.tenantId === 'string' && doc.tenantId !== '' ? doc.tenantId : '__none__';
    creditsByTenant.set(bucket, (creditsByTenant.get(bucket) ?? 0) + docCredits);
  }

  return {
    totalCost: credits / CREDITS_PER_USD,
    overFetchedCredits,
    byTenant: Array.from(creditsByTenant, ([tenantId, tenantCredits]) => ({
      tenantId,
      totalCost: tenantCredits / CREDITS_PER_USD,
    })).sort((a, b) => a.tenantId.localeCompare(b.tenantId)),
  };
}

describe('analytics byTenant — real Mongo aggregation', () => {
  it('matches manual token, active-user and spend totals including the no-tenant bucket', async () => {
    await seedTenantTransactions();

    const [overview, spend] = await Promise.all([
      request(app).get('/api/admin/analytics/overview?period=30d'),
      request(app).get('/api/admin/analytics/spend-timeline?period=30d'),
    ]);

    expect(overview.status).toBe(200);
    expect(overview.body.byTenant).toEqual([
      {
        tenantId: '__none__',
        activeUsers: 1,
        totalPromptTokens: 999,
        totalCompletionTokens: 0,
      },
      {
        tenantId: 'tenant-a',
        activeUsers: 2,
        totalPromptTokens: 125,
        totalCompletionTokens: 40,
      },
      {
        tenantId: 'tenant-b',
        activeUsers: 1,
        totalPromptTokens: 30,
        totalCompletionTokens: 70,
      },
      {
        tenantId: 'tenant-c',
        activeUsers: 1,
        totalPromptTokens: 5,
        totalCompletionTokens: 0,
      },
    ]);

    expect(spend.status).toBe(200);
    expect(spend.body.totalCost).toBeCloseTo(103, 10);
    expect(spend.body.byTenant).toEqual([
      { tenantId: '__none__', totalCost: 99 },
      { tenantId: 'tenant-a', totalCost: 1.5 },
      { tenantId: 'tenant-b', totalCost: 2.25 },
      { tenantId: 'tenant-c', totalCost: 0.25 },
    ]);
    const tenantTotal = spend.body.byTenant.reduce((sum, tenant) => sum + tenant.totalCost, 0);
    expect(tenantTotal).toBeCloseTo(spend.body.totalCost, 10);
  });

  it('never fetches the pre-window partial bucket that the timeline cannot read', async () => {
    const fixedNow = new Date('2026-09-11T15:30:00.000Z');
    const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(fixedNow.getTime());
    const aggregateSpy = jest.spyOn(Transaction, 'aggregate');
    const [userA, userB, userC] = Array.from({ length: 3 }, () => new mongoose.Types.ObjectId());
    // Inside the old rolling window (`now - 30d` = Aug 12, 15:30), but its Aug 12
    // bucket precedes the first bucket the timeline materializes (Aug 13).
    const preWindowCreatedAt = new Date('2026-08-12T16:00:00.000Z');

    try {
      await Transaction.create([
        {
          user: userA,
          tenantId: 'tenant-a',
          tokenType: 'prompt',
          rawAmount: -10,
          tokenValue: -1_000_000,
          createdAt: new Date('2026-09-11T12:00:00.000Z'),
        },
        {
          user: userB,
          tenantId: 'tenant-b',
          tokenType: 'prompt',
          rawAmount: -20,
          tokenValue: -2_000_000,
          createdAt: new Date('2026-08-13T01:00:00.000Z'),
        },
        {
          user: userC,
          tenantId: 'tenant-c',
          tokenType: 'prompt',
          rawAmount: -5,
          tokenValue: -500_000,
          createdAt: new Date('2026-08-13T02:00:00.000Z'),
        },
        {
          user: userC,
          tenantId: 'tenant-c',
          tokenType: 'prompt',
          rawAmount: -70,
          tokenValue: -7_000_000,
          createdAt: preWindowCreatedAt,
        },
      ]);

      const spend = await request(app).get('/api/admin/analytics/spend-timeline?period=30d');

      expect(spend.status).toBe(200);

      // The window itself excludes the row: it is not fetched and then discarded,
      // it is never fetched. `$gte` is the start of the first materialized bucket.
      expect(aggregateSpy).toHaveBeenCalled();
      for (const [pipeline] of aggregateSpy.mock.calls) {
        const since = pipeline[0].$match.createdAt.$gte;
        expect(since.toISOString()).toBe('2026-08-13T00:00:00.000Z');
        expect(since.getTime()).toBeGreaterThan(preWindowCreatedAt.getTime());
      }

      expect(spend.body.totalCost).toBeCloseTo(3.5, 10);
      expect(spend.body.byTenant).toEqual([
        { tenantId: 'tenant-a', totalCost: 1 },
        { tenantId: 'tenant-b', totalCost: 2 },
        { tenantId: 'tenant-c', totalCost: 0.5 },
      ]);
      const tenantTotal = spend.body.byTenant.reduce((sum, tenant) => sum + tenant.totalCost, 0);
      expect(tenantTotal).toBeCloseTo(spend.body.totalCost, 10);
    } finally {
      aggregateSpy.mockRestore();
      dateNowSpy.mockRestore();
    }
  });

  it('never fetches past the current bucket, but still counts a slightly future row', async () => {
    const fixedNow = new Date('2026-09-11T15:30:00.000Z');
    const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(fixedNow.getTime());
    const aggregateSpy = jest.spyOn(Transaction, 'aggregate');
    const [userA, userB, userC] = Array.from({ length: 3 }, () => new mongoose.Types.ObjectId());
    // Ahead of `now` but still inside the current (Sep 11) bucket: counted before
    // this change and must stay counted — the bound is the bucket end, not `now`.
    const clockSkewCreatedAt = new Date('2026-09-11T18:00:00.000Z');
    // Next day's bucket: fetched by the old open-ended `$match`, never readable
    // by the loop, so it was silently discarded. Now it is not even fetched.
    const postWindowCreatedAt = new Date('2026-09-12T04:00:00.000Z');

    try {
      await Transaction.create([
        {
          user: userA,
          tenantId: 'tenant-a',
          tokenType: 'prompt',
          rawAmount: -10,
          tokenValue: -1_000_000,
          createdAt: new Date('2026-09-11T12:00:00.000Z'),
        },
        {
          user: userB,
          tenantId: 'tenant-b',
          tokenType: 'prompt',
          rawAmount: -20,
          tokenValue: -2_000_000,
          createdAt: clockSkewCreatedAt,
        },
        {
          user: userC,
          tenantId: 'tenant-c',
          tokenType: 'prompt',
          rawAmount: -70,
          tokenValue: -7_000_000,
          createdAt: postWindowCreatedAt,
        },
      ]);

      const spend = await request(app).get('/api/admin/analytics/spend-timeline?period=30d');

      expect(spend.status).toBe(200);

      expect(aggregateSpy).toHaveBeenCalled();
      for (const [pipeline] of aggregateSpy.mock.calls) {
        const until = pipeline[0].$match.createdAt.$lt;
        expect(until.toISOString()).toBe('2026-09-12T00:00:00.000Z');
        // Strictly after the skewed row and at-or-before the next-day row.
        expect(until.getTime()).toBeGreaterThan(clockSkewCreatedAt.getTime());
        expect(until.getTime()).toBeLessThanOrEqual(postWindowCreatedAt.getTime());
      }

      // tenant-b (skew) counts; tenant-c (next day) does not.
      expect(spend.body.totalCost).toBeCloseTo(3, 10);
      expect(spend.body.byTenant).toEqual([
        { tenantId: 'tenant-a', totalCost: 1 },
        { tenantId: 'tenant-b', totalCost: 2 },
      ]);
    } finally {
      aggregateSpy.mockRestore();
      dateNowSpy.mockRestore();
    }
  });

  it.each([
    ['30d', 30, 24 * 60 * 60 * 1000, false],
    ['7d', 7, 24 * 60 * 60 * 1000, false],
    ['24h', 24, 60 * 60 * 1000, true],
  ])(
    'reports the same totals as the pre-alignment rolling window (%s)',
    async (period, slots, slotMs, isHourly) => {
      const fixedNow = new Date('2026-09-11T15:30:00.000Z');
      const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(fixedNow.getTime());

      try {
        await seedWindowBoundaryTransactions(fixedNow, slots, slotMs);

        const spend = await request(app).get(
          `/api/admin/analytics/spend-timeline?period=${period}`,
        );
        const legacy = await legacySpendTotals({
          now: fixedNow.getTime(),
          slots,
          slotMs,
          isHourly,
        });

        expect(spend.status).toBe(200);
        expect(spend.body.totalCost).toBeCloseTo(legacy.totalCost, 10);
        expect(spend.body.byTenant).toEqual(legacy.byTenant);
        // Guard against a vacuous comparison: the fixture must exercise both a
        // counted bucket and the pre-window bucket the old window over-fetched.
        expect(legacy.totalCost).toBeGreaterThan(0);
        expect(legacy.overFetchedCredits).toBeGreaterThan(0);
      } finally {
        dateNowSpy.mockRestore();
      }
    },
  );
});
