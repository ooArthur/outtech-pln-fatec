jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(),
}));
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Readable, Writable } = require('stream');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { streamAdminFile } = require('~/server/routes/admin/conversations');

function mockRes() {
  return {
    headers: {},
    statusCode: 200,
    body: '',
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(o) {
      this.body = o;
      return this;
    },
    end() {
      return this;
    },
  };
}

/**
 * Build a `mockRes()` that is also pipeable via `stream.pipe(streamRes)`.
 * `Readable.pipe(dest)` needs a full EventEmitter-shaped destination
 * (`on`/`once`/`emit`/`removeListener`) plus `write`/`end`, which the plain
 * `mockRes()` above doesn't provide. We layer those on top of a real `Writable` that collects
 * chunks, so assertions on headers/status still use the familiar mockRes API.
 */
function mockStreamRes(chunks) {
  const res = mockRes();
  const writable = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk);
      cb();
    },
  });
  res.on = writable.on.bind(writable);
  res.once = writable.once.bind(writable);
  res.emit = writable.emit.bind(writable);
  res.removeListener = writable.removeListener.bind(writable);
  res.write = writable.write.bind(writable);
  res.end = (...args) => writable.end(...args);
  return res;
}

describe('streamAdminFile', () => {
  let mongod;
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    require('~/db/models');
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  it('404s when the file does not exist', async () => {
    const res = mockRes();
    await streamAdminFile({ params: { file_id: 'nope' }, query: {} }, res);
    expect(res.statusCode).toBe(404);
  });

  it('streams bytes with content-type and inline disposition', async () => {
    const File = mongoose.models.File;
    await File.create({
      file_id: 'f1',
      user: new mongoose.Types.ObjectId(),
      filename: 'cat.png',
      filepath: '/images/u/cat.png',
      type: 'image/png',
      source: 'local',
      bytes: 3,
    });
    getStrategyFunctions.mockReturnValue({
      getDownloadStream: async () => Readable.from([Buffer.from('img')]),
    });
    const chunks = [];
    const streamRes = mockStreamRes(chunks);
    await streamAdminFile({ params: { file_id: 'f1' }, query: {} }, streamRes);
    // allow the pipe to flush
    await new Promise((r) => setTimeout(r, 20));
    expect(streamRes.headers['content-type']).toBe('image/png');
    expect(streamRes.headers['content-disposition']).toMatch(/^inline/);
    expect(Buffer.concat(chunks).toString()).toBe('img');
  });
});
