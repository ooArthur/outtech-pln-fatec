/**
 * AI Hub: PATCH /api/share/:shareId/files — turn a link's files on/off WITHOUT rotating
 * the link nor republishing the conversation, on top of the upstream file snapshot
 * (#13740). Real router, real models and tenant plugin on an in-memory MongoDB. Stubbed:
 * authentication (tenant context like requireJwtAuth), the shared-link ACL gate
 * (upstream, covered by its own specs), the role permission check (switchable), the app
 * config, the storage stream and `@librechat/api` (only what share.js imports).
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { tenantStorage } = require('@librechat/data-schemas');
const { Constants, FileSources } = require('librechat-data-provider');

const mockSnapshotEnabled = jest.fn(() => true);
/* SHARED_LINKS:CREATE of the caller's role (`generateCheckAccess` in share.js). */
const mockCanCreate = jest.fn(() => true);
const mockCreatePreflight = jest.fn((...args) =>
  jest.requireActual('@librechat/api').createShareContentPreflight(...args),
);
/* Mock parcial: `~/models` (carregado por share.js) também importa de `@librechat/api`
 * (cache de violações, preço de cobrança etc.). Só o que share.js usa é substituído. */
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  isEnabled: jest.fn((v) => v === true || v === 'true'),
  generateCheckAccess: jest.fn(
    () => (_req, res, next) =>
      mockCanCreate() ? next() : res.status(403).json({ message: 'Forbidden' }),
  ),
  createShareContentPreflight: (...args) => mockCreatePreflight(...args),
  grantCreationPermissions: jest.fn(async () => undefined),
  ensureLinkPermissions: jest.fn(),
  isFileSnapshotEnabled: (...args) => mockSnapshotEnabled(...args),
  isFileSnapshotKillSwitchActive: jest.fn(() => false),
  buildSharedLinkStartupPayload: jest.fn(),
  deleteSharedLinkWithCleanup: jest.fn(),
  updateSharedLinkPermissionsExpiration: jest.fn(async () => undefined),
  isActiveExpirationDate: jest.fn((d) => d instanceof Date && d > new Date()),
  getSharedLinkExpiration: jest.fn(async () => undefined),
}));

/* The viewer is chosen per request through headers (test only). */
const withTenant = (req, res, next) => {
  const id = req.headers['x-test-user'];
  if (!id) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  req.user = { id, tenantId: req.headers['x-test-tenant'] || undefined };
  const { tenantStorage } = require('@librechat/data-schemas');
  return tenantStorage.run({ tenantId: req.user.tenantId, userId: id }, () => next());
};
jest.mock(
  '~/server/middleware/requireJwtAuth',
  () => (req, res, next) => withTenant(req, res, next),
);
jest.mock(
  '~/server/middleware/optionalJwtAuth',
  () => (req, res, next) => withTenant(req, res, next),
);
jest.mock('~/server/middleware/optionalShareFileAuth', () => (_req, _res, next) => next());
jest.mock('~/server/middleware/canAccessSharedLink', () => (_req, _res, next) => next());
jest.mock('~/server/middleware/config/app', () => (req, _res, next) => {
  req.config = {};
  next();
});
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn(async () => ({})) }));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(() => ({
    getDownloadStream: jest.fn(async () =>
      // require dentro da factory: o jest.mock é içado e não pode usar variável de fora.
      require('stream').Readable.from([Buffer.from('png-bytes')]),
    ),
  })),
}));

let mongoServer;
let app;
const OWNER = new mongoose.Types.ObjectId().toString();
const OTHER = new mongoose.Types.ObjectId().toString();
const CONVO = '11111111-1111-4111-8111-111111111111';
const FILE = 'chart-1';

