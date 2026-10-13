const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { runWithTenantContext } = require('@librechat/api');
const { logger, SYSTEM_TENANT_ID } = require('@librechat/data-schemas');

jest.mock('~/server/middleware', () => ({
  scimAuth: (req, res, next) => {
    req.scimToken = { _id: 'tk1', name: 'Test' };
    next();
  },
  scimLimiter: (req, res, next) => next(),
}));

const mockUserSvc = {
  list: jest.fn(),
  get: jest.fn(),
  create: jest.fn(),
  replace: jest.fn(),
  patch: jest.fn(),
  deactivate: jest.fn(),
};
const mockGroupSvc = {
  list: jest.fn(),
  get: jest.fn(),
  create: jest.fn(),
  replace: jest.fn(),
  patch: jest.fn(),
  remove: jest.fn(),
};
jest.mock('~/server/routes/scim/services', () => ({
  getScimServices: () => ({ users: mockUserSvc, groups: mockGroupSvc }),
}));

const scimRouter = require('./index');

function makeApp() {
  const app = express();
  app.use(express.json({ type: ['application/json', 'application/scim+json'] }));
  app.use('/scim/v2', scimRouter);
  return app;
}

describe('SCIM routes', () => {
  beforeEach(() => jest.clearAllMocks());

  it('GET /ServiceProviderConfig responds with scim+json without auth service calls', async () => {
    const res = await request(makeApp()).get('/scim/v2/ServiceProviderConfig');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/scim+json');
    expect(res.body.patch.supported).toBe(true);
  });

  it('POST /Users returns service status and resource', async () => {
    mockUserSvc.create.mockResolvedValue({ status: 201, resource: { id: 'u1' } });
    const res = await request(makeApp()).post('/scim/v2/Users').send({ userName: 'a@b.c' });
    expect(res.status).toBe(201);
    expect(res.body.id).toBe('u1');
  });

  it('DELETE /Users/:id deactivates and returns 204', async () => {
    mockUserSvc.deactivate.mockResolvedValue(undefined);
    const res = await request(makeApp()).delete('/scim/v2/Users/u1');
    expect(res.status).toBe(204);
    expect(mockUserSvc.deactivate).toHaveBeenCalledWith('u1');
  });

  it('GET /Groups passes excludedAttributes=members', async () => {
    mockGroupSvc.list.mockResolvedValue({ Resources: [] });
    await request(makeApp()).get('/scim/v2/Groups?excludedAttributes=members');
    expect(mockGroupSvc.list).toHaveBeenCalledWith(
      expect.objectContaining({ excludeMembers: true }),
    );
  });

  it('ScimError from service becomes RFC 7644 envelope', async () => {
    const { ScimError } = require('@librechat/api');
    mockUserSvc.get.mockRejectedValue(ScimError.notFound());
    const res = await request(makeApp()).get('/scim/v2/Users/nope');
    expect(res.status).toBe(404);
    expect(res.body.schemas).toEqual(['urn:ietf:params:scim:api:messages:2.0:Error']);
  });

  it('unexpected error becomes 500 SCIM envelope', async () => {
    mockUserSvc.get.mockRejectedValue(new Error('boom'));
    const res = await request(makeApp()).get('/scim/v2/Users/u1');
    expect(res.status).toBe(500);
    expect(res.body.schemas).toEqual(['urn:ietf:params:scim:api:messages:2.0:Error']);
  });
});

/**
 * `~/server/routes/scim/services` está mockado acima para os testes de roteamento.
 * Estes testes precisam da implementação real (banco real) para exercitar o
 * gancho de reavaliação de empresa, então usamos `jest.requireActual` para
 * pegar o módulo verdadeiro sem desmontar o mock usado pelos testes acima.
 */
