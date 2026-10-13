/**
 * Real-DB integration test for GET /api/admin/conversations/models/:model
 * period filtering (mongodb-memory-server, no mocked DB — the query runs for
 * real against Mongo). Companion to the mocked-mongoose suite in
 * ./conversations.test.js, which asserts filter *shape*; this one proves the
 * actual row exclusion behavior end to end.
 *
 * Bug being locked in: the per-model drill-down ignored the analytics period
 * selector, so opening a model from a "7 days" view returned the entire
 * history. The route now applies `updatedAt: { $gte: since }` derived from
 * `?period=`, mirroring the inline window pattern in routes/admin/analytics.js.
 *
 * `updatedAt` is written via the raw collection driver on purpose: the convo
 * schema has `{ timestamps: true }`, so a Mongoose `.create()` would overwrite
 * any `updatedAt` we set and we could never place a doc "older than 7 days".
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');

// Auth + capability guards are injected (same pattern as grants.spec.js) so we
// control the caller without a real JWT; the DB query itself runs for real.
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'admin1' };
    next();
  },
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));

// resolveTenantScope runs for real; a global admin (no tenantId, no ?tenantId=)
// applies no tenant filter, isolating the period behavior under test.

// Audit log write is a side effect unrelated to period filtering; stub it so the
// test does not depend on the audit collection/model chain.
jest.mock('~/server/services/AdminAuditLog', () => ({
  recordAdminAudit: jest.fn().mockResolvedValue(undefined),
}));

// The route imports getStrategyFunctions at load time, transitively pulling the
// Firebase + models chain that is not resolvable under jest. The file-streaming
// path is not exercised here.
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(() => ({})),
}));

const router = require('./conversations');

function makeApp() {
  const app = express();
  app.use('/api/admin/conversations', router);
  return app;
}

const MODEL = 'sonnet-5';
const DAY = 24 * 60 * 60 * 1000;
// A valid 24-hex ObjectId string: Conversation.user is a string, but the route
// resolves owners via User.find({ _id: { $in: [...] } }) against the real User
// model, which casts to ObjectId — a non-hex value would throw a CastError.
const OWNER_ID = 'a'.repeat(24);

let mongoServer;
let Conversation;
let Transaction;

/**
 * Insert a conversation with a controlled `updatedAt`, bypassing the schema's
 * `timestamps: true` (which would otherwise stamp "now" on a Mongoose write).
 */
async function insertConvo({ conversationId, updatedAt }) {
  await Conversation.collection.insertOne({
    conversationId,
    title: conversationId,
    model: MODEL,
    endpoint: 'anthropic',
    user: OWNER_ID,
    isArchived: false,
    tags: [],
    createdAt: updatedAt,
    updatedAt,
  });
}

/**
 * Insert a spend record with a controlled `createdAt`, bypassing the schema's
 * `timestamps: true` for the same reason as `insertConvo`. `createdAt` — not
 * `updatedAt` — is when the spend actually happened: a Transaction is an
 * immutable, write-once ledger row.
 */
async function insertTx({ conversationId, createdAt, rawAmount }) {
  await Transaction.collection.insertOne({
    user: new mongoose.Types.ObjectId(OWNER_ID),
    conversationId,
    model: MODEL,
    tokenType: 'completion',
    rawAmount,
    createdAt,
    updatedAt: createdAt,
  });
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  Conversation = mongoose.models.Conversation;
  Transaction = mongoose.models.Transaction;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await Conversation.deleteMany({});
  await Transaction.deleteMany({});
});

