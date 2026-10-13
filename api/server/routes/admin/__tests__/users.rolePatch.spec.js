const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const {
  createModels,
  createMethods,
  tenantStorage: mockTenantStorage,
} = require('@librechat/data-schemas');

/**
 * `PATCH /api/admin/users/:id/role` com MODELOS REAIS e o plugin de isolamento ligado.
 *
 * ⚠️ Por que este arquivo existe: a suíte mockada (`packages/api/src/admin/users.spec.ts`)
 * ficou 98/98 VERDE com um bug real em produção. Lá `runAsSystem` é passthrough e
 * `findUsers` é um `jest.fn()`, então nada aplica `applyTenantIsolation` — a camada
 * mockada é estruturalmente incapaz de ver a diferença entre "leitura dentro do
 * contexto de sistema" e "fora". O bug: a busca do alvo rodava sob isolamento estrito
 * (`{tenantId: callerTenant}`), e um alvo com `tenantId` genuinamente AUSENTE (SCIM,
 * nunca logou) nunca casava — 404 antes de chegar na lógica de carimbo. A listagem
 * encontrava essa pessoa pela cascata; só o PATCH discordava da tela.
 *
 * O mesmo vale para o hook de ESCRITA: `writeMiddleware` é sempre estrito e não consulta
 * `crossTenantRead`. Um admin global pinado numa empresa escrevendo em outra
 * casa zero documentos — e isso só é observável com o plugin de verdade.
 *
 * Critério de aceite: VERMELHO se a busca do alvo sair de `runAsSystem`, se
 * `idOnTheSource` sair da projeção, ou se o gate de empresa deixar de barrar alvo de
 * outra empresa (que passou a ser a ÚNICA barreira depois do `runAsSystem`).
 */

let mongod;
let mockCurrentUser;

const EMPRESA_A = 'empresa-a';
const EMPRESA_B = 'empresa-b';

process.env.TENANT_DOMAIN_MAP = JSON.stringify({
  'empresa-a.test': EMPRESA_A,
  'empresa-b.test': EMPRESA_B,
});
process.env.TENANT_GROUP_MAP = JSON.stringify({ Todos_A: EMPRESA_A });

/** Espelha produção: ator com empresa roda dentro do contexto ALS, global não. */
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockCurrentUser;
    const tenantId = req.user?.tenantId;
    if (!tenantId) {
      next();
      return;
    }
    mockTenantStorage.run({ tenantId }, () => next());
  },
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  createModels(mongoose);
  createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await Promise.all(['User', 'Group'].map((name) => mongoose.models[name]?.deleteMany({})));
});

const app = () => {
  const router = require('../users');
  const a = express();
  a.use(express.json());
  a.use('/api/admin/users', router);
  return a;
};

/**
 * Criação SEMPRE fora do contexto de tenant: o hook de escrita carimbaria a empresa
 * do ator e não daria para montar o caso do alvo sem `tenantId`, que é o ponto.
 */
const createUser = (fields) =>
  mongoose.models.User.create({ provider: 'local', role: 'USER', ...fields });

const readUser = (id) =>
  mongoose.models.User.findById(id).select('role tenantId crossTenantRead').lean();

const asTenantAdmin = (tenantId = EMPRESA_A) => {
  mockCurrentUser = {
    _id: new mongoose.Types.ObjectId(),
    id: new mongoose.Types.ObjectId().toString(),
    role: 'ADMIN',
    tenantId,
  };
};

const asPinnedGlobalAdmin = (tenantId = EMPRESA_A) => {
  mockCurrentUser = {
    _id: new mongoose.Types.ObjectId(),
    id: new mongoose.Types.ObjectId().toString(),
    role: 'ADMIN',
    tenantId,
    crossTenantRead: true,
  };
};

const patchRole = (id, body) => request(app()).patch(`/api/admin/users/${id}/role`).send(body);

