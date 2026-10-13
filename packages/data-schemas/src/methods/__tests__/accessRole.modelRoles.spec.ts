import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import accessRoleSchema from '~/schema/accessRole';
import { createAccessRoleMethods } from '../accessRole';

let mongod: MongoMemoryServer;
let methods: ReturnType<typeof createAccessRoleMethods>;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  mongoose.model('AccessRole', accessRoleSchema);
  methods = createAccessRoleMethods(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

it('seeds model and endpoint access roles', async () => {
  await methods.seedDefaultRoles();
  const viewer = await methods.findRoleByIdentifier('model_viewer');
  const owner = await methods.findRoleByIdentifier('model_owner');
  expect(viewer?.resourceType).toBe('model');
  expect(viewer?.permBits).toBe(1);
  expect(owner?.permBits).toBe(15);
  const epViewer = await methods.findRoleByIdentifier('endpoint_viewer');
  expect(epViewer?.resourceType).toBe('endpoint');
});
