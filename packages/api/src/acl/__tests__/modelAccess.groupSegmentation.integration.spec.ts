import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import { createModelAccess } from '../modelAccess';

/**
 * Fase 0f — cenário completo do incidente relatado pelo dono, ponta a ponta, com
 * MongoDB real: cria grupo, restringe um modelo a esse grupo, e verifica que
 * quem está FORA do grupo não vê o modelo — e que remover alguém do grupo
 * revoga o acesso na mesma hora, sem novo login.
 *
 * "Sem novo login" é verificável em processo porque nada nesta cadeia passa por
 * token ou sessão: `req.user` é recarregado do Mongo a cada request
 * (`api/strategies/jwtStrategy.js`), `getUserPrincipals` consulta os grupos ao
 * vivo (`Group.find({ memberIds })`) e `getEffectivePermissionsForResources`
 * consulta as AclEntry ao vivo. O teste chama exatamente essas funções reais.
 *
 * ⚠️ `*.integration.spec.ts` é EXCLUÍDO do `test:ci` deste pacote
 * (`testPathIgnorePatterns` em `packages/api/package.json`), então este arquivo
 * documenta e reproduz o cenário localmente, mas **não** é o guarda de regressão
 * no CI. O guarda no CI é
 * `packages/data-schemas/src/methods/__tests__/governedModel.tenantVisibility.spec.ts`,
 * que cobre a função corrigida e roda no pipeline normal.
 */

let mongoServer: MongoMemoryServer;
let methods: AllMethods;

const TENANT = 'tenante';
const ENDPOINT = 'AcmeAI';
const RESTRICTED = 'tenante-claude-sonnet-5';
const OPEN = 'tenante-claude-haiku';

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

afterEach(async () => {
  await Promise.all(
    ['User', 'Group', 'AclEntry', 'GovernedModel'].map((name) =>
      mongoose.models[name].deleteMany({}),
    ),
  );
});

/** Liga o filtro real aos métodos reais do banco — nada de stub no caminho. */
const makeAccess = () =>
  createModelAccess({
    getGovernedResourceMap: methods.getGovernedResourceMap,
    getUserPrincipals: methods.getUserPrincipals,
    getEffectivePermissionsForResources: methods.getEffectivePermissionsForResources,
  });

const createUser = (email: string) =>
  mongoose.models.User.create({ email, name: email, provider: 'local', tenantId: TENANT });

const catalog = () => ({ [ENDPOINT]: [RESTRICTED, OPEN] });

const visibleModels = async (user: { id: string; role?: string; tenantId?: string }) => {
  const out = await makeAccess().filterModelsByAccess(catalog(), user);
  return out[ENDPOINT] ?? [];
};

/**
 * Reproduz o que o dono fez pelo painel: um admin **global** (sem tenantId)
 * governa o modelo e concede acesso ao grupo. `governedModels.js` grava
 * `tenantId: req.user.tenantId`, que para um admin global é `undefined`.
 */
async function restrictModelToGroup(groupId: Types.ObjectId, adminTenantId?: string) {
  const governed = await methods.createGovernedModel({
    resourceType: 'model',
    endpoint: ENDPOINT,
    modelId: RESTRICTED,
    label: 'Claude Sonnet 5',
    tenantId: adminTenantId,
    createdBy: new Types.ObjectId(),
  });
  await methods.grantPermission(
    PrincipalType.GROUP,
    groupId,
    ResourceType.MODEL,
    governed._id,
    PermissionBits.VIEW,
    new Types.ObjectId(),
  );
  return governed;
}

