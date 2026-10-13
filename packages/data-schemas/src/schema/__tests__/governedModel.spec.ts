import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IGovernedModel } from '~/types/governedModel';
import governedModelSchema from '../governedModel';

let mongod: MongoMemoryServer;
let GovernedModel: mongoose.Model<IGovernedModel>;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  GovernedModel = mongoose.model('GovernedModel', governedModelSchema);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await GovernedModel.deleteMany({});
});

it('persists a governed model entry with an ObjectId', async () => {
  const doc = await GovernedModel.create({
    resourceType: 'model',
    endpoint: 'anthropic',
    modelId: 'claude-opus-4',
    label: 'Claude Opus',
    createdBy: new mongoose.Types.ObjectId(),
  });
  expect(doc._id).toBeInstanceOf(mongoose.Types.ObjectId);
  expect(doc.resourceType).toBe('model');
  expect(doc.modelId).toBe('claude-opus-4');
});

it('allows an endpoint-level entry without modelId', async () => {
  const doc = await GovernedModel.create({
    resourceType: 'endpoint',
    endpoint: 'litellm',
    createdBy: new mongoose.Types.ObjectId(),
  });
  expect(doc.resourceType).toBe('endpoint');
  expect(doc.modelId).toBeUndefined();
});