describe('PATCH role — alvo invisível para o ator (o bug do item 11)', () => {
  it('admin de empresa promove alvo SEM tenantId resolvido por DOMÍNIO, e a empresa é carimbada', async () => {
    const alvo = await createUser({ email: 'ana@empresa-a.test', name: 'Ana' });
    asTenantAdmin(EMPRESA_A);

    const res = await patchRole(alvo._id.toString(), { role: 'ADMIN' });

    expect(res.status).toBe(200);
    const depois = await readUser(alvo._id);
    expect(depois.role).toBe('ADMIN');
    /* Sem o carimbo o alvo virava ADMIN sem empresa = admin GLOBAL pela definição
     * canônica (`!tenantId || crossTenantRead`). */
    expect(depois.tenantId).toBe(EMPRESA_A);
  });

  it('admin de empresa promove alvo SEM tenantId resolvido por GRUPO', async () => {
    /* Degrau de grupo da cascata. Depende de `idOnTheSource` estar na projeção da
     * busca do alvo: é a chave de `Group.memberIds`. Sem ela este caso continua 404
     * mesmo com o `runAsSystem`, porque a cascata não acha a empresa. */
    const alvo = await createUser({
      email: 'bruno@dominio-nao-mapeado.test',
      name: 'Bruno',
      idOnTheSource: 'scim-bruno',
    });
    await mongoose.models.Group.create({ name: 'Todos_A', memberIds: ['scim-bruno'] });
    asTenantAdmin(EMPRESA_A);

    const res = await patchRole(alvo._id.toString(), { role: 'ADMIN' });

    expect(res.status).toBe(200);
    const depois = await readUser(alvo._id);
    expect(depois.role).toBe('ADMIN');
    expect(depois.tenantId).toBe(EMPRESA_A);
  });

  it('não carimba quando o alvo já tem empresa', async () => {
    const alvo = await createUser({
      email: 'carla@empresa-a.test',
      name: 'Carla',
      tenantId: EMPRESA_A,
    });
    asTenantAdmin(EMPRESA_A);

    const res = await patchRole(alvo._id.toString(), { role: 'ADMIN' });

    expect(res.status).toBe(200);
    expect((await readUser(alvo._id)).tenantId).toBe(EMPRESA_A);
  });
});

describe('PATCH role — isolamento, agora que o gate de empresa é a única barreira', () => {
  it('404 para alvo carimbado em OUTRA empresa, e nada muda no banco', async () => {
    /* Este é o teste que autoriza o `runAsSystem`: com o filtro do ALS fora, o gate
     * de empresa passa a ser a única barreira. O primeiro degrau da cascata é o
     * `tenantId` já carimbado, então o alvo resolve para a empresa dele. */
    const alvo = await createUser({
      email: 'dora@empresa-b.test',
      name: 'Dora',
      tenantId: EMPRESA_B,
    });
    asTenantAdmin(EMPRESA_A);

    const res = await patchRole(alvo._id.toString(), { role: 'ADMIN' });

    expect(res.status).toBe(404);
    expect((await readUser(alvo._id)).role).toBe('USER');
  });

  it('404 para alvo SEM tenantId cujo domínio mapeia para outra empresa', async () => {
    const alvo = await createUser({ email: 'elo@empresa-b.test', name: 'Elo' });
    asTenantAdmin(EMPRESA_A);

    const res = await patchRole(alvo._id.toString(), { role: 'ADMIN' });

    expect(res.status).toBe(404);
    expect((await readUser(alvo._id)).role).toBe('USER');
  });

  it('404 para alvo SEM tenantId que não resolve para empresa nenhuma', async () => {
    const alvo = await createUser({ email: 'fred@dominio-solto.test', name: 'Fred' });
    asTenantAdmin(EMPRESA_A);

    const res = await patchRole(alvo._id.toString(), { role: 'ADMIN' });

    expect(res.status).toBe(404);
    expect((await readUser(alvo._id)).role).toBe('USER');
  });

  it('404 quando admin de empresa tenta rebaixar um admin GLOBAL da própria empresa', async () => {
    const alvo = await createUser({
      email: 'gil@empresa-a.test',
      name: 'Gil',
      role: 'ADMIN',
      tenantId: EMPRESA_A,
      crossTenantRead: true,
    });
    asTenantAdmin(EMPRESA_A);

    const res = await patchRole(alvo._id.toString(), { role: 'USER' });

    expect(res.status).toBe(404);
    expect((await readUser(alvo._id)).role).toBe('ADMIN');
  });
});

describe('PATCH role — escrita do admin global pinado, com o hook real', () => {
  it('404 em vez de 200 falso quando a escrita não casa documento', async () => {
    /* `writeMiddleware` é sempre estrito e não consulta `crossTenantRead`, que NÃO vale na
     * escrita: o ator pinado em empresa-a escrevendo em empresa-b casa zero documentos.
     * A resposta era montada a partir do valor PEDIDO e voltava 200 "agora é ADMIN" com
     * o banco intocado. Na suíte mockada isso só pôde ser testado forçando
     * `updateUser` a devolver `null`; aqui é o plugin de verdade que produz o `null`. */
    const alvo = await createUser({
      email: 'hugo@empresa-b.test',
      name: 'Hugo',
      tenantId: EMPRESA_B,
    });
    asPinnedGlobalAdmin(EMPRESA_A);

    const res = await patchRole(alvo._id.toString(), { role: 'ADMIN' });

    expect(res.status).toBe(404);
    expect(res.body.user).toBeUndefined();
    expect((await readUser(alvo._id)).role).toBe('USER');
  });

  it('escreve normalmente na própria empresa', async () => {
    const alvo = await createUser({
      email: 'ines@empresa-a.test',
      name: 'Ines',
      tenantId: EMPRESA_A,
    });
    asPinnedGlobalAdmin(EMPRESA_A);

    const res = await patchRole(alvo._id.toString(), { role: 'ADMIN' });

    expect(res.status).toBe(200);
    expect((await readUser(alvo._id)).role).toBe('ADMIN');
  });
});
