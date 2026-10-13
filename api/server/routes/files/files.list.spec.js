/**
 * GET /api/files with S3: the listed URLs are signed for the response only. The stored
 * `filepath` is never rewritten (it used to be, for every S3 file every 30 min, while the
 * response still carried the stale URL).
 */
const express = require('express');
const request = require('supertest');
const { FileSources } = require('librechat-data-provider');

const mockGetFiles = jest.fn();
const mockBatchUpdateFiles = jest.fn();
jest.mock('~/models', () => ({
  getFiles: (...args) => mockGetFiles(...args),
  batchUpdateFiles: (...args) => mockBatchUpdateFiles(...args),
}));

const mockSignS3FileUrls = jest.fn();
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  signS3FileUrls: (...args) => mockSignS3FileUrls(...args),
  refreshS3FileUrls: jest.fn(() => {
    throw new Error('GET /api/files must not persist signed URLs');
  }),
}));

jest.mock('~/server/services/Files/process', () => ({
  processDeleteRequest: jest.fn(),
  filterFile: jest.fn(),
  processFileUpload: jest.fn(),
  processAgentFileUpload: jest.fn(),
}));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(() => ({})),
}));
jest.mock('~/server/controllers/assistants/helpers', () => ({ getOpenAIClient: jest.fn() }));
jest.mock('~/server/services/Tools/credentials', () => ({ loadAuthValues: jest.fn() }));
jest.mock('sharp', () => jest.fn());

const router = require('./files');

const stored = {
  file_id: 'f-1',
  user: 'u-1',
  source: FileSources.s3,
  filepath: 'https://b.s3.us-east-1.amazonaws.com/t/tA/images/u-1/f-1.webp?X-Amz-Signature=old',
};
const signed = { ...stored, filepath: stored.filepath.replace('old', 'fresh') };

const makeApp = (fileStrategy) => {
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: 'u-1' };
    req.config = { fileStrategy };
    next();
  });
  app.use('/files', router);
  return app;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetFiles.mockResolvedValue([stored]);
  mockSignS3FileUrls.mockResolvedValue({ files: [signed], signed: [signed] });
});

it('returns freshly signed URLs and writes nothing', async () => {
  const res = await request(makeApp(FileSources.s3)).get('/files');

  expect(res.status).toBe(200);
  expect(res.body).toEqual([signed]);
  expect(mockSignS3FileUrls).toHaveBeenCalledWith([stored], 60);
  expect(mockBatchUpdateFiles).not.toHaveBeenCalled();
});

it('signs on every request (no 30-minute gate)', async () => {
  const app = makeApp(FileSources.s3);
  await request(app).get('/files');
  await request(app).get('/files');

  expect(mockSignS3FileUrls).toHaveBeenCalledTimes(2);
});

it('still lists the files when signing fails', async () => {
  mockSignS3FileUrls.mockRejectedValue(new Error('no credentials'));

  const res = await request(makeApp(FileSources.s3)).get('/files');

  expect(res.status).toBe(200);
  expect(res.body).toEqual([stored]);
});

it('does not sign for other strategies', async () => {
  const res = await request(makeApp(FileSources.local)).get('/files');

  expect(res.body).toEqual([stored]);
  expect(mockSignS3FileUrls).not.toHaveBeenCalled();
});
