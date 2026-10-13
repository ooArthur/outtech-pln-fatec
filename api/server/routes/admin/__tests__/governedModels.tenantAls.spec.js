const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const {
  createModels,
  createMethods,
  tenantStorage: mockTenantStorage,
} = require('@librechat/data-schemas');
const { PermissionBits } = require('librechat-data-provider');
const { createModelAccess } = require('@librechat/api');

/**
 * Fase 0 — o teste que faltava.
 *
 * ⚠️ Por que os testes anteriores não pegaram o bug: `applyTenantIsolation` só filtra
 * quando existe contexto ALS (`if (!tenantId ...) return;`). Chamando o Mongoose direto,
 * fora do Express, `tenantContextMiddleware` nunca roda, o filtro nunca liga, e a falha
 * fica invisível. Este arquivo roda a rota administrativa **através do Express** e a
 * leitura do chat **dentro de `tenantStorage.run`**, que é o que reproduz produção.
 *
 * Critério de aceite deste arquivo: ele tem que ficar VERMELHO sem as correções de
 * tenant explícito no cadastro e de carimbo do tenant no grant. Se passar sem elas, o
 * harness está errado e não prova nada.
 */

let mongod;
let methods;
let mockCurrentUser;

const TENANT = 'tenante';
const OTHER_TENANT = 'tenantf';
const ENDPOINT = 'AcmeAI';
const RESTRICTED = 'tenante-claude-sonnet-5';
const OPEN = 'tenante-claude-haiku';

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockCurrentUser;
    const tenantId = req.user?.tenantId;
    if (!tenantId) {
      /** Admin global: sem contexto de tenant, igual em produção. */
      next();
      return;
    }
    mockTenantStorage.run({ tenantId }, () => next());
  },
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));

/** TENANT_DOMAIN_MAP alimenta `getKnownTenantIds`, que valida a escolha do admin global. */
process.env.TENANT_DOMAIN_MAP = JSON.stringify({
  'tenante.test': TENANT,
  'tenantf.test': OTHER_TENANT,
});

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await Promise.all(
    ['User', 'Group', 'AclEntry', 'GovernedModel', 'AccessRole'].map((name) =>
      mongoose.models[name]?.deleteMany({}),
    ),
  );
});

const app = () => {
  const router = require('../governedModels');
  const a = express();
  a.use(express.json());
  a.use('/api/admin/governed-models', router);
  return a;
};

const asGlobalAdmin = () => {
  mockCurrentUser = { id: new mongoose.Types.ObjectId().toString(), role: 'ADMIN', tenantId: '' };
};

const createUser = (email, tenantId = TENANT) =>
  mongoose.models.User.create({ email, name: email, provider: 'local', tenantId });

/** Leitura do chat, com o contexto ALS que `requireJwtAuth` monta em produção. */
const visibleModels = (user) =>
  mockTenantStorage.run({ tenantId: user.tenantId }, async () => {
    const access = createModelAccess({
      getGovernedResourceMap: methods.getGovernedResourceMap,
      getUserPrincipals: methods.getUserPrincipals,
      getEffectivePermissionsForResources: methods.getEffectivePermissionsForResources,
    });
    const out = await access.filterModelsByAccess(
      { [ENDPOINT]: [RESTRICTED, OPEN] },
      {
        id: user._id.toString(),
        role: 'USER',
        tenantId: user.tenantId,
      },
    );
    return out[ENDPOINT] ?? [];
  });

/** O papel de acesso precisa existir para o grant resolver `permBits`. */
const seedViewerRole = () =>
  mongoose.models.AccessRole.create({
    accessRoleId: 'model_viewer',
    name: 'Model Viewer',
    resourceType: 'model',
    permBits: PermissionBits.VIEW,
  });

