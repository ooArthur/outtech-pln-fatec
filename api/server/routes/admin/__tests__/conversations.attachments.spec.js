const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

describe('admin conversations — attachments mapping', () => {
  let mongod;
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    require('~/db/models'); // registers Message/Conversation models
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  it('maps a message attachment to the limited admin shape', async () => {
    const Message = mongoose.models.Message;
    await Message.create({
      messageId: 'm1',
      conversationId: 'c1',
      user: 'u1',
      isCreatedByUser: false,
      text: '',
      attachments: [
        {
          file_id: 'f1',
          filename: 'cat.png',
          filepath: '/images/u1/cat.png',
          type: 'image/png',
          width: 512,
          height: 512,
          secret: 'should-not-leak',
        },
      ],
    });
    // The handler's mapping is exported for unit testing:
    const { mapMessageAttachments } = require('~/server/routes/admin/conversations');
    const out = mapMessageAttachments(await Message.findOne({ messageId: 'm1' }).lean());
    expect(out).toEqual([
      { file_id: 'f1', filename: 'cat.png', type: 'image/png', width: 512, height: 512 },
    ]);
    expect(JSON.stringify(out)).not.toContain('secret');
    expect(JSON.stringify(out)).not.toContain('filepath');
  });
});
