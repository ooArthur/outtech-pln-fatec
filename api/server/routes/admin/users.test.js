/**
 * Rota de Usuários do painel admin — filtro por empresa e lista de empresas.
 *
 * ⚠️ O que este arquivo prova, e que o unit test de `packages/api` NÃO prova:
 * aqui rodam as funções REAIS de escopo e de cascata — `resolveTenantScope`
 * (`~/server/utils/tenantScope`) e `buildTenantCompanyResolver`
 * (`~/server/utils/tenantResolution`, que por sua vez usa o `resolveTenant` real
 * de `@librechat/api`). O spec do pacote injeta dublês dessas duas; se a rota
 * esquecer de injetá-las, ou injetar a função errada, só este arquivo pega.
 *
 * Critério de aceite: tem que ficar VERMELHO se o gate de isolamento sair do
 * handler, se a leitura dos sem-empresa sair, ou se `/tenants` voltar a ler
 * `User.distinct('tenantId')`. Se passar sem isso, o harness não prova nada.
 *
 * `~/models` e `~/db/models` são mockados porque o alvo aqui é o FILTRO que
 * chega ao Mongo e a decisão de isolamento — não o driver. Mesmo recorte de
 * `budget.test.js`, a rota que estabeleceu este padrão.
 */

jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));

// `let` para cada teste reatribuir o ator antes da requisição — mesmo padrão de
// budget.test.js / presence.test.js.
let mockUser = { tenantId: null };
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));

const mockFindUsers = jest.fn();
const mockCountUsers = jest.fn();
jest.mock('~/models', () => ({
  findUsers: (...args) => mockFindUsers(...args),
  countUsers: (...args) => mockCountUsers(...args),
  deleteUserById: jest.fn(),
  deleteConfig: jest.fn(),
  deleteAclEntries: jest.fn(),
}));

const mockGroupFind = jest.fn();
jest.mock('~/db/models', () => ({
  Group: { find: (...args) => mockGroupFind(...args) },
}));

const express = require('express');
const request = require('supertest');

const EMPRESA_A = 'empresa-a';
const EMPRESA_B = 'empresa-b';

/** `Group.find(...).lean()` — a cascata real chama `.lean()`. */
const leanOf = (docs) => ({ lean: () => Promise.resolve(docs) });

const makeApp = () => {
  const router = require('./users');
  const app = express();
  app.use(express.json());
  app.use('/api/admin/users', router);
  return app;
};

/** Divide as duas leituras do handler: empresa carimbada vs. sem empresa. */
function mockUsersReads({ stamped = [], unstamped = [] }) {
  mockFindUsers.mockImplementation((filter) => {
    if (filter.tenantId === null) {
      return Promise.resolve(unstamped);
    }
    return Promise.resolve(stamped.filter((u) => u.tenantId === filter.tenantId));
  });
}

const userDoc = (over = {}) => ({
  _id: over._id ?? `id-${over.name ?? 'x'}`,
  name: over.name ?? 'Pessoa',
  email: over.email ?? 'pessoa@empresa-a.test',
  role: 'USER',
  provider: 'openid',
  tenantId: null,
  createdAt: new Date('2025-01-01'),
  updatedAt: new Date('2025-01-01'),
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = { tenantId: null };
  mockCountUsers.mockResolvedValue(0);
  mockFindUsers.mockResolvedValue([]);
  mockGroupFind.mockReturnValue(leanOf([]));
  process.env.TENANT_DOMAIN_MAP = JSON.stringify({
    'empresa-a.test': EMPRESA_A,
    'empresa-b.test': EMPRESA_B,
  });
  process.env.TENANT_GROUP_MAP = JSON.stringify({
    All_Users_Empresa_A: EMPRESA_A,
    All_Users_Empresa_B: EMPRESA_B,
  });
});

afterEach(() => {
  delete process.env.TENANT_DOMAIN_MAP;
  delete process.env.TENANT_GROUP_MAP;
});