describe('GET /models/:model — analytics period filter (real DB)', () => {
  it('with ?period=7d, EXCLUDES a conversation older than 7 days and KEEPS a recent one', async () => {
    const now = Date.now();
    await insertConvo({ conversationId: 'recent', updatedAt: new Date(now - 2 * DAY) });
    await insertConvo({ conversationId: 'stale', updatedAt: new Date(now - 10 * DAY) });

    const res = await request(makeApp()).get(`/api/admin/conversations/models/${MODEL}?period=7d`);

    expect(res.status).toBe(200);
    const ids = res.body.conversations.map((c) => c.conversationId);
    expect(ids).toContain('recent');
    expect(ids).not.toContain('stale');
    expect(ids).toHaveLength(1);
  });

  it('omitting period defaults to 30d (keeps a 10-day-old convo, drops a 40-day-old one)', async () => {
    const now = Date.now();
    await insertConvo({ conversationId: 'within30', updatedAt: new Date(now - 10 * DAY) });
    await insertConvo({ conversationId: 'beyond30', updatedAt: new Date(now - 40 * DAY) });

    const res = await request(makeApp()).get(`/api/admin/conversations/models/${MODEL}`);

    expect(res.status).toBe(200);
    const ids = res.body.conversations.map((c) => c.conversationId);
    expect(ids).toContain('within30');
    expect(ids).not.toContain('beyond30');
    expect(ids).toHaveLength(1);
  });
});

/**
 * The list and the ranking are two different queries. Filtering only the
 * `Conversation.find` made the rows respect the period while the
 * `Transaction.aggregate` that sorts them still summed each conversation's
 * entire lifetime — so a long-running conversation with almost no spend inside
 * the window could still be presented as the period's heaviest consumer.
 *
 * The two sides filter on different fields on purpose: `updatedAt` for the
 * conversation (last activity, which is what "appeared in this period" means)
 * and `createdAt` for the transaction (when the spend was recorded — the row is
 * never updated).
 */
describe('GET /models/:model — token ranking respects the period too', () => {
  it('does not rank a conversation by spend recorded outside the window', async () => {
    const now = Date.now();
    // Both conversations are recently active, so both belong in the list.
    await insertConvo({ conversationId: 'heavy-but-old', updatedAt: new Date(now - 1 * DAY) });
    await insertConvo({ conversationId: 'light-but-recent', updatedAt: new Date(now - 1 * DAY) });

    // Old whale: almost all of its spend predates the 7-day window.
    await insertTx({
      conversationId: 'heavy-but-old',
      createdAt: new Date(now - 20 * DAY),
      rawAmount: -900_000,
    });
    await insertTx({
      conversationId: 'heavy-but-old',
      createdAt: new Date(now - 2 * DAY),
      rawAmount: -10,
    });
    // Modest, but all of it inside the window.
    await insertTx({
      conversationId: 'light-but-recent',
      createdAt: new Date(now - 2 * DAY),
      rawAmount: -500,
    });

    const res = await request(makeApp()).get(`/api/admin/conversations/models/${MODEL}?period=7d`);

    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.conversations.map((c) => [c.conversationId, c]));
    // Only in-window spend is counted.
    expect(byId['heavy-but-old'].totalTokens).toBe(10);
    expect(byId['light-but-recent'].totalTokens).toBe(500);
    // ...and the ranking follows, instead of putting the old whale on top.
    expect(res.body.conversations.map((c) => c.conversationId)).toEqual([
      'light-but-recent',
      'heavy-but-old',
    ]);
  });

  it('ignores spend belonging to conversations outside the period', async () => {
    const now = Date.now();
    await insertConvo({ conversationId: 'listed', updatedAt: new Date(now - 1 * DAY) });
    await insertConvo({ conversationId: 'stale', updatedAt: new Date(now - 10 * DAY) });
    await insertTx({
      conversationId: 'listed',
      createdAt: new Date(now - 1 * DAY),
      rawAmount: -700,
    });
    await insertTx({
      conversationId: 'stale',
      createdAt: new Date(now - 1 * DAY),
      rawAmount: -900,
    });

    const res = await request(makeApp()).get(`/api/admin/conversations/models/${MODEL}?period=7d`);

    expect(res.status).toBe(200);
    expect(res.body.conversations).toHaveLength(1);
    expect(res.body.conversations[0]).toMatchObject({
      conversationId: 'listed',
      totalTokens: 700,
    });
  });
});
