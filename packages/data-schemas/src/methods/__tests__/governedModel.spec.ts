import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import governedModelSchema from '~/schema/governedModel';
import { createGovernedModelMethods } from '../governedModel';

let mongod: MongoMemoryServer;
let methods: ReturnType<typeof createGovernedModelMethods>;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  mongoose.model('GovernedModel', governedModelSchema);
  methods = createGovernedModelMethods(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
afterEach(async () => {
  await mongoose.model('GovernedModel').deleteMany({});
});

it('creates and lists governed entries', async () => {
  await methods.createGovernedModel({
    resourceType: 'model',
    endpoint: 'anthropic',
    modelId: 'claude-opus-4',
    createdBy: new mongoose.Types.ObjectId(),
  });
  const list = await methods.listGovernedModels();
  expect(list).toHaveLength(1);
});

it('builds a resource map keyed by endpoint and endpoint::modelId', async () => {
  const m = await methods.createGovernedModel({
    resourceType: 'model',
    endpoint: 'anthropic',
    modelId: 'claude-opus-4',
    createdBy: new mongoose.Types.ObjectId(),
  });
  const e = await methods.createGovernedModel({
    resourceType: 'endpoint',
    endpoint: 'litellm',
    createdBy: new mongoose.Types.ObjectId(),
  });
  const map = await methods.getGovernedResourceMap();
  expect(map.models.get('anthropic::claude-opus-4')?.toString()).toBe(m._id.toString());
  expect(map.endpoints.get('litellm')?.toString()).toBe(e._id.toString());
});
