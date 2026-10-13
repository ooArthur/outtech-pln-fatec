process.env.TENANT_ISOLATION_STRICT = 'true';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { runWithTenantContext } = require('@librechat/api');
const { runAsSystem } = require('@librechat/data-schemas');
const { User, Group } = require('~/db/models');
const { getScimServices } = require('./services');

const BASE_URL = 'http://test/scim/v2';

describe('B-7 Fase 3 — token SCIM compartilhado em strict mode', () => {
  let mongod;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  }, 30000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
    delete process.env.TENANT_ISOLATION_STRICT;
  });

  beforeEach(async () => {
    await runAsSystem(async () => {
      await User.deleteMany({});
      await Group.deleteMany({});
    });
    delete process.env.TENANT_DOMAIN_MAP;
    delete process.env.TENANT_GROUP_MAP;
  });

  function runInTenantContext(tenantId, fn) {
    return new Promise((resolve, reject) => {
      runWithTenantContext({ tenantId }, () => {
        fn().then(resolve, reject);
      });
    });
  }

  it('mantém B/C/G funcionais sem afrouxar o strict isolation', async () => {
    process.env.TENANT_GROUP_MAP = '{"grupo-mapeado":"tenant-mapeado"}';
    const [tenantless, cross] = await runAsSystem(
      async () =>
        await User.create([
          { provider: 'local', email: 'tenantless-strict@example.com' },
          { provider: 'local', email: 'cross-strict@example.com', tenantId: 'outro' },
        ]),
    );

    const mapped = await getScimServices().groups.create(
      {
        displayName: 'grupo-mapeado',
        externalId: 'ext-mapped-strict',
        members: [{ value: tenantless._id.toString() }, { value: cross._id.toString() }],
      },
      BASE_URL,
    );
    const unresolved = await getScimServices().groups.create(
      {
        displayName: 'grupo-sem-mapa',
        externalId: 'ext-unresolved-strict',
        members: [{ value: cross._id.toString() }],
      },
      BASE_URL,
    );

    const result = await runAsSystem(async () => ({
      mapped: await Group.findById(mapped.resource.id).lean(),
      unresolved: await Group.findById(unresolved.resource.id).lean(),
      tenantless: await User.findById(tenantless._id).lean(),
    }));
    expect(result.mapped.tenantId).toBe('tenant-mapeado');
    expect(result.mapped.memberIds).toEqual([tenantless._id.toString()]);
    expect(result.tenantless.tenantId).toBe('tenant-mapeado');
    expect(result.unresolved.tenantId).toBeUndefined();
    expect(result.unresolved.memberIds).toEqual([cross._id.toString()]);
  });

  it('permite read, update e delete de grupo para token compartilhado', async () => {
    process.env.TENANT_GROUP_MAP =
      '{"grupo-inicial":"tenant-mapeado","grupo-patch":"tenant-mapeado","grupo-replace":"tenant-mapeado"}';
    const created = await getScimServices().groups.create(
      { displayName: 'grupo-inicial', externalId: 'ext-shared-crud', members: [] },
      BASE_URL,
    );
    const id = created.resource.id;

    await expect(getScimServices().groups.get(id, BASE_URL)).resolves.toMatchObject({ id });
    await expect(getScimServices().groups.list({ baseUrl: BASE_URL })).resolves.toMatchObject({
      totalResults: 1,
    });
    await expect(
      getScimServices().groups.patch(
        id,
        [{ op: 'replace', path: 'displayName', value: 'grupo-patch' }],
        BASE_URL,
      ),
    ).resolves.toMatchObject({ displayName: 'grupo-patch' });
    await expect(
      getScimServices().groups.replace(
        id,
        { displayName: 'grupo-replace', externalId: 'ext-shared-crud', members: [] },
        BASE_URL,
      ),
    ).resolves.toMatchObject({ displayName: 'grupo-replace' });

    await expect(getScimServices().groups.remove(id)).resolves.toBeUndefined();
    await expect(runAsSystem(async () => await Group.findById(id).lean())).resolves.toBeNull();
  });

  it('mantém token scoped isolado e nega grupo de outro tenant', async () => {
    const [own, cross] = await runAsSystem(
      async () =>
        await Group.create([
          {
            name: 'grupo-own',
            source: 'scim',
            idOnTheSource: 'ext-own',
            tenantId: 'tenant-own',
            memberIds: [],
          },
          {
            name: 'grupo-cross',
            source: 'scim',
            idOnTheSource: 'ext-cross',
            tenantId: 'tenant-cross',
            memberIds: [],
          },
        ]),
    );

    const result = await runInTenantContext('tenant-own', async () => {
      const ownResource = await getScimServices().groups.get(own._id.toString(), BASE_URL);
      const list = await getScimServices().groups.list({ baseUrl: BASE_URL });
      const crossError = await getScimServices()
        .groups.get(cross._id.toString(), BASE_URL)
        .then(
          () => null,
          (error) => error,
        );
      return { ownResource, list, crossError };
    });

    expect(result.ownResource.id).toBe(own._id.toString());
    expect(result.list.totalResults).toBe(1);
    expect(result.list.Resources).toHaveLength(1);
    expect(result.list.Resources[0].id).toBe(own._id.toString());
    expect(result.crossError).toMatchObject({ status: 404 });
  });
});