const as = (user, tenant = 'tA') => ({ 'x-test-user': user, 'x-test-tenant': tenant });
const inTenant = (tenantId, fn) => tenantStorage.run({ tenantId, userId: 'seed' }, fn);

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  const { createModels } = require('@librechat/data-schemas');
  createModels(mongoose);
  app = express();
  app.use(express.json());
  app.use('/api/share', require('../share'));
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  mockSnapshotEnabled.mockReturnValue(true);
  mockCanCreate.mockReturnValue(true);
  mockCreatePreflight.mockClear();
  /* AuditLog (v0.8.7) é append-only: o `deleteMany` dele lança de propósito. */
  await Promise.all(
    Object.values(mongoose.models)
      .filter((model) => model.modelName !== 'AuditLog')
      .map((model) => model.deleteMany({})),
  );
  await inTenant('tA', async () => {
    await mongoose.models.File.create({
      file_id: FILE,
      user: OWNER,
      filename: 'chart.png',
      filepath: `/images/${OWNER}/chart.png`,
      type: 'image/png',
      bytes: 9,
      object: 'file',
      usage: 0,
      source: FileSources.local,
    });
    await mongoose.models.Conversation.create({
      conversationId: CONVO,
      user: OWNER,
      title: 'Chart',
      endpoint: 'agents',
    });
    await mongoose.models.Message.create({
      messageId: 'm1',
      conversationId: CONVO,
      user: OWNER,
      text: 'here',
      isCreatedByUser: false,
      parentMessageId: Constants.NO_PARENT,
      attachments: [{ file_id: FILE, filepath: `/images/${OWNER}/chart.png` }],
    });
  });
});

const createShare = (body = {}) =>
  request(app).post(`/api/share/${CONVO}`).set(as(OWNER)).send(body);
const toggle = (shareId, body, headers = as(OWNER)) =>
  request(app).patch(`/api/share/${shareId}/files`).set(headers).send(body);
const getFile = (shareId) => request(app).get(`/api/share/${shareId}/files/${FILE}`).set(as(OTHER));
const readShare = (shareId) => request(app).get(`/api/share/${shareId}`).set(as(OTHER));

