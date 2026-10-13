/**
 * Deleting a conversation removes the files it generated (code output, generated images) and
 * keeps uploads, other users' files and anything reused elsewhere. Real models on an
 * in-memory MongoDB, the real `processDeleteRequest`; only the storage driver is mocked.
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { FileContext, FileSources } = require('librechat-data-provider');

jest.mock('@librechat/data-schemas', () => {
  const actual = jest.requireActual('@librechat/data-schemas');
  return {
    ...actual,
    logger: { warn: jest.fn(), debug: jest.fn(), error: jest.fn(), info: jest.fn() },
  };
});

jest.mock('@librechat/api', () => {
  /* The cleanup policy is the TypeScript module under test, loaded from source through the
   * package build; everything else `process.js` needs is stubbed. */
  const actual = jest.requireActual('@librechat/api');
  return {
    collectMessageFileIds: actual.collectMessageFileIds,
    deleteGeneratedConversationFiles: actual.deleteGeneratedConversationFiles,
    sanitizeFilename: jest.fn((n) => n),
    parseText: jest.fn().mockResolvedValue({ text: '', bytes: 0 }),
    processAudioFile: jest.fn(),
  };
});

jest.mock('~/server/controllers/assistants/v2', () => ({
  addResourceFileId: jest.fn(),
  deleteResourceFileId: jest.fn(),
}));
jest.mock('~/server/controllers/assistants/helpers', () => ({ getOpenAIClient: jest.fn() }));
jest.mock('~/server/services/Tools/credentials', () => ({ loadAuthValues: jest.fn() }));

const mockDeleteFromStorage = jest.fn().mockResolvedValue(undefined);
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(() => ({
    deleteFile: (...args) => mockDeleteFromStorage(...args),
  })),
}));
jest.mock('~/server/services/Files/Audio/STTService', () => ({
  STTService: { getInstance: jest.fn() },
}));
jest.mock('~/server/services/Config', () => ({
  checkCapability: jest.fn().mockResolvedValue(true),
}));
jest.mock('~/cache', () => ({
  getLogStores: jest.fn(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn() })),
}));

jest.mock('~/models', () => {
  const mongoose = require('mongoose');
  const { createMethods } = require('@librechat/data-schemas');
  return createMethods(mongoose, { removeAllPermissions: jest.fn().mockResolvedValue(undefined) });
});

require('module-alias/register');
const db = require('~/models');
const { prepareConversationFileCleanup } = require('./conversationCleanup');

let mongoServer;
const U1 = new mongoose.Types.ObjectId().toString();
const U2 = new mongoose.Types.ObjectId().toString();
/* `saveMessage` only accepts UUID conversation ids. */
const C1 = '11111111-1111-4111-8111-111111111111';
const C2 = '22222222-2222-4222-8222-222222222222';
const C3 = '33333333-3333-4333-8333-333333333333';

const makeFile = (file_id, extra) =>
  db.createFile({
    file_id,
    user: U1,
    filename: `${file_id}.bin`,
    filepath: `/uploads/${U1}/${file_id}`,
    type: 'application/octet-stream',
    bytes: 1,
    source: FileSources.s3,
    object: 'file',
    ...extra,
  });

const makeMessage = (messageId, conversationId, extra) =>
  db.saveMessage(
    { userId: extra?.user ?? U1 },
    {
      messageId,
      conversationId,
      parentMessageId: '00000000-0000-0000-0000-000000000000',
      text: 'x',
      isCreatedByUser: false,
      ...extra,
      user: extra?.user ?? U1,
    },
    { context: 'test' },
  );

const remainingIds = async () => ((await db.getFiles({})) ?? []).map((file) => file.file_id).sort();

const req = () => ({ user: { id: U1 }, config: { fileStrategy: FileSources.s3 }, body: {} });

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  const { createModels } = require('@librechat/data-schemas');
  createModels(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  /* AuditLog (v0.8.7) é append-only: o `deleteMany` dele lança de propósito. */
  await Promise.all(
    Object.values(mongoose.models)
      .filter((model) => model.modelName !== 'AuditLog')
      .map((model) => model.deleteMany({})),
  );
  mockDeleteFromStorage.mockClear();

  await db.saveConvo({ userId: U1 }, { conversationId: C1, endpoint: 'agents' }, {});
  await db.saveConvo({ userId: U1 }, { conversationId: C2, endpoint: 'agents' }, {});

  await makeMessage('m1', C1, { isCreatedByUser: true, files: [{ file_id: 'upload-1' }] });
  await makeMessage('m2', C1, {
    /* `code-other-live` is a forged ref: the File belongs to the conversation that stays. */
    attachments: [
      { file_id: 'code-1' },
      { file_id: 'img-old' },
      { file_id: 'img-reused' },
      { file_id: 'code-other-live' },
    ],
  });
  await makeMessage('m3', C2, { isCreatedByUser: true, files: [{ file_id: 'img-reused' }] });

  await makeFile('code-1', { context: FileContext.execute_code, conversationId: C1 });
  await makeFile('code-unlinked', { context: FileContext.execute_code, conversationId: C1 });
  await makeFile('img-new', { context: FileContext.image_generation, conversationId: C1 });
  /* Images generated before this change: no conversationId on the File. */
  await makeFile('img-old', { context: FileContext.image_generation });
  await makeFile('img-reused', { context: FileContext.image_generation });
  await makeFile('code-other-live', { context: FileContext.execute_code, conversationId: C2 });
  await makeFile('upload-1', { context: FileContext.message_attachment, conversationId: C1 });
  await makeFile('in-agent', { context: FileContext.execute_code, conversationId: C1 });
  await makeFile('other-user', {
    user: U2,
    context: FileContext.execute_code,
    conversationId: C1,
  });
  await db.createAgent({
    id: 'agent_1',
    name: 'A',
    provider: 'openai',
    model: 'gpt',
    author: new mongoose.Types.ObjectId(),
    tool_resources: { execute_code: { file_ids: ['in-agent'] } },
  });
});

