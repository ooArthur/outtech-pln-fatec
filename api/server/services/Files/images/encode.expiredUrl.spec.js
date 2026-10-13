/**
 * Gate for not re-signing/persisting `filepath` on `GET /api/files` (F4): an S3 image whose
 * persisted signed URL has expired must still reach the model. `encodeAndFormat` reads blob
 * storage through the strategy stream (server credentials) and never fetches the URL itself.
 * The key extraction that ignores the stale signature is covered in
 * `packages/api/src/storage/s3/__tests__/crud.test.ts` (getS3FileStream).
 */
const { Readable } = require('stream');
const { FileSources, VisionModes } = require('librechat-data-provider');

const mockGetDownloadStream = jest.fn();
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(() => ({
    prepareImagePayload: jest.fn(),
    getDownloadStream: (...args) => mockGetDownloadStream(...args),
  })),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  logAxiosError: jest.fn(),
  validateImage: jest.fn(async () => ({ isValid: true })),
}));

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return Object.assign(actual, { get: jest.fn() });
});

const axios = require('axios');
const { encodeAndFormat } = require('./encode');

const expiredUrl =
  'https://app-files.s3.us-east-1.amazonaws.com/t/tA/images/user-1/img-1.webp' +
  '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20260101T000000Z&X-Amz-Expires=120' +
  '&X-Amz-SignedHeaders=host&X-Amz-Signature=stale';

it('sends an S3 image with an expired filepath to the model, read via the storage stream', async () => {
  const bytes = Buffer.from('fake-webp-bytes');
  mockGetDownloadStream.mockResolvedValue(Readable.from([bytes]));
  const req = { body: {}, config: {} };
  const file = {
    file_id: 'img-1',
    source: FileSources.s3,
    type: 'image/webp',
    filename: 'img-1.webp',
    filepath: expiredUrl,
    height: 512,
    width: 512,
  };

  const result = await encodeAndFormat(req, [file], { provider: 'openAI' }, VisionModes.agents);

  expect(mockGetDownloadStream).toHaveBeenCalledWith(req, expiredUrl);
  expect(axios.get).not.toHaveBeenCalled();
  expect(result.image_urls).toHaveLength(1);
  expect(result.image_urls[0].image_url.url).toBe(
    `data:image/webp;base64,${bytes.toString('base64')}`,
  );
});