describe('governança de modelo criada por admin global, lida com contexto de tenant', () => {
  beforeEach(async () => {
    asGlobalAdmin();
    await seedViewerRole();
  });

  it('exige que o admin global escolha a empresa ao cadastrar', async () => {
    const res = await request(app())
      .post('/api/admin/governed-models')
      .send({ resourceType: 'model', endpoint: ENDPOINT, modelId: RESTRICTED });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/tenantId is required for global admins/);
  });

  it('rejeita empresa desconhecida', async () => {
    const res = await request(app()).post('/api/admin/governed-models').send({
      resourceType: 'model',
      endpoint: ENDPOINT,
      modelId: RESTRICTED,
      tenantId: 'empresa-que-nao-existe',
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/known tenant/);
  });

  it('grava a entrada na empresa escolhida, não global', async () => {
    const res = await request(app()).post('/api/admin/governed-models').send({
      resourceType: 'model',
      endpoint: ENDPOINT,
      modelId: RESTRICTED,
      tenantId: TENANT,
    });

    expect(res.status).toBe(201);
    const saved = await mongoose.models.GovernedModel.findById(res.body.entry._id).lean();
    expect(saved.tenantId).toBe(TENANT);
  });

  /**
   * O CENÁRIO DO INCIDENTE, ponta a ponta e com o filtro de isolamento ativo.
   */
  it('restringe de verdade: quem está no grupo vê, quem está fora não', async () => {
    const inGroup = await createUser('dentro@tenante.test');
    const outOfGroup = await createUser('fora@tenante.test');
    const group = await methods.createGroup({
      name: 'Analistas',
      source: 'local',
      tenantId: TENANT,
    });
    await methods.addUserToGroup(inGroup._id, group._id);

    const created = await request(app()).post('/api/admin/governed-models').send({
      resourceType: 'model',
      endpoint: ENDPOINT,
      modelId: RESTRICTED,
      tenantId: TENANT,
    });
    expect(created.status).toBe(201);

    const granted = await request(app())
      .post(`/api/admin/governed-models/${created.body.entry._id}/grant`)
      .send({
        principalType: 'group',
        principalId: group._id.toString(),
        accessRoleId: 'model_viewer',
      });
    expect(granted.status).toBe(200);

    /** O grant tem que carregar o tenant do RECURSO, senão fica invisível na leitura. */
    const acl = await mongoose.models.AclEntry.findOne({
      resourceId: created.body.entry._id,
    }).lean();
    expect(acl.tenantId).toBe(TENANT);

    await expect(visibleModels(inGroup)).resolves.toEqual([RESTRICTED, OPEN]);
    await expect(visibleModels(outOfGroup)).resolves.toEqual([OPEN]);
  });

  it('revoga na hora, e o revoke do admin global acha a entrada para apagar', async () => {
    const user = await createUser('membro@tenante.test');
    const group = await methods.createGroup({
      name: 'Analistas',
      source: 'local',
      tenantId: TENANT,
    });
    await methods.addUserToGroup(user._id, group._id);

    const created = await request(app()).post('/api/admin/governed-models').send({
      resourceType: 'model',
      endpoint: ENDPOINT,
      modelId: RESTRICTED,
      tenantId: TENANT,
    });
    await request(app()).post(`/api/admin/governed-models/${created.body.entry._id}/grant`).send({
      principalType: 'group',
      principalId: group._id.toString(),
      accessRoleId: 'model_viewer',
    });

    await expect(visibleModels(user)).resolves.toEqual([RESTRICTED, OPEN]);

    const revoked = await request(app())
      .post(`/api/admin/governed-models/${created.body.entry._id}/revoke`)
      .send({ principalType: 'group', principalId: group._id.toString() });
    expect(revoked.status).toBe(200);
    /** Prova que o delete realmente casou — `ok: true` sozinho esconderia um no-op. */
    expect(revoked.body.deletedCount).toBe(1);

    await expect(
      mongoose.models.AclEntry.countDocuments({ resourceId: created.body.entry._id }),
    ).resolves.toBe(0);
    await expect(visibleModels(user)).resolves.toEqual([OPEN]);
  });

  it('esconde de outra empresa o modelo governado pela Tenante', async () => {
    const other = await createUser('alguem@tenantf.test', OTHER_TENANT);
    const created = await request(app()).post('/api/admin/governed-models').send({
      resourceType: 'model',
      endpoint: ENDPOINT,
      modelId: RESTRICTED,
      tenantId: TENANT,
    });
    await request(app())
      .post(`/api/admin/governed-models/${created.body.entry._id}/grant`)
      .send({
        principalType: 'group',
        principalId: new mongoose.Types.ObjectId().toString(),
        accessRoleId: 'model_viewer',
      })
      .catch(() => undefined);

    /**
     * O modelo é governado pela Tenante, então para a Tenantf ele é modelo de outra
     * empresa: nega, não abre. Falhar aberto aqui era exatamente o vazamento
     * cross-tenant — o nome do modelo em produção é prefixado pela empresa dona
     * (95 de 96 no catálogo), logo negar não tira acesso legítimo de ninguém.
     */
    await expect(visibleModels(other)).resolves.toEqual([OPEN]);
  });
});

describe('admin de tenant', () => {
  beforeEach(async () => {
    mockCurrentUser = {
      id: new mongoose.Types.ObjectId().toString(),
      role: 'ADMIN',
      tenantId: TENANT,
    };
    await seedViewerRole();
  });

  it('não precisa mandar tenantId — vai o dele', async () => {
    const res = await request(app())
      .post('/api/admin/governed-models')
      .send({ resourceType: 'model', endpoint: ENDPOINT, modelId: RESTRICTED });

    expect(res.status).toBe(201);
    const saved = await mongoose.models.GovernedModel.findById(res.body.entry._id).lean();
    expect(saved.tenantId).toBe(TENANT);
  });

  it('não pode cadastrar em outra empresa', async () => {
    const res = await request(app()).post('/api/admin/governed-models').send({
      resourceType: 'model',
      endpoint: ENDPOINT,
      modelId: RESTRICTED,
      tenantId: OTHER_TENANT,
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/cannot differ from the authenticated tenant/);
  });
});