describe('PATCH /api/share/:shareId/files', () => {
  it('turns files off and on keeping the link already sent out', async () => {
    const { shareId } = (await createShare()).body;
    expect((await getFile(shareId)).status).toBe(200);

    const off = await toggle(shareId, { snapshotFiles: false });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ shareId, conversationId: CONVO, snapshotFiles: false });
    expect((await getFile(shareId)).status).toBe(404);
    expect((await readShare(shareId)).body.messages[0]).not.toHaveProperty('attachments');

    const on = await toggle(shareId, { snapshotFiles: true });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ shareId, snapshotFiles: true });
    const file = await getFile(shareId);
    expect(file.status).toBe(200);
    expect(file.headers['x-content-type-options']).toBe('nosniff');
    const shared = (await readShare(shareId)).body;
    expect(shared.messages[0].attachments[0].filepath).toBe(`/api/share/${shareId}/files/${FILE}`);
  });

  it('GET /link reports the stored choice', async () => {
    const { shareId } = (await createShare()).body;
    await toggle(shareId, { snapshotFiles: false });
    const link = await request(app).get(`/api/share/link/${CONVO}`).set(as(OWNER));
    expect(link.body).toMatchObject({ shareId, snapshotFiles: false });
  });

  it('400 for a non-boolean value', async () => {
    const { shareId } = (await createShare()).body;
    expect((await toggle(shareId, { snapshotFiles: 'yes' })).status).toBe(400);
    expect((await toggle(shareId, {})).status).toBe(400);
  });

  it('403 to turn on when the admin disabled file snapshots; turning off still works', async () => {
    const { shareId } = (await createShare()).body;
    mockSnapshotEnabled.mockReturnValue(false);

    expect((await toggle(shareId, { snapshotFiles: true })).status).toBe(403);
    expect((await toggle(shareId, { snapshotFiles: false })).status).toBe(200);
  });

  it('404 for a link of another user (and nothing changes)', async () => {
    const { shareId } = (await createShare()).body;

    expect((await toggle(shareId, { snapshotFiles: false }, as(OTHER))).status).toBe(404);
    expect((await getFile(shareId)).status).toBe(200);
  });

  it('404 for the same owner id under another tenant', async () => {
    const { shareId } = (await createShare()).body;

    expect((await toggle(shareId, { snapshotFiles: false }, as(OWNER, 'tB'))).status).toBe(404);
    expect((await getFile(shareId)).status).toBe(200);
  });

  it('an expired link is neither toggled nor serves files', async () => {
    const { shareId } = (await createShare()).body;
    await mongoose.models.SharedLink.collection.updateOne(
      { shareId },
      { $set: { expiredAt: new Date(Date.now() - 1000) } },
    );

    expect((await toggle(shareId, { snapshotFiles: true })).status).toBe(404);
    expect((await getFile(shareId)).status).toBe(404);
  });

  it('a link created with files off serves nothing until turned on', async () => {
    const { shareId } = (await createShare({ snapshotFiles: false })).body;
    expect((await getFile(shareId)).status).toBe(404);

    await toggle(shareId, { snapshotFiles: true });
    expect((await getFile(shareId)).status).toBe(200);
  });

  /* v0.8.8 (#14712): the upstream PATCH keeps the `shareId` too, but republishes the
   * conversation. The files switch must not change what the link shows. */
  it('the switch keeps the frozen messages; the upstream PATCH /:shareId republishes them', async () => {
    const { shareId } = (await createShare()).body;
    await inTenant('tA', () =>
      mongoose.models.Message.create({
        messageId: 'm2',
        conversationId: CONVO,
        user: OWNER,
        text: 'after the link',
        isCreatedByUser: true,
        parentMessageId: 'm1',
      }),
    );
    const texts = async () => (await readShare(shareId)).body.messages.map((m) => m.text);

    await toggle(shareId, { snapshotFiles: false });
    await toggle(shareId, { snapshotFiles: true });
    expect(await texts()).toEqual(['here']);

    const res = await request(app).patch(`/api/share/${shareId}`).set(as(OWNER)).send({});
    expect(res.status).toBe(200);
    expect(res.body.shareId).toBe(shareId);
    expect(await texts()).toEqual(['here', 'after the link']);
  });

  it('turning on needs SHARED_LINKS:CREATE; turning off (retracting) does not', async () => {
    const { shareId } = (await createShare()).body;
    mockCanCreate.mockReturnValue(false);

    expect((await toggle(shareId, { snapshotFiles: false })).status).toBe(200);
    expect((await toggle(shareId, { snapshotFiles: true })).status).toBe(403);
    expect((await getFile(shareId)).status).toBe(404);
  });

  it('turning on runs the share content preflight and a block keeps the files off', async () => {
    const { ContentFilterError } = jest.requireActual('@librechat/api');
    const { shareId } = (await createShare({ snapshotFiles: false })).body;
    mockCreatePreflight.mockClear();
    mockCreatePreflight.mockImplementationOnce(() => async () => {
      throw new ContentFilterError({
        detectorId: 'test',
        ruleId: 'test',
        label: 'blocked file',
        source: 'file',
        field: 'name',
        provenance: 'user',
        fragmentId: 'file.name',
        fragmentPath: '/files/0/name',
      });
    });

    const res = await toggle(shareId, { snapshotFiles: true });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'content_filter_block', source: 'file' });
    expect(mockCreatePreflight).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ snapshotFiles: true, sharedFileMetadata: true }),
    );
    expect((await getFile(shareId)).status).toBe(404);
  });

  it('turning off builds no preflight', async () => {
    const { shareId } = (await createShare()).body;
    mockCreatePreflight.mockClear();

    expect((await toggle(shareId, { snapshotFiles: false })).status).toBe(200);
    expect(mockCreatePreflight).not.toHaveBeenCalled();
  });
});
