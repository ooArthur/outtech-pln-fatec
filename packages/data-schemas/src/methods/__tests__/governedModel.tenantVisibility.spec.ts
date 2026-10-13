import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createGovernedModelMethods } from '../governedModel';
import governedModelSchema from '~/schema/governedModel';

/**
 * Fase 0f — vazamento de segmentação por grupo.
 *
 * Reprodução do incidente relatado pelo dono (grupo criado, modelo restrito ao
 * grupo, usuário de teste fora do grupo continuou vendo o modelo no chat).
 *
 * A causa raiz **não** é a checagem de pertencimento ao grupo: é a resolução da
 * governança antes dela. `getGovernedResourceMap(tenantId)` filtra por igualdade
 * exata de `tenantId`. Uma entrada criada por admin global é gravada com
 * `tenantId: undefined` (`api/server/routes/admin/governedModels.js` grava
 * `tenantId: req.user.tenantId`) e, por isso, **não é encontrada** na consulta de
 * um usuário que tem tenant.
 *
 * `resolveGovernance` (`packages/api/src/acl/modelAccess.ts`) trata mapa vazio
 * como "nada governado" e libera tudo — então a restrição nunca é consultada, e
 * o filtro de grupo nunca chega a rodar. Falha aberta, silenciosa.
 */

let mongod: MongoMemoryServer;
let methods: ReturnType<typeof createGovernedModelMethods>;