describe.each([
  ['governança criada por admin global (sem tenantId)', undefined],
  ['governança criada por admin do tenant', TENANT],
])('segmentação de modelo por grupo — %s', (_label, adminTenantId) => {
  it('mostra o modelo para quem está no grupo e esconde de quem está fora', async () => {
    const inGroup = await createUser('dentro@tenante.test');
    const outOfGroup = await createUser('fora@tenante.test');
    const group = await methods.createGroup({ name: 'Analistas', source: 'local' });
    await methods.addUserToGroup(inGroup._id, group._id);

    await restrictModelToGroup(group._id, adminTenantId);

    await expect(
      visibleModels({ id: inGroup._id.toString(), role: 'USER', tenantId: TENANT }),
    ).resolves.toEqual([RESTRICTED, OPEN]);

    /** O vazamento relatado: este usuário nunca entrou no grupo. */
    await expect(
      visibleModels({ id: outOfGroup._id.toString(), role: 'USER', tenantId: TENANT }),
    ).resolves.toEqual([OPEN]);
  });

  it('revoga o acesso na hora ao remover o usuário do grupo, sem novo login', async () => {
    const user = await createUser('membro@tenante.test');
    const group = await methods.createGroup({ name: 'Analistas', source: 'local' });
    await methods.addUserToGroup(user._id, group._id);
    await restrictModelToGroup(group._id, adminTenantId);

    const identity = { id: user._id.toString(), role: 'USER', tenantId: TENANT };
    await expect(visibleModels(identity)).resolves.toEqual([RESTRICTED, OPEN]);

    await methods.removeUserFromGroup(user._id, group._id);

    /**
     * Mesma identidade, mesmo processo, nenhum re-login: a próxima leitura já
     * tem que refletir a exclusão.
     */
    await expect(visibleModels(identity)).resolves.toEqual([OPEN]);
  });

  it('bloqueia a invocação de quem está fora do grupo, não só a listagem', async () => {
    const outOfGroup = await createUser('fora@tenante.test');
    const group = await methods.createGroup({ name: 'Analistas', source: 'local' });
    await restrictModelToGroup(group._id, adminTenantId);

    const access = makeAccess();
    const identity = { id: outOfGroup._id.toString(), role: 'USER', tenantId: TENANT };

    await expect(access.canUseModel(ENDPOINT, RESTRICTED, identity)).resolves.toBe(false);
    await expect(access.canUseModel(ENDPOINT, OPEN, identity)).resolves.toBe(true);
  });

  it('esconde o modelo também em modelSpecs, a segunda superfície', async () => {
    const outOfGroup = await createUser('fora@tenante.test');
    const group = await methods.createGroup({ name: 'Analistas', source: 'local' });
    await restrictModelToGroup(group._id, adminTenantId);

    const specs = {
      enforce: true,
      list: [
        { name: 'restrito', preset: { endpoint: ENDPOINT, model: RESTRICTED } },
        { name: 'aberto', preset: { endpoint: ENDPOINT, model: OPEN } },
      ],
    };

    const out = await makeAccess().filterModelSpecsByAccess(specs, {
      id: outOfGroup._id.toString(),
      role: 'USER',
      tenantId: TENANT,
    });

    expect(out?.list.map((spec) => spec.name)).toEqual(['aberto']);
  });
});

describe('default preservado — modelo sem restrição nenhuma', () => {
  it('continua aberto para todo mundo quando nada está governado', async () => {
    const user = await createUser('qualquer@tenante.test');

    await expect(
      visibleModels({ id: user._id.toString(), role: 'USER', tenantId: TENANT }),
    ).resolves.toEqual([RESTRICTED, OPEN]);
  });

  it('governar um modelo não restringe os outros do mesmo endpoint', async () => {
    const outOfGroup = await createUser('fora@tenante.test');
    const group = await methods.createGroup({ name: 'Analistas', source: 'local' });
    await restrictModelToGroup(group._id, undefined);

    await expect(
      visibleModels({ id: outOfGroup._id.toString(), role: 'USER', tenantId: TENANT }),
    ).resolves.toContain(OPEN);
  });
});

describe('isolamento entre tenants', () => {
  /**
   * ⚠️ Este teste afirmava o OPOSTO até 2026-09-13, e assim travava a vulnerabilidade como
   * se fosse comportamento desejado: ele esperava que o modelo governado pela Tenante
   * continuasse inteiro no catálogo da Tenantf. Como `getGovernedResourceMap` só trazia a
   * governança da própria empresa, o pipeline lia "não encontrei" como "não governado" e
   * liberava. Governado por outra empresa **nega**.
   */
  it('esconde da Tenantf o modelo governado pela Tenante', async () => {
    const other = await mongoose.models.User.create({
      email: 'outro@tenantf.test',
      name: 'outro',
      provider: 'local',
      tenantId: 'tenantf',
    });
    const group = await methods.createGroup({ name: 'Analistas', source: 'local' });
    await restrictModelToGroup(group._id, TENANT);

    const access = makeAccess();
    const identity = { id: other._id.toString(), role: 'USER', tenantId: 'tenantf' };

    const out = await access.filterModelsByAccess(catalog(), identity);

    expect(out[ENDPOINT]).toEqual([OPEN]);
    /** E não basta esconder da lista: a invocação também tem que ser negada. */
    await expect(access.canUseModel(ENDPOINT, RESTRICTED, identity)).resolves.toBe(false);
    await expect(access.canUseModel(ENDPOINT, OPEN, identity)).resolves.toBe(true);
  });

  it('governança global continua valendo para todas as empresas', async () => {
    const other = await mongoose.models.User.create({
      email: 'outro2@tenantf.test',
      name: 'outro2',
      provider: 'local',
      tenantId: 'tenantf',
    });
    const group = await methods.createGroup({ name: 'Analistas', source: 'local' });
    /** Sem tenant no cadastro = regra global. */
    await restrictModelToGroup(group._id, undefined);

    const out = await makeAccess().filterModelsByAccess(catalog(), {
      id: other._id.toString(),
      role: 'USER',
      tenantId: 'tenantf',
    });

    expect(out[ENDPOINT]).toEqual([OPEN]);
  });
});