describe('empresa derivada de grupo no SCIM', () => {
  let mongod;
  let User;
  let Group;
  let realServices;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());

    ({ User, Group } = require('~/db/models'));
    ({ getScimServices: realServices } = jest.requireActual('./services'));
  }, 30000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await User.deleteMany({});
    await Group.deleteMany({});
    delete process.env.TENANT_DOMAIN_MAP;
    delete process.env.TENANT_GROUP_MAP;
  });

  function createTestUser(overrides = {}) {
    return User.create({ provider: 'local', ...overrides });
  }

  async function createTestGroup({ name, memberIds = [], tenantId } = {}) {
    const doc = await Group.create({
      name,
      source: 'scim',
      idOnTheSource: `ext-${name}`,
      memberIds,
      ...(tenantId ? { tenantId } : {}),
    });
    return doc.toObject();
  }

  /**
   * Replica o que `scimAuth` faz quando o token SCIM carrega `tenantId`:
   * `runWithTenantContext(context, next)` tem assinatura de middleware Express
   * (recebe um `next`, devolve `void`) porque foi desenhada para encadear a
   * requisição inteira — não para ser `await`ada diretamente. Envolvemos numa
   * Promise só para o teste conseguir aguardar o trabalho assíncrono disparado
   * dentro do contexto antes de fazer as asserções.
   */
  function runInTenantContext(tenantId, fn) {
    return new Promise((resolve, reject) => {
      runWithTenantContext({ tenantId }, () => {
        fn().then(resolve, reject);
      });
    });
  }

  function patchGroupMembers(groupId, { add = [], remove = [] } = {}) {
    const ops = [];
    if (add.length > 0) {
      ops.push({ op: 'add', path: 'members', value: add.map((value) => ({ value })) });
    }
    for (const value of remove) {
      ops.push({ op: 'remove', path: `members[value eq "${value}"]` });
    }
    return realServices().groups.patch(groupId, ops, 'http://test/scim/v2');
  }

  it('grava tenantId no usuário ao adicioná-lo a um grupo de empresa', async () => {
    process.env.TENANT_GROUP_MAP = '{"acme-tnb":"tnb"}';
    process.env.TENANT_DOMAIN_MAP = '{}';

    const user = await createTestUser({ email: 'pessoa@terceirizada.com' });
    const group = await createTestGroup({ name: 'acme-tnb', memberIds: [] });

    await patchGroupMembers(group._id.toString(), { add: [user._id.toString()] });

    const updated = await User.findById(user._id).lean();
    expect(updated.tenantId).toBe('tnb');
  });

  it('não sobrescreve tenantId já existente', async () => {
    process.env.TENANT_GROUP_MAP = '{"acme-tnb":"tnb"}';
    process.env.TENANT_DOMAIN_MAP = '{}';

    const user = await createTestUser({ email: 'pessoa@terceirizada.com', tenantId: 'tenante' });
    const group = await createTestGroup({ name: 'acme-tnb', memberIds: [] });

    await patchGroupMembers(group._id.toString(), { add: [user._id.toString()] });

    const updated = await User.findById(user._id).lean();
    expect(updated.tenantId).toBe('tenante');
  });

  it('mantém a empresa original ao ser adicionado ao grupo de outra empresa (não é falso positivo)', async () => {
    process.env.TENANT_GROUP_MAP = '{"acme-tnb":"tnb"}';
    process.env.TENANT_DOMAIN_MAP = '{}';

    const user = await createTestUser({ email: 'pessoa@terceirizada.com', tenantId: 'tenante' });
    const group = await createTestGroup({ name: 'acme-tnb', memberIds: [] });

    await patchGroupMembers(group._id.toString(), { add: [user._id.toString()] });

    const updated = await User.findById(user._id).lean();
    expect(updated.tenantId).toBe('tenante');

    // Controle: sem a guarda de não-sobrescrita, o mesmo grupo resolveria para
    // 'tnb' — confirmado aqui com um segundo usuário, sem tenantId prévio, no
    // mesmo grupo. Isso prova que o teste acima é sobre não-sobrescrita de
    // verdade, e não um falso positivo por o grupo nunca resolver 'tnb'.
    const control = await createTestUser({ email: 'outra.pessoa@terceirizada.com' });
    await patchGroupMembers(group._id.toString(), { add: [control._id.toString()] });
    const controlUpdated = await User.findById(control._id).lean();
    expect(controlUpdated.tenantId).toBe('tnb');
  });

  it('resolve tenantId por idOnTheSource quando o membro é um ID externo (Entra), não ObjectId', async () => {
    process.env.TENANT_GROUP_MAP = '{"acme-tnb":"tnb"}';
    process.env.TENANT_DOMAIN_MAP = '{}';

    const user = await createTestUser({
      email: 'pessoa.entra@terceirizada.com',
      idOnTheSource: 'entra-guid-9f1c-abc123',
    });
    const group = await createTestGroup({ name: 'acme-tnb', memberIds: [] });

    /**
     * O valor enviado no PATCH SCIM é sempre o `_id` Mongo do recurso User
     * (é o "id" que o serviço devolveu ao IdP); mas a convenção
     * `idOnTheSource || _id` faz o grupo guardar internamente o
     * `idOnTheSource` — uma string que não é um ObjectId válido. É esse
     * valor que precisa sobreviver ao lookup do reconcile sem CastError.
     */
    await patchGroupMembers(group._id.toString(), { add: [user._id.toString()] });

    const storedGroup = await Group.findById(group._id).lean();
    expect(storedGroup.memberIds).toEqual(['entra-guid-9f1c-abc123']);

    const updated = await User.findById(user._id).lean();
    expect(updated.tenantId).toBe('tnb');
  });

  it('resolve ambos quando o lote mistura ID externo e ObjectId (o cast não pode envenenar o lookup)', async () => {
    process.env.TENANT_GROUP_MAP = '{"acme-tnb":"tnb"}';
    process.env.TENANT_DOMAIN_MAP = '{}';

    const entraUser = await createTestUser({
      email: 'entra@terceirizada.com',
      idOnTheSource: 'entra-guid-outro-456',
    });
    const localUser = await createTestUser({ email: 'local@terceirizada.com' });
    const group = await createTestGroup({ name: 'acme-tnb', memberIds: [] });

    await patchGroupMembers(group._id.toString(), {
      add: [entraUser._id.toString(), localUser._id.toString()],
    });

    const storedGroup = await Group.findById(group._id).lean();
    expect(storedGroup.memberIds.sort()).toEqual(
      ['entra-guid-outro-456', localUser._id.toString()].sort(),
    );

    const updatedEntra = await User.findById(entraUser._id).lean();
    const updatedLocal = await User.findById(localUser._id).lean();
    expect(updatedEntra.tenantId).toBe('tnb');
    expect(updatedLocal.tenantId).toBe('tnb');
  });

  /**
   * Nenhum dos testes acima roda dentro de um contexto de tenant — o que prova
   * apenas uma configuração que a produção não usa. `scimAuth` roda a
   * requisição SCIM inteira dentro de `runWithTenantContext` quando o token
   * carrega `tenantId`, e é exatamente essa a configuração de produção deste
   * recurso (token por empresa). Sem `runAsSystem` nas leituras de
   * `reconcileTenantForMembers`, o plugin de isolamento injeta
   * `.where({ tenantId })` no `User.find`: a busca só enxergaria usuários que
   * JÁ têm aquele tenantId — que o guard `if (user.tenantId) continue` pula
   * logo em seguida — e o laço roda zero vezes, sempre, sem log nenhum. Este é
   * o teste que teria falhado antes do fix.
   */
  it('grava tenantId no usuário sem empresa mesmo quando o PATCH roda dentro do contexto de tenant do token SCIM', async () => {
    process.env.TENANT_GROUP_MAP = '{"acme-tnb":"tnb"}';
    process.env.TENANT_DOMAIN_MAP = '{}';

    const user = await createTestUser({ email: 'pessoa@terceirizada.com' });
    /**
     * O membro já nasce no grupo (em vez de entrar via operação `add` do
     * PATCH) de propósito: resolver um `add` passa por `toMemberIds` →
     * `findUserById`, que É uma leitura tenant-scoped própria do serviço SCIM
     * de usuários — sob o contexto do token ela também filtraria este usuário
     * sem tenantId e o PATCH o descartaria como "membro desconhecido" antes
     * mesmo de chegar em `reconcileTenantForMembers`. Isso é uma limitação
     * real e distinta (fora do escopo deste finding), registrada no relatório
     * final. Aqui o teste teria que isolar exatamente a leitura em
     * `reconcileTenantForMembers` (services.js:53) — por isso a associação já
     * existe e o PATCH só troca o displayName, disparando `updateGroup` com o
     * mesmo `memberIds` (sem depender de `toMemberIds`).
     *
     * O grupo nasce com tenantId 'tnb' de propósito: é o que aconteceria em
     * produção, onde o próprio grupo também é criado via SCIM sob o mesmo
     * contexto de tenant do token.
     */
    const group = await createTestGroup({
      name: 'acme-tnb',
      memberIds: [user._id.toString()],
      tenantId: 'tnb',
    });

    await runInTenantContext('tnb', () =>
      realServices().groups.patch(
        group._id.toString(),
        [{ op: 'replace', path: 'displayName', value: 'acme-tnb' }],
        'http://test/scim/v2',
      ),
    );

    const updated = await User.findById(user._id).lean();
    expect(updated.tenantId).toBe('tnb');
  });

  /**
   * Isolamento por usuário no lote: uma falha ao reavaliar um membro não pode
   * abortar a reconciliação dos demais — é o mesmo formato do incidente de
   * grupo travado já visto neste cliente com SCIM (um ID ruim travava o lote
   * inteiro). O `try/catch` por usuário já existe em `reconcileTenantForMembers`;
   * este teste faltava.
   */
  it('erro ao reavaliar um membro do lote não impede os demais de serem gravados', async () => {
    process.env.TENANT_GROUP_MAP = '{"acme-tnb":"tnb"}';
    process.env.TENANT_DOMAIN_MAP = '{}';

    const badUser = await createTestUser({ email: 'ruim@terceirizada.com' });
    const goodUser = await createTestUser({ email: 'bom@terceirizada.com' });
    const group = await createTestGroup({ name: 'acme-tnb', memberIds: [] });

    const originalGroupFind = Group.find.bind(Group);
    const badMemberKey = badUser._id.toString();
    const groupFindSpy = jest.spyOn(Group, 'find').mockImplementation((query, ...rest) => {
      if (query && query.memberIds === badMemberKey) {
        return { lean: () => Promise.reject(new Error('boom')) };
      }
      return originalGroupFind(query, ...rest);
    });

    try {
      await patchGroupMembers(group._id.toString(), {
        add: [badUser._id.toString(), goodUser._id.toString()],
      });
    } finally {
      groupFindSpy.mockRestore();
    }

    const updatedBad = await User.findById(badUser._id).lean();
    const updatedGood = await User.findById(goodUser._id).lean();
    expect(updatedBad.tenantId).toBeUndefined();
    expect(updatedGood.tenantId).toBe('tnb');
  });
});

