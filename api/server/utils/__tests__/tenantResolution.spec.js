/**
 * `resolveCompanyUsers` — o conjunto de donos de uma empresa pela cascata.
 *
 * Sustenta os 4 endpoints de uso/custo (`routes/admin/analytics.js`), que
 * filtram `Transaction`/`Balance` por `user: { $in: ids }` a partir daqui em vez
 * de pelo `tenantId` do próprio documento. Os testes de rota provam o filtro que
 * chega ao Mongo; este arquivo prova o CONTRATO do helper: a ordem da cascata, o
 * gate de isolamento, e o fail-closed sem empresa.
 *
 * Critério de aceite: vermelho se o gate sair, se a leitura dos sem-empresa
 * sair, ou se o helper passar a aceitar escopo vazio.
 */

jest.mock('@librechat/data-schemas', () => ({
  /* Contexto de isolamento transparente: o que importa aqui é o filtro pedido,
   * não a AsyncLocalStorage. O teste de que a leitura dos sem-empresa acontece
   * FORA do contexto é a asserção sobre `runAsSystem` ter sido usada. */
  runAsSystem: jest.fn((fn) => fn()),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const mockUserFind = jest.fn();
const mockGroupFind = jest.fn();
jest.mock('~/db/models', () => ({
  User: { find: (...args) => mockUserFind(...args) },
  Group: { find: (...args) => mockGroupFind(...args) },
}));

const { runAsSystem } = require('@librechat/data-schemas');
const { resolveCompanyUsers, resolveCompaniesForUserIds } = require('../tenantResolution');

const leanOf = (docs) => ({ lean: () => Promise.resolve(docs) });

const userDoc = (over = {}) => ({
  _id: over.id ?? 'id-x',
  name: over.name ?? 'Pessoa',
  email: over.email ?? 'pessoa@empresa-a.test',
  role: 'USER',
  tenantId: over.tenantId ?? null,
  ...(over.idOnTheSource ? { idOnTheSource: over.idOnTheSource } : {}),
});

function seed({ stamped = [], unstamped = [], groups = [] } = {}) {
  mockUserFind.mockImplementation((filter) =>
    leanOf(
      filter?.tenantId === null
        ? unstamped
        : stamped.filter((u) => u.tenantId === filter?.tenantId),
    ),
  );
  mockGroupFind.mockReturnValue(leanOf(groups));
}

const names = (users) => users.map((u) => u.name).sort();

beforeEach(() => {
  jest.clearAllMocks();
  seed();
  process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'empresa-a.test': 'empresa-a' });
  process.env.TENANT_GROUP_MAP = JSON.stringify({ All_Users_A: 'empresa-a' });
});

afterEach(() => {
  delete process.env.TENANT_DOMAIN_MAP;
  delete process.env.TENANT_GROUP_MAP;
});

describe('resolveCompanyUsers', () => {
  it('fail-closed: estoura sem empresa em escopo, em vez de devolver a plataforma', async () => {
    seed({ stamped: [userDoc({ name: 'Ana', tenantId: 'empresa-a' })] });

    await expect(resolveCompanyUsers(undefined)).rejects.toThrow(/requires a resolved company/);
    await expect(resolveCompanyUsers('')).rejects.toThrow(/requires a resolved company/);
    // O perigo não é o erro, é a resposta silenciosa com todo mundo dentro.
    expect(mockUserFind).not.toHaveBeenCalled();
  });

  it('inclui quem tem a empresa carimbada', async () => {
    seed({ stamped: [userDoc({ name: 'Ana', tenantId: 'empresa-a' })] });

    const users = await resolveCompanyUsers('empresa-a');

    expect(names(users)).toEqual(['Ana']);
    expect(mockUserFind).toHaveBeenCalledWith({ tenantId: 'empresa-a' }, expect.any(String));
  });

  it('inclui quem só o domínio de e-mail resolve', async () => {
    seed({ unstamped: [userDoc({ name: 'Bruno', email: 'bruno@empresa-a.test' })] });

    const users = await resolveCompanyUsers('empresa-a');

    expect(names(users)).toEqual(['Bruno']);
    // A empresa da linha é a RESOLVIDA, não o campo cru (que é nulo aqui).
    expect(users[0].tenantId).toBe('empresa-a');
  });

  it('inclui quem só o grupo resolve, casando por idOnTheSource', async () => {
    seed({
      unstamped: [
        userDoc({
          id: 'mongo-id',
          name: 'Carla',
          email: 'carla@dominio-nao-mapeado.test',
          idOnTheSource: 'entra-id',
        }),
      ],
      groups: [{ name: 'All_Users_A', memberIds: ['entra-id'] }],
    });

    const users = await resolveCompanyUsers('empresa-a');

    // `memberIds` guarda `idOnTheSource || _id`; indexar por `_id` deixaria de
    // fora justamente quem veio do SCIM.
    expect(names(users)).toEqual(['Carla']);
    expect(users[0].tenantId).toBe('empresa-a');
  });

  it('GATE: quem resolve para outra empresa não entra', async () => {
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({
      'empresa-a.test': 'empresa-a',
      'empresa-b.test': 'empresa-b',
    });
    seed({
      stamped: [userDoc({ name: 'Ana', tenantId: 'empresa-a' })],
      unstamped: [
        userDoc({ name: 'Carla', email: 'carla@empresa-b.test' }),
        userDoc({ name: 'Bruno', email: 'bruno@empresa-a.test' }),
      ],
    });

    const users = await resolveCompanyUsers('empresa-a');

    expect(names(users)).toEqual(['Ana', 'Bruno']);
    expect(names(users)).not.toContain('Carla');
  });

  it('GATE: quem não resolve para empresa nenhuma não entra', async () => {
    seed({
      stamped: [userDoc({ name: 'Ana', tenantId: 'empresa-a' })],
      unstamped: [userDoc({ name: 'Orfa', email: 'orfa@dominio-nao-mapeado.test' })],
    });

    const users = await resolveCompanyUsers('empresa-a');

    expect(names(users)).toEqual(['Ana']);
  });

  it('lê os sem-empresa fora do contexto de isolamento', async () => {
    seed({ stamped: [userDoc({ name: 'Ana', tenantId: 'empresa-a' })] });

    await resolveCompanyUsers('empresa-a');

    // Duas escapadas, ambas necessárias: a leitura dos sem-empresa aqui, e a
    // leitura de grupos dentro da cascata. Dentro do contexto de um ator com
    // empresa, o plugin injetaria `.where({ tenantId })` por cima de
    // `{ tenantId: null }` — filtro contraditório, zero resultados, subcontagem
    // de volta em silêncio; e os grupos voltariam só os da própria empresa,
    // fazendo o degrau de grupo evaporar.
    expect(runAsSystem).toHaveBeenCalledTimes(2);
    expect(mockUserFind).toHaveBeenCalledWith({ tenantId: null }, expect.any(String));
  });

  it('pede idOnTheSource na projeção, sem o qual o degrau de grupo nunca casa', async () => {
    await resolveCompanyUsers('empresa-a');

    for (const call of mockUserFind.mock.calls) {
      expect(call[1]).toContain('idOnTheSource');
    }
  });

  it('não lê grupos quando o mapa de grupos está vazio', async () => {
    delete process.env.TENANT_GROUP_MAP;
    seed({ stamped: [userDoc({ name: 'Ana', tenantId: 'empresa-a' })] });

    await resolveCompanyUsers('empresa-a');

    // Degrau desligado: ler a coleção inteira de grupos seria trabalho jogado fora.
    expect(mockGroupFind).not.toHaveBeenCalled();
  });
});

/**
 * O inverso de `resolveCompanyUsers`: "de que empresa é cada um destes".
 *
 * Sustenta os relatórios que quebram TODAS as empresas de uma vez. Eles partem
 * das transações SEM carimbo agrupadas por dono, e só esses donos — o resíduo —
 * precisam ser resolvidos. Era a premissa de custo que fazia esses relatórios
 * parecerem caros de corrigir.
 */
describe('resolveCompaniesForUserIds', () => {
  it('mapeia cada dono para a empresa resolvida pela cascata', async () => {
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({
      'empresa-a.test': 'empresa-a',
      'empresa-b.test': 'empresa-b',
    });
    mockUserFind.mockImplementation((filter) =>
      leanOf(
        filter?._id?.$in
          ? [
              userDoc({ id: 'u-a', email: 'ana@empresa-a.test' }),
              userDoc({ id: 'u-b', email: 'bruno@empresa-b.test' }),
            ]
          : [],
      ),
    );

    const companies = await resolveCompaniesForUserIds(['u-a', 'u-b']);

    expect(companies.get('u-a')).toBe('empresa-a');
    expect(companies.get('u-b')).toBe('empresa-b');
  });

  it('não devolve empresa para quem não resolve', async () => {
    mockUserFind.mockImplementation((filter) =>
      leanOf(filter?._id?.$in ? [userDoc({ id: 'u-orfa', email: 'x@nao-mapeado.test' })] : []),
    );

    const companies = await resolveCompaniesForUserIds(['u-orfa']);

    expect(companies.get('u-orfa')).toBeNull();
  });

  it('omite o dono que não existe mais, em vez de inventar empresa', async () => {
    // Usuário apagado: a leitura não o encontra. Quem chama cai na sentinela.
    mockUserFind.mockImplementation(() => leanOf([]));

    const companies = await resolveCompaniesForUserIds(['u-apagado']);

    expect(companies.has('u-apagado')).toBe(false);
  });

  it('não consulta nada com lista vazia', async () => {
    await expect(resolveCompaniesForUserIds([])).resolves.toEqual(new Map());
    await expect(resolveCompaniesForUserIds(undefined)).resolves.toEqual(new Map());

    // O custo é proporcional ao resíduo pedido; zero pedido, zero consulta.
    expect(mockUserFind).not.toHaveBeenCalled();
    expect(mockGroupFind).not.toHaveBeenCalled();
  });

  it('pede só os ids pedidos, nunca a base inteira', async () => {
    mockUserFind.mockImplementation(() => leanOf([]));

    await resolveCompaniesForUserIds(['u-1', 'u-2']);

    expect(mockUserFind).toHaveBeenCalledWith({ _id: { $in: ['u-1', 'u-2'] } }, expect.any(String));
  });
});