it('removes the generated files of the deleted conversation and keeps the rest', async () => {
  const run = await prepareConversationFileCleanup(req(), { conversationId: C1 });
  await db.deleteConvos(U1, { conversationId: C1 });
  await run();

  expect(await remainingIds()).toEqual([
    'code-other-live',
    'img-reused',
    'in-agent',
    'other-user',
    'upload-1',
  ]);
  expect(mockDeleteFromStorage.mock.calls.map(([, file]) => file.file_id).sort()).toEqual([
    'code-1',
    'code-unlinked',
    'img-new',
    'img-old',
  ]);
});

it('is idempotent: running again deletes nothing more', async () => {
  const run = await prepareConversationFileCleanup(req(), { conversationId: C1 });
  await db.deleteConvos(U1, { conversationId: C1 });
  await run();
  mockDeleteFromStorage.mockClear();

  await run();

  expect(mockDeleteFromStorage).not.toHaveBeenCalled();
  expect(await remainingIds()).toEqual([
    'code-other-live',
    'img-reused',
    'in-agent',
    'other-user',
    'upload-1',
  ]);
});

it('"delete all" removes the generated files of every conversation, keeping uploads', async () => {
  const run = await prepareConversationFileCleanup(req(), {});
  await db.deleteConvos(U1, {});
  await run();

  /* img-reused is no longer used anywhere once c2 is gone too. */
  expect(await remainingIds()).toEqual(['in-agent', 'other-user', 'upload-1']);
});

it('never fails the deletion: a storage error is only logged', async () => {
  const { logger } = require('@librechat/data-schemas');
  const run = await prepareConversationFileCleanup(req(), { conversationId: C1 });
  await db.deleteConvos(U1, { conversationId: C1 });
  jest.spyOn(db, 'getFiles').mockRejectedValueOnce(new Error('mongo down'));

  await expect(run()).resolves.toBeUndefined();
  expect(logger.warn).toHaveBeenCalledWith(
    '[conversationFileCleanup] Failed to remove generated files',
    expect.objectContaining({ error: 'mongo down' }),
  );
});

it('keeps running inside the request tenant context after the response', async () => {
  const { tenantStorage } = require('@librechat/data-schemas');
  jest.restoreAllMocks();
  const seen = [];
  const original = db.getFiles;
  jest.spyOn(db, 'getFiles').mockImplementation((...args) => {
    seen.push(tenantStorage.getStore()?.tenantId);
    return original(...args);
  });

  /* Put the seeded data in tenant tA (raw driver: bypasses the tenant guard on updates). */
  await Promise.all(
    ['Conversation', 'Message', 'File', 'Agent'].map((name) =>
      mongoose.models[name].collection.updateMany({}, { $set: { tenantId: 'tA' } }),
    ),
  );

  let run;
  await tenantStorage.run({ tenantId: 'tA', userId: U1 }, async () => {
    run = await prepareConversationFileCleanup(req(), { conversationId: C1 });
    await db.deleteConvos(U1, { conversationId: C1 });
  });
  /* The route calls the runner inside the request context; reproduce that here. */
  await tenantStorage.run({ tenantId: 'tA', userId: U1 }, () => run());

  expect(seen.length).toBeGreaterThan(0);
  expect(new Set(seen)).toEqual(new Set(['tA']));
  expect(await remainingIds()).not.toContain('code-1');
});

it('a fork keeps the file until the last chat that references it is deleted', async () => {
  /* Fork of C1: copies the messages (refs), not the File, which keeps conversationId C1. */
  await db.saveConvo({ userId: U1 }, { conversationId: C3, endpoint: 'agents' }, {});
  await makeMessage('m-fork', C3, { attachments: [{ file_id: 'code-1' }] });

  let run = await prepareConversationFileCleanup(req(), { conversationId: C1 });
  await db.deleteConvos(U1, { conversationId: C1 });
  await run();
  expect(await remainingIds()).toContain('code-1');

  run = await prepareConversationFileCleanup(req(), { conversationId: C3 });
  await db.deleteConvos(U1, { conversationId: C3 });
  await run();
  expect(await remainingIds()).not.toContain('code-1');
  /* The forged ref to the file of C2 (still alive) never reaches it. */
  expect(await remainingIds()).toContain('code-other-live');
});
