import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels } from '~/models';
import { createUserMethods } from './user';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';

jest.mock('~/crypto', () => ({
  signPayload: jest.fn().mockResolvedValue('mocked-token'),
}));

/**
 * Por que a criação manual de conta pelo painel (`POST /api/admin/users`) grava DENTRO
 * do contexto da empresa da conta, e não sob `runAsSystem`: com os modelos reais e o
 * plugin de isolamento, o saldo inicial só nasce na empresa certa no contexto dela.
 *
 * Banco real em memória: o que importa aqui é o carimbo que o plugin faz (ou não faz),
 * e um dublê do modelo não provaria isso.
 */

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof createUserMethods>;

const saldo = { enabled: true, startBalance: 1000 };

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createUserMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

async function lerSemContexto(userId: unknown) {
  const user = await mongoose.models.User.findById(userId).lean<{ tenantId?: string }>();
  const balance = await mongoose.models.Balance.findOne({ user: userId }).lean<{
    tenantId?: string;
    tokenCredits?: number;
  }>();
  return { user, balance };
}

describe('createUser no contexto da empresa da conta', () => {
  it('usuário e saldo inicial nascem na mesma empresa', async () => {
    const criado = (await tenantStorage.run({ tenantId: 'empresa-a' }, async () =>
      methods.createUser(
        { provider: 'local', email: 'a@empresa-a.test', name: 'Pessoa A', tenantId: 'empresa-a' },
        saldo,
        true,
        true,
      ),
    )) as { _id: unknown };

    const { user, balance } = await lerSemContexto(criado._id);
    expect(user?.tenantId).toBe('empresa-a');
    expect(balance?.tenantId).toBe('empresa-a');
    expect(balance?.tokenCredits).toBe(1000);
  });

  it('deploy sem empresas: sem contexto, usuário e saldo sem empresa', async () => {
    const criado = (await methods.createUser(
      { provider: 'local', email: 'b@exemplo.test', name: 'Pessoa B' },
      saldo,
      true,
      true,
    )) as { _id: unknown };

    const { user, balance } = await lerSemContexto(criado._id);
    expect(user?.tenantId).toBeUndefined();
    expect(balance?.tenantId).toBeUndefined();
    expect(balance?.tokenCredits).toBe(1000);
  });

  /**
   * O caminho que a rota EVITA, registrado para ninguém "simplificar" para
   * `runAsSystem`: o usuário guarda a empresa que veio no documento, mas o saldo inicial
   * nasce sem empresa, e a leitura escopada da empresa nunca o encontraria.
   */
  it('sob runAsSystem o saldo inicial nasceria fora da empresa do usuário', async () => {
    const criado = (await runAsSystem(async () =>
      methods.createUser(
        { provider: 'local', email: 'c@empresa-a.test', name: 'Pessoa C', tenantId: 'empresa-a' },
        saldo,
        true,
        true,
      ),
    )) as { _id: unknown };

    const { user, balance } = await lerSemContexto(criado._id);
    expect(user?.tenantId).toBe('empresa-a');
    expect(balance?.tenantId).not.toBe('empresa-a');
  });
});

/**
 * MAX_USERS é o teto do deploy inteiro (licença), não por empresa. A criação pelo painel
 * roda no contexto da empresa da conta, e o plugin de isolamento recortaria a contagem
 * para a empresa: com duas contas em A, a empresa B "teria" zero e passaria do teto.
 */
describe('MAX_USERS dentro do contexto de uma empresa', () => {
  const original = process.env.MAX_USERS;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.MAX_USERS;
    } else {
      process.env.MAX_USERS = original;
    }
  });

  const criarEm = (empresa: string, email: string) =>
    tenantStorage.run({ tenantId: empresa }, async () =>
      methods.createUser(
        { provider: 'local', email, name: email, tenantId: empresa },
        saldo,
        true,
        true,
      ),
    );

  it('conta as contas de todas as empresas', async () => {
    process.env.MAX_USERS = '2';
    await criarEm('empresa-a', 'um@empresa-a.test');
    await criarEm('empresa-a', 'dois@empresa-a.test');

    await expect(criarEm('empresa-b', 'tres@empresa-b.test')).rejects.toMatchObject({
      code: 'USER_LIMIT_REACHED',
    });
    expect(await runAsSystem(() => mongoose.models.User.countDocuments({}))).toBe(2);
  });

  it('abaixo do teto, cria normalmente na outra empresa', async () => {
    process.env.MAX_USERS = '3';
    await criarEm('empresa-a', 'um@empresa-a.test');
    await criarEm('empresa-a', 'dois@empresa-a.test');

    const criado = (await criarEm('empresa-b', 'tres@empresa-b.test')) as { _id: unknown };
    const { user } = await lerSemContexto(criado._id);
    expect(user?.tenantId).toBe('empresa-b');
  });
});