describe('GET /api/admin/users — filtro por empresa (resolveTenantScope real)', () => {
  it('sem ?tenantId= mantém a paginação do Mongo e não monta a cascata', async () => {
    mockCountUsers.mockResolvedValue(7);
    mockFindUsers.mockResolvedValue([userDoc({ name: 'Ana', tenantId: EMPRESA_A })]);

    const res = await request(makeApp()).get('/api/admin/users').expect(200);

    expect(res.body.total).toBe(7);
    expect(mockCountUsers).toHaveBeenCalled();
    // A cascata lê grupos; não montá-la é o que mantém o caminho atual barato.
    expect(mockGroupFind).not.toHaveBeenCalled();
  });

  it('admin global com ?tenantId=A vê a empresa A, inclusive quem só o grupo resolve', async () => {
    mockUsersReads({
      stamped: [userDoc({ name: 'Ana', email: 'ana@outro.test', tenantId: EMPRESA_A })],
      unstamped: [userDoc({ name: 'Bruno', email: 'bruno@nao-mapeado.test', _id: 'id-bruno' })],
    });
    // Bruno só existe na empresa A por associação de grupo (SCIM, nunca logou).
    mockGroupFind.mockReturnValue(
      leanOf([{ name: 'All_Users_Empresa_A', memberIds: ['id-bruno'] }]),
    );

    const res = await request(makeApp()).get(`/api/admin/users?tenantId=${EMPRESA_A}`).expect(200);

    expect(res.body.users.map((u) => u.name).sort()).toEqual(['Ana', 'Bruno']);
    expect(res.body.total).toBe(2);
    // Bruno não tem tenantId no documento; a linha mostra a empresa resolvida.
    expect(res.body.users.find((u) => u.name === 'Bruno').tenantId).toBe(EMPRESA_A);
  });

  it('GATE: quem não tem empresa carimbada e resolve para outra empresa não entra', async () => {
    mockUsersReads({
      stamped: [userDoc({ name: 'Ana', tenantId: EMPRESA_A })],
      unstamped: [
        userDoc({ name: 'Carla', email: 'carla@empresa-b.test', _id: 'id-carla' }),
        userDoc({ name: 'Bruno', email: 'bruno@empresa-a.test', _id: 'id-bruno' }),
      ],
    });

    const res = await request(makeApp()).get(`/api/admin/users?tenantId=${EMPRESA_A}`).expect(200);

    const nomes = res.body.users.map((u) => u.name);
    expect(nomes).not.toContain('Carla');
    expect(nomes.sort()).toEqual(['Ana', 'Bruno']);
  });

  it('SEGURANÇA: ator fixado em A com ?tenantId=B continua vendo só A', async () => {
    mockUser = { tenantId: EMPRESA_A };
    mockUsersReads({
      stamped: [
        userDoc({ name: 'Ana', tenantId: EMPRESA_A }),
        userDoc({ name: 'Carla', tenantId: EMPRESA_B }),
      ],
      // Não-vazia e resolvendo para B: sem o gate, Diana vazaria.
      unstamped: [userDoc({ name: 'Diana', email: 'diana@empresa-b.test', _id: 'id-diana' })],
    });

    const res = await request(makeApp()).get(`/api/admin/users?tenantId=${EMPRESA_B}`).expect(200);

    expect(res.body.users.map((u) => u.name)).toEqual(['Ana']);
    expect(res.body.total).toBe(1);
    // Trava também no filtro mandado ao Mongo: um 200 pelo motivo errado não passa.
    const filtros = mockFindUsers.mock.calls.map((c) => c[0]);
    expect(filtros).toContainEqual(expect.objectContaining({ tenantId: EMPRESA_A }));
    expect(filtros).not.toContainEqual(expect.objectContaining({ tenantId: EMPRESA_B }));
  });

  it('admin global com slug inválido recebe 400, não a lista de todas as empresas', async () => {
    mockUsersReads({
      stamped: [userDoc({ name: 'Ana', tenantId: EMPRESA_A })],
      unstamped: [userDoc({ name: 'Carla', email: 'carla@empresa-b.test' })],
    });

    const res = await request(makeApp()).get('/api/admin/users?tenantId=NAO VALE').expect(400);

    expect(res.body.error).toMatch(/tenantId must be lowercase/);
    expect(mockFindUsers).not.toHaveBeenCalled();
  });

  it('duas empresas no mesmo parâmetro recebem 400, não a lista inteira', async () => {
    mockUsersReads({
      stamped: [
        userDoc({ name: 'Ana', tenantId: EMPRESA_A }),
        userDoc({ name: 'Carla', tenantId: EMPRESA_B }),
      ],
    });

    // `?tenantId=a&tenantId=b` chega como array em `req.query.tenantId`.
    const res = await request(makeApp())
      .get(`/api/admin/users?tenantId=${EMPRESA_A}&tenantId=${EMPRESA_B}`)
      .expect(400);

    expect(res.body.error).toMatch(/tenantId must be lowercase/);
    // O desfecho perigoso não é o erro, é a listagem completa em silêncio.
    expect(mockFindUsers).not.toHaveBeenCalled();
    expect(mockCountUsers).not.toHaveBeenCalled();
  });

  it('pagina em memória no caminho filtrado, do mais novo para o mais antigo', async () => {
    const stamped = [0, 1, 2, 3, 4].map((i) =>
      userDoc({
        _id: `id-${i}`,
        name: `User ${i}`,
        tenantId: EMPRESA_A,
        createdAt: new Date(2025, 0, i + 1),
      }),
    );
    mockUsersReads({ stamped });
    mockCountUsers.mockResolvedValue(999);

    const res = await request(makeApp())
      .get(`/api/admin/users?tenantId=${EMPRESA_A}&limit=2&offset=2`)
      .expect(200);

    expect(res.body.users.map((u) => u.name)).toEqual(['User 2', 'User 1']);
    expect(res.body.total).toBe(5);
    expect(mockCountUsers).not.toHaveBeenCalled();
  });
});