const TENANT = 'tenante';
const ENDPOINT = 'AcmeAI';
const MODEL = 'tenante-claude-sonnet-5';

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  if (!mongoose.models.GovernedModel) {
    mongoose.model('GovernedModel', governedModelSchema);
  }
  methods = createGovernedModelMethods(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
afterEach(async () => {
  await mongoose.model('GovernedModel').deleteMany({});
});

/** Governança criada por um admin GLOBAL (sem tenantId), como no relato. */
const governAsGlobalAdmin = () =>
  methods.createGovernedModel({
    resourceType: 'model',
    endpoint: ENDPOINT,
    modelId: MODEL,
    label: 'Claude Sonnet 5',
    createdBy: new mongoose.Types.ObjectId(),
  });

/** Governança criada por um admin DO TENANT. */
const governAsTenantAdmin = () =>
  methods.createGovernedModel({
    resourceType: 'model',
    endpoint: ENDPOINT,
    modelId: MODEL,
    label: 'Claude Sonnet 5',
    tenantId: TENANT,
    createdBy: new mongoose.Types.ObjectId(),
  });

describe('getGovernedResourceMap — visibilidade da governança por tenant', () => {
  it('encontra a entrada quando o tenant do admin e o do usuário coincidem', async () => {
    await governAsTenantAdmin();

    const map = await methods.getGovernedResourceMap(TENANT);

    expect(map.models.has(`${ENDPOINT}::${MODEL}`)).toBe(true);
  });

  it('aplica governança global (sem tenantId) a um usuário que tem tenant', async () => {
    await governAsGlobalAdmin();

    const map = await methods.getGovernedResourceMap(TENANT);

    /**
     * O ponto do incidente: se esta entrada não aparecer, o pipeline conclui
     * "nada governado" e libera o modelo para todo mundo do tenant — inclusive
     * quem está fora do grupo autorizado.
     */
    expect(map.models.has(`${ENDPOINT}::${MODEL}`)).toBe(true);
  });

  it('não vaza governança de um tenant para outro', async () => {
    await governAsTenantAdmin();

    const map = await methods.getGovernedResourceMap('tenantf');

    expect(map.models.has(`${ENDPOINT}::${MODEL}`)).toBe(false);
  });

  it('admin global (sem tenant) continua vendo tudo, de todos os tenants', async () => {
    await governAsTenantAdmin();
    await methods.createGovernedModel({
      resourceType: 'endpoint',
      endpoint: 'OutroEndpoint',
      tenantId: 'tenantf',
      createdBy: new mongoose.Types.ObjectId(),
    });

    const map = await methods.getGovernedResourceMap();

    expect(map.models.has(`${ENDPOINT}::${MODEL}`)).toBe(true);
    expect(map.endpoints.has('OutroEndpoint')).toBe(true);
  });

  it('governança global de endpoint também alcança usuário com tenant', async () => {
    await methods.createGovernedModel({
      resourceType: 'endpoint',
      endpoint: ENDPOINT,
      createdBy: new mongoose.Types.ObjectId(),
    });

    const map = await methods.getGovernedResourceMap(TENANT);

    expect(map.endpoints.has(ENDPOINT)).toBe(true);
  });

  it('entrada do tenant e entrada global coexistem na consulta do tenant', async () => {
    await governAsTenantAdmin();
    await methods.createGovernedModel({
      resourceType: 'model',
      endpoint: ENDPOINT,
      modelId: 'modelo-global',
      createdBy: new mongoose.Types.ObjectId(),
    });

    const map = await methods.getGovernedResourceMap(TENANT);

    expect(map.models.has(`${ENDPOINT}::${MODEL}`)).toBe(true);
    expect(map.models.has(`${ENDPOINT}::modelo-global`)).toBe(true);
  });
});

/**
 * Bypass cruzado reportado pela validação em navegador (2026-09-13): a consulta filtrava a
 * governança pela própria empresa, então a entrada de outra empresa não aparecia e o
 * pipeline lia "não encontrei" como "não governado → libera". Agora a existência é
 * reportada em `foreignModels`, para o filtro poder NEGAR.
 */
describe('getGovernedResourceMap — governança de outra empresa', () => {
  it('reporta o modelo de outra empresa como estrangeiro, não como ausente', async () => {
    await governAsTenantAdmin();

    const map = await methods.getGovernedResourceMap('tenantf');

    expect(map.models.has(`${ENDPOINT}::${MODEL}`)).toBe(false);
    expect(map.foreignModels.has(`${ENDPOINT}::${MODEL}`)).toBe(true);
  });

  it('não marca como estrangeiro o que é da própria empresa', async () => {
    await governAsTenantAdmin();

    const map = await methods.getGovernedResourceMap(TENANT);

    expect(map.models.has(`${ENDPOINT}::${MODEL}`)).toBe(true);
    expect(map.foreignModels.size).toBe(0);
  });

  it('não marca como estrangeira a regra global', async () => {
    await governAsGlobalAdmin();

    const map = await methods.getGovernedResourceMap('tenantf');

    expect(map.models.has(`${ENDPOINT}::${MODEL}`)).toBe(true);
    expect(map.foreignModels.size).toBe(0);
  });

  it('para admin global, nada é estrangeiro', async () => {
    await governAsTenantAdmin();

    const map = await methods.getGovernedResourceMap();

    expect(map.models.has(`${ENDPOINT}::${MODEL}`)).toBe(true);
    expect(map.foreignModels.size).toBe(0);
  });

  /**
   * Endpoint fica FORA da negativa cruzada de propósito: neste deploy existe um único
   * endpoint customizado, com o mesmo nome para as cinco empresas. Negar apagaria o
   * endpoint inteiro de todas as outras assim que uma empresa o governasse.
   */
  it('não trata endpoint de outra empresa como estrangeiro', async () => {
    await methods.createGovernedModel({
      resourceType: 'endpoint',
      endpoint: ENDPOINT,
      tenantId: TENANT,
      createdBy: new mongoose.Types.ObjectId(),
    });

    const map = await methods.getGovernedResourceMap('tenantf');

    expect(map.endpoints.size).toBe(0);
    expect(map.foreignModels.size).toBe(0);
  });

  it('o mesmo modelo governado pelas duas empresas conta como próprio', async () => {
    await governAsTenantAdmin();
    await methods.createGovernedModel({
      resourceType: 'model',
      endpoint: ENDPOINT,
      modelId: MODEL,
      tenantId: 'tenantf',
      createdBy: new mongoose.Types.ObjectId(),
    });

    const map = await methods.getGovernedResourceMap('tenantf');

    expect(map.models.has(`${ENDPOINT}::${MODEL}`)).toBe(true);
    /** A entrada da Tenante segue listada como estrangeira; a própria tem precedência. */
    expect(map.foreignModels.has(`${ENDPOINT}::${MODEL}`)).toBe(true);
  });
});