/**
 * `findUserById` das dependências do serviço de GRUPOS SCIM (services.js:149)
 * é a leitura usada por `toMemberIds` para resolver cada valor de membro de um
 * PATCH/POST antes de gravar `memberIds` do grupo. Ela roda dentro do mesmo
 * `runWithTenantContext` que `scimAuth` abre para a requisição inteira quando
 * o token SCIM carrega `tenantId` — a configuração real de produção (token por
 * empresa). A regra de negócio é: "encontrar quem é da minha empresa OU não
 * tem empresa ainda; nunca quem é de outra empresa" — nem isolamento puro (que
 * também esconde o órfão, o problema original) nem `runAsSystem` puro (que
 * vazaria qualquer usuário de qualquer empresa para o grupo de qualquer
 * token) resolvem isso sozinhos.
 */
describe('visibilidade de usuário no lookup de grupo SCIM (fronteira multi-tenant)', () => {
  let mongod;
  let User;
  let Group;
  let realServices;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());

    ({ User, Group } = require('~/db/models'));
    ({ getScimServices: realServices } = jest.requireActual('./services'));
  }, 30000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await User.deleteMany({});
    await Group.deleteMany({});
    delete process.env.TENANT_DOMAIN_MAP;
    delete process.env.TENANT_GROUP_MAP;
  });

  function createTestUser(overrides = {}) {
    return User.create({ provider: 'local', ...overrides });
  }

  /**
   * O grupo nasce com `tenantId` já igual ao do contexto usado no teste — é o
   * que acontece de verdade em produção: o próprio grupo também foi criado
   * via SCIM sob o mesmo token/contexto de tenant, então `findGroupById`
   * (que também tem isolamento de tenant) já teria gravado esse `tenantId`
   * no `pre('save')`. Sem isto, o teste falharia por "Resource not found" no
   * PATCH — um artefato do fixture, não do comportamento sob teste.
   */
  async function createTestGroup({ name, memberIds = [], tenantId } = {}) {
    const doc = await Group.create({
      name,
      source: 'scim',
      idOnTheSource: `ext-${name}`,
      memberIds,
      ...(tenantId ? { tenantId } : {}),
    });
    return doc.toObject();
  }

  /** Ver `runInTenantContext` acima: mesma justificativa de assinatura de middleware. */
  function runInTenantContext(tenantId, fn) {
    return new Promise((resolve, reject) => {
      runWithTenantContext({ tenantId }, () => {
        fn().then(resolve, reject);
      });
    });
  }

  function addMember(groupId, value) {
    return realServices().groups.patch(
      groupId,
      [{ op: 'add', path: 'members', value: [{ value }] }],
      'http://test/scim/v2',
    );
  }

  it('encontra usuário sem tenantId (órfão) sob contexto de tenant — é exatamente a população que este lookup existe para servir', async () => {
    const orphan = await createTestUser({ email: 'orfao@terceirizada.com' });
    const group = await createTestGroup({ name: 'grupo-qualquer', memberIds: [], tenantId: 'tnb' });

    await runInTenantContext('tnb', () => addMember(group._id.toString(), orphan._id.toString()));

    const stored = await Group.findById(group._id).lean();
    expect(stored.memberIds).toContain(orphan._id.toString());
  });

  it('NÃO encontra usuário de OUTRA empresa sob contexto de tenant — fronteira de segurança entre clientes', async () => {
    const outroTenantUser = await createTestUser({
      email: 'pessoa@tenante.com',
      tenantId: 'tenante',
    });
    const group = await createTestGroup({ name: 'grupo-qualquer', memberIds: [], tenantId: 'tnb' });
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

    await runInTenantContext('tnb', () =>
      addMember(group._id.toString(), outroTenantUser._id.toString()),
    );

    const stored = await Group.findById(group._id).lean();
    expect(stored.memberIds).not.toContain(outroTenantUser._id.toString());
    expect(warnSpy).toHaveBeenCalledWith(
      '[scim] cross-tenant group members omitted',
      expect.objectContaining({ tenantId: 'tnb', mismatchCount: 1 }),
    );
    warnSpy.mockRestore();
  });

  it('encontra usuário da MESMA empresa sob contexto de tenant', async () => {
    const sameTenantUser = await createTestUser({ email: 'pessoa@tnb.com', tenantId: 'tnb' });
    const group = await createTestGroup({ name: 'grupo-qualquer', memberIds: [], tenantId: 'tnb' });

    await runInTenantContext('tnb', () =>
      addMember(group._id.toString(), sameTenantUser._id.toString()),
    );

    const stored = await Group.findById(group._id).lean();
    expect(stored.memberIds).toContain(sameTenantUser._id.toString());
  });

  it('sem contexto de tenant (deploy single-tenant ou token sem empresa), o lookup permanece sem filtro — comportamento inalterado', async () => {
    const anyTenantUser = await createTestUser({
      email: 'pessoa@outra-empresa.com',
      tenantId: 'qualquer-empresa',
    });
    const group = await createTestGroup({ name: 'grupo-qualquer', memberIds: [] });

    await addMember(group._id.toString(), anyTenantUser._id.toString());

    const stored = await Group.findById(group._id).lean();
    expect(stored.memberIds).toContain(anyTenantUser._id.toString());
  });

  /**
   * Fim a fim: a razão de tudo isto existir. Antes do fix, o PATCH abaixo
   * ignora o órfão em `toMemberIds` (nunca chega a entrar em `memberIds`), e
   * `reconcileTenantForMembers` — que só reavalia quem está no `memberIds`
   * recém-gravado — nunca roda para ele. O recurso de atribuição de empresa
   * via grupo fica morto para todo token SCIM com `tenantId` (a configuração
   * real de produção), e o log de "membro desconhecido" mascara a causa como
   * se fosse o problema (já corrigido) de referência morta do IdP.
   */
  it('PATCH que adiciona órfão sob contexto de tenant do token atribui a empresa a ele (o caminho que estava morto)', async () => {
    process.env.TENANT_GROUP_MAP = '{"acme-tnb":"tnb"}';
    process.env.TENANT_DOMAIN_MAP = '{}';

    const orphan = await createTestUser({ email: 'pessoa@terceirizada.com' });
    const group = await createTestGroup({ name: 'acme-tnb', memberIds: [], tenantId: 'tnb' });

    await runInTenantContext('tnb', () => addMember(group._id.toString(), orphan._id.toString()));

    const storedGroup = await Group.findById(group._id).lean();
    expect(storedGroup.memberIds).toContain(orphan._id.toString());

    const updatedUser = await User.findById(orphan._id).lean();
    expect(updatedUser.tenantId).toBe('tnb');
  });
});