describe('GET /api/admin/users/tenants', () => {
  it('devolve as empresas da CONFIGURAÇÃO, não as gravadas nos usuários', async () => {
    const res = await request(makeApp()).get('/api/admin/users/tenants').expect(200);

    expect(res.body.tenants).toEqual([EMPRESA_A, EMPRESA_B]);
    // A fonte crua (`User.distinct`) perderia empresa sem ninguém carimbado —
    // era exatamente o bug. Nenhuma leitura de usuário deve acontecer aqui.
    expect(mockFindUsers).not.toHaveBeenCalled();
  });

  it('inclui empresa que existe só no mapa de grupos (ninguém carimbado ainda)', async () => {
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({});
    process.env.TENANT_GROUP_MAP = JSON.stringify({ All_Users_Nova: 'nova-empresa' });

    const res = await request(makeApp()).get('/api/admin/users/tenants').expect(200);

    expect(res.body.tenants).toEqual(['nova-empresa']);
  });

  it('ator fixado numa empresa só vê a própria — o dropdown não nomeia outra', async () => {
    mockUser = { tenantId: EMPRESA_A };

    const res = await request(makeApp()).get('/api/admin/users/tenants').expect(200);

    expect(res.body.tenants).toEqual([EMPRESA_A]);
  });

  it('admin global com crossTenantRead recebe a lista completa', async () => {
    /* `tenantId` próprio + `crossTenantRead` é o admin global do schema. Sem esta
     * exceção o dropdown não ofereceria nenhuma outra empresa, e a correção do
     * `resolveTenantScope` ficaria inútil na prática: ele poderia filtrar por
     * outra empresa, mas a tela não teria como oferecê-la. */
    mockUser = { tenantId: EMPRESA_A, crossTenantRead: true };

    const res = await request(makeApp()).get('/api/admin/users/tenants').expect(200);

    expect(res.body.tenants).toEqual([EMPRESA_A, EMPRESA_B]);
  });
});

describe('GET /api/admin/users — admin global com crossTenantRead', () => {
  it('sem parâmetro vê TODAS as empresas, não só a própria', async () => {
    mockUser = { tenantId: EMPRESA_A, crossTenantRead: true };
    mockCountUsers.mockResolvedValue(2);
    mockFindUsers.mockResolvedValue([
      userDoc({ name: 'Ana', tenantId: EMPRESA_A }),
      userDoc({ name: 'Dora', tenantId: EMPRESA_B }),
    ]);

    const res = await request(makeApp()).get('/api/admin/users').expect(200);

    expect(res.body.users.map((u) => u.name).sort()).toEqual(['Ana', 'Dora']);
    // Sem empresa resolvida: caminho barato do Mongo, sem cascata.
    expect(mockGroupFind).not.toHaveBeenCalled();
    expect(mockCountUsers).toHaveBeenCalled();
  });

  it('pode estreitar para outra empresa por ?tenantId=', async () => {
    mockUser = { tenantId: EMPRESA_A, crossTenantRead: true };
    mockUsersReads({
      stamped: [
        userDoc({ name: 'Ana', tenantId: EMPRESA_A }),
        userDoc({ name: 'Dora', tenantId: EMPRESA_B }),
      ],
    });

    const res = await request(makeApp()).get(`/api/admin/users?tenantId=${EMPRESA_B}`).expect(200);

    expect(res.body.users.map((u) => u.name)).toEqual(['Dora']);
    const filtros = mockFindUsers.mock.calls.map((c) => c[0]);
    expect(filtros).toContainEqual(expect.objectContaining({ tenantId: EMPRESA_B }));
  });
});