describe('B-7 Fase 3 — resolução e integridade SCIM de grupos', () => {
  let mongod;
  let User;
  let Group;
  let realServices;

  const baseUrl = 'http://test/scim/v2';

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    ({ User, Group } = require('~/db/models'));
    ({ getScimServices: realServices } = jest.requireActual('./services'));
  }, 30000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await User.deleteMany({});
    await Group.deleteMany({});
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

  function createUser(overrides = {}) {
    return User.create({ provider: 'local', ...overrides });
  }

  function createScimGroup(displayName, members = []) {
    return realServices().groups.create(
      {
        displayName,
        externalId: `ext-${displayName}`,
        members: members.map((value) => ({ value })),
      },
      baseUrl,
    );
  }

  function addMembers(groupId, values) {
    return realServices().groups.patch(
      groupId,
      [{ op: 'add', path: 'members', value: values.map((value) => ({ value })) }],
      baseUrl,
    );
  }

  it('Caso A: tenant do token vence o nome mapeado e gera auditoria mínima', async () => {
    process.env.TENANT_GROUP_MAP = '{"grupo-corporativo":"tenant-do-nome"}';
    const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});

    const { resource } = await runInTenantContext('tenant-do-token', () =>
      createScimGroup('grupo-corporativo'),
    );

    const stored = await Group.findById(resource.id).lean();
    expect(stored.tenantId).toBe('tenant-do-token');
    expect(stored.tenantResolution).toEqual(
      expect.objectContaining({ source: 'scim-token', mismatchCount: 0 }),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      '[scim] tenant resolution',
      expect.objectContaining({
        actor: 'scim-token',
        origin: 'scim-token',
        previousTenantId: null,
        newTenantId: 'tenant-do-token',
        tenantState: 'resolved',
      }),
    );
    infoSpy.mockRestore();
  });

  it('sentinel de sistema nunca é persistido como tenant real', async () => {
    process.env.TENANT_GROUP_MAP = '{"grupo-corporativo":"tenant-do-nome"}';

    const { resource } = await runInTenantContext(SYSTEM_TENANT_ID, () =>
      createScimGroup('grupo-corporativo'),
    );

    const stored = await Group.findById(resource.id).lean();
    expect(stored.tenantId).toBe('tenant-do-nome');
    expect(stored.tenantId).not.toBe(SYSTEM_TENANT_ID);
    expect(stored.tenantResolution.source).toBe('scim-name');
  });

  it('Caso B: token compartilhado usa TENANT_GROUP_MAP por nome', async () => {
    process.env.TENANT_GROUP_MAP = '{"grupo-corporativo":"tenant-mapeado"}';

    const { resource } = await createScimGroup('grupo-corporativo');

    const stored = await Group.findById(resource.id).lean();
    expect(stored.tenantId).toBe('tenant-mapeado');
    expect(stored.tenantResolution).toEqual(
      expect.objectContaining({ source: 'scim-name', mismatchCount: 0 }),
    );
  });

  it('Caso C: token compartilhado sem mapa persiste estado unresolved sem inventar tenant', async () => {
    const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});

    const { resource } = await createScimGroup('grupo-sem-mapa');

    const stored = await Group.findById(resource.id).lean();
    expect(stored.tenantId).toBeUndefined();
    expect(stored.tenantResolution).toEqual(
      expect.objectContaining({ source: 'scim-unresolved', mismatchCount: 0 }),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      '[scim] tenant resolution',
      expect.objectContaining({
        actor: 'scim-unresolved',
        origin: 'scim-unresolved',
        previousTenantId: null,
        newTenantId: null,
        tenantState: 'unresolved',
      }),
    );
    infoSpy.mockRestore();
  });

  it('Caso D: rename sobrescreve tenant, preserva divergentes e registra análise/auditoria', async () => {
    process.env.TENANT_GROUP_MAP = '{"grupo-novo":"tenant-novo"}';
    const member = await createUser({ email: 'membro@antigo.test', tenantId: 'tenant-antigo' });
    const memberId = member._id.toString();
    const group = await Group.create({
      name: 'grupo-antigo',
      source: 'scim',
      idOnTheSource: 'ext-rename',
      tenantId: 'tenant-antigo',
      memberIds: [memberId],
    });
    const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

    await realServices().groups.patch(
      group._id.toString(),
      [{ op: 'replace', path: 'displayName', value: 'grupo-novo' }],
      baseUrl,
    );

    const stored = await Group.findById(group._id).lean();
    expect(stored.name).toBe('grupo-novo');
    expect(stored.tenantId).toBe('tenant-novo');
    expect(stored.memberIds).toEqual([memberId]);
    expect(stored.tenantResolution).toEqual(
      expect.objectContaining({
        source: 'scim-name',
        previousTenantId: 'tenant-antigo',
        mismatchCount: 1,
      }),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      '[scim] tenant resolution',
      expect.objectContaining({
        actor: 'scim-name',
        origin: 'scim-name',
        previousTenantId: 'tenant-antigo',
        newTenantId: 'tenant-novo',
        mismatchCount: 1,
      }),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      '[scim] group membership tenant mismatch',
      expect.objectContaining({ groupId: group._id.toString(), mismatchCount: 1 }),
    );
    infoSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('Caso G: token compartilhado filtra só cross-tenant, aceita tenantless e não falha lote misto', async () => {
    process.env.TENANT_GROUP_MAP = '{"grupo-tnb":"tnb"}';
    const same = await createUser({ email: 'same@example.com', tenantId: 'tnb' });
    const cross = await createUser({ email: 'cross@example.com', tenantId: 'outro' });
    const tenantless = await createUser({ email: 'tenantless@example.com' });
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

    const { resource } = await createScimGroup('grupo-tnb', [
      same._id.toString(),
      cross._id.toString(),
      tenantless._id.toString(),
    ]);

    const stored = await Group.findById(resource.id).lean();
    expect(stored.memberIds).toEqual(
      expect.arrayContaining([same._id.toString(), tenantless._id.toString()]),
    );
    expect(stored.memberIds).not.toContain(cross._id.toString());
    expect(stored.tenantResolution.mismatchCount).toBe(0);
    expect((await User.findById(tenantless._id).lean()).tenantId).toBe('tnb');
    expect(warnSpy).toHaveBeenCalledWith(
      '[scim] cross-tenant group members omitted',
      expect.objectContaining({ tenantId: 'tnb', mismatchCount: 1 }),
    );
    warnSpy.mockRestore();
  });

  it('grupo resolvido omite referência nova com idOnTheSource ambíguo', async () => {
    process.env.TENANT_GROUP_MAP = '{"grupo-tnb":"tnb"}';
    const [, cross] = await User.create([
      {
        provider: 'local',
        email: 'same-collision@example.com',
        tenantId: 'tnb',
        idOnTheSource: 'external-collision',
      },
      {
        provider: 'local',
        email: 'cross-collision@example.com',
        tenantId: 'outro',
        idOnTheSource: 'external-collision',
      },
    ]);
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

    const { resource } = await createScimGroup('grupo-tnb', [cross._id.toString()]);

    const stored = await Group.findById(resource.id).lean();
    expect(stored.memberIds).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      '[scim] ambiguous group members omitted',
      expect.objectContaining({ tenantId: 'tnb', unresolvedCount: 1 }),
    );
    warnSpy.mockRestore();
  });

  it('Caso G também aplica filtro explícito sob token tenant-scoped', async () => {
    const same = await createUser({ email: 'same@example.com', tenantId: 'tnb' });
    const cross = await createUser({ email: 'cross@example.com', tenantId: 'outro' });
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

    const { resource } = await runInTenantContext('tnb', () =>
      createScimGroup('nome-irrelevante', [same._id.toString(), cross._id.toString()]),
    );

    const stored = await Group.findById(resource.id).lean();
    expect(stored.memberIds).toEqual([same._id.toString()]);
    expect(warnSpy).toHaveBeenCalledWith(
      '[scim] cross-tenant group members omitted',
      expect.objectContaining({ tenantId: 'tnb', mismatchCount: 1 }),
    );
    warnSpy.mockRestore();
  });

  it('grupo unresolved permanece permissivo para usuários de qualquer tenant', async () => {
    const cross = await createUser({ email: 'cross@example.com', tenantId: 'qualquer-tenant' });

    const { resource } = await createScimGroup('grupo-sem-mapa', [cross._id.toString()]);

    const stored = await Group.findById(resource.id).lean();
    expect(stored.tenantId).toBeUndefined();
    expect(stored.memberIds).toEqual([cross._id.toString()]);
  });

  it('reconciliação prefere tenantId explícito único do grupo e não gera falsa reclassificação', async () => {
    const tenantless = await createUser({ email: 'sem-mapa@dominio.test' });
    const group = await Group.create({
      name: 'nome-sem-mapa',
      source: 'scim',
      idOnTheSource: 'ext-explicit',
      tenantId: 'tenant-explicito',
      memberIds: [],
    });
    const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});

    await addMembers(group._id.toString(), [tenantless._id.toString()]);

    expect((await User.findById(tenantless._id).lean()).tenantId).toBe('tenant-explicito');
    expect(infoSpy).not.toHaveBeenCalledWith('[scim] tenant resolution', expect.anything());
    infoSpy.mockRestore();
  });

  it('reconciliação não atribui tenant quando grupos explícitos divergem', async () => {
    const tenantless = await createUser({ email: 'conflito@dominio.test' });
    const memberId = tenantless._id.toString();
    await Group.create({
      name: 'grupo-a',
      source: 'scim',
      idOnTheSource: 'ext-a',
      tenantId: 'tenant-a',
      memberIds: [memberId],
    });
    const groupB = await Group.create({
      name: 'grupo-b',
      source: 'scim',
      idOnTheSource: 'ext-b',
      tenantId: 'tenant-b',
      memberIds: [],
    });

    await addMembers(groupB._id.toString(), [memberId]);

    const storedUser = await User.findById(tenantless._id).lean();
    expect(storedUser.tenantId).toBeUndefined();
  });

  it('preserva divergente preexistente em PATCH comum e ainda aceita membro válido', async () => {
    const cross = await createUser({ email: 'cross-existing@example.com', tenantId: 'outro' });
    const same = await createUser({ email: 'same-new@example.com', tenantId: 'tnb' });
    const group = await Group.create({
      name: 'grupo-tnb',
      source: 'scim',
      idOnTheSource: 'ext-preserve',
      tenantId: 'tnb',
      memberIds: [cross._id.toString()],
    });
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

    await addMembers(group._id.toString(), [same._id.toString()]);

    const stored = await Group.findById(group._id).lean();
    expect(stored.memberIds).toEqual(
      expect.arrayContaining([cross._id.toString(), same._id.toString()]),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      '[scim] group membership tenant mismatch',
      expect.objectContaining({ groupId: group._id.toString(), mismatchCount: 1 }),
    );
    warnSpy.mockRestore();
  });

  it('remove explicitamente divergente preexistente e limpa mismatchCount persistido', async () => {
    const cross = await createUser({ email: 'cross-remove@example.com', tenantId: 'outro' });
    const group = await Group.create({
      name: 'grupo-tnb',
      source: 'scim',
      idOnTheSource: 'ext-remove-mismatch',
      tenantId: 'tnb',
      memberIds: [cross._id.toString()],
      tenantResolution: {
        source: 'scim-name',
        checkedAt: new Date(),
        mismatchCount: 1,
      },
    });

    await realServices().groups.patch(
      group._id.toString(),
      [{ op: 'remove', path: `members[value eq "${cross._id}"]` }],
      baseUrl,
    );

    const stored = await Group.findById(group._id).lean();
    expect(stored.memberIds).toEqual([]);
    expect(stored.tenantResolution.mismatchCount).toBe(0);
  });

  it('falha na análise pós-rename não perde reclassificação, metadata nem auditoria', async () => {
    process.env.TENANT_GROUP_MAP = '{"grupo-novo":"tenant-novo"}';
    const member = await createUser({ email: 'member@example.com', tenantId: 'tenant-antigo' });
    const group = await Group.create({
      name: 'grupo-antigo',
      source: 'scim',
      idOnTheSource: 'ext-post-analysis',
      tenantId: 'tenant-antigo',
      memberIds: [member._id.toString()],
    });
    const originalFind = User.find.bind(User);
    let findCalls = 0;
    const findSpy = jest.spyOn(User, 'find').mockImplementation((...args) => {
      findCalls += 1;
      if (findCalls === 2) {
        return { lean: () => Promise.reject(new Error('post-analysis-failure')) };
      }
      return originalFind(...args);
    });
    const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(
      realServices().groups.patch(
        group._id.toString(),
        [{ op: 'replace', path: 'displayName', value: 'grupo-novo' }],
        baseUrl,
      ),
    ).resolves.toBeDefined();

    const stored = await Group.findById(group._id).lean();
    expect(stored.tenantId).toBe('tenant-novo');
    expect(stored.tenantResolution).toEqual(
      expect.objectContaining({
        source: 'scim-name',
        previousTenantId: 'tenant-antigo',
        mismatchCount: 1,
      }),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      '[scim] tenant resolution',
      expect.objectContaining({ newTenantId: 'tenant-novo', mismatchCount: 1 }),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      '[scim] post-update tenant analysis failed',
      expect.objectContaining({ groupId: group._id.toString() }),
    );
    findSpy.mockRestore();
    infoSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('sentinel vindo do mapa ou de grupo explícito nunca vira tenant real', async () => {
    process.env.TENANT_GROUP_MAP = `{"grupo-sistema":"${SYSTEM_TENANT_ID.toUpperCase()}"}`;
    const { resource } = await createScimGroup('grupo-sistema');
    const mapped = await Group.findById(resource.id).lean();
    expect(mapped.tenantId).toBeUndefined();
    expect(mapped.tenantResolution.source).toBe('scim-unresolved');

    const tenantless = await createUser({ email: 'sentinel@example.com' });
    const sentinelGroup = await Group.create({
      name: 'grupo-explicito-sistema',
      source: 'scim',
      idOnTheSource: 'ext-sentinel',
      tenantId: SYSTEM_TENANT_ID,
      memberIds: [],
    });
    await addMembers(sentinelGroup._id.toString(), [tenantless._id.toString()]);

    expect((await User.findById(tenantless._id).lean()).tenantId).toBeUndefined();
  });
});
