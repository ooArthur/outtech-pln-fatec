import { Types } from 'mongoose';
import { SystemRoles } from 'librechat-data-provider';
import { getTenantId } from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import type { AdminUsersDeps } from './users';
import { createAdminUsersHandlers } from './users';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

/**
 * Criação manual de conta pelo painel (`POST /api/admin/users`).
 *
 * O que estes testes seguram, além do contrato 201/400/403/409:
 * - a chave do deploy fecha tudo (sem ela, nem a leitura de unicidade acontece);
 * - quem decide a empresa da conta é o servidor: ator preso a uma empresa só cria na
 *   dele; admin raiz em deploy multiempresa precisa escolher uma empresa CONHECIDA; em
 *   deploy sem empresas, ninguém nasce com empresa;
 * - a gravação roda no contexto da empresa da conta (o saldo inicial nasce nela) e a
 *   unicidade do e-mail é conferida em todas as empresas;
 * - toda conta criada vai para a auditoria, sem a senha.
 */

const ENV_KEYS = [
  'ALLOW_ADMIN_USER_CREATE',
  'ALLOW_EMAIL_LOGIN',
  'SINGLE_TENANT_MODE',
  'TENANT_DOMAIN_MAP',
  'TENANT_GROUP_MAP',
] as const;
const DUAS_EMPRESAS = JSON.stringify({
  'a.example.com': 'empresa-a',
  'b.example.com': 'empresa-b',
});

const validBody = {
  name: 'Pessoa Nova',
  email: 'Pessoa.Nova@Example.com',
  password: 'sup3rsecreta',
  role: SystemRoles.USER,
};

type Actor = {
  _id?: Types.ObjectId;
  id?: string;
  role?: string;
  name?: string;
  tenantId?: string;
  crossTenantRead?: boolean;
};

const adminRaiz = (): Actor => ({
  _id: new Types.ObjectId(),
  id: 'raiz-1',
  role: 'ADMIN',
  name: 'Raiz',
});
const adminDaEmpresa = (tenantId: string, crossTenantRead?: boolean): Actor => ({
  _id: new Types.ObjectId(),
  id: `admin-${tenantId}`,
  role: 'ADMIN',
  name: `Admin ${tenantId}`,
  tenantId,
  ...(crossTenantRead !== undefined ? { crossTenantRead } : {}),
});

function createReqRes(body: Record<string, unknown> = validBody, user: Actor = adminRaiz()) {
  const req = { params: {}, query: {}, body, user } as unknown as ServerRequest;
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const res = { status, json } as unknown as Response;
  return { req, res, status, json };
}

/** Grava e devolve o documento, anotando em que contexto de empresa a gravação rodou. */
type CreateUserFn = NonNullable<AdminUsersDeps['createUser']>;

function fakeCreateUser() {
  const contextos: Array<string | undefined> = [];
  /* Tipado pela assinatura real de `deps.createUser` (o handler passa `balanceConfig`). */
  const createUser = jest.fn<ReturnType<CreateUserFn>, Parameters<CreateUserFn>>(async (data) => {
    contextos.push(getTenantId());
    return {
      _id: new Types.ObjectId(),
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-01-01'),
      ...data,
    } as Partial<IUser>;
  });
  return { createUser, contextos };
}

function createDeps(overrides: Partial<AdminUsersDeps> = {}): AdminUsersDeps {
  return {
    findUsers: jest.fn().mockResolvedValue([]),
    countUsers: jest.fn().mockResolvedValue(0),
    deleteUserById: jest.fn().mockResolvedValue({ deletedCount: 1, message: '' }),
    deleteConfig: jest.fn().mockResolvedValue(null),
    deleteAclEntries: jest.fn().mockResolvedValue(undefined),
    resolveTenantScope: (req: ServerRequest) => req.user?.tenantId,
    buildTenantCompanyResolver: jest.fn(),
    runAsSystem: jest.fn(<T>(fn: () => Promise<T>) => fn()),
    updateUser: jest.fn(),
    setUserTenantId: jest.fn().mockResolvedValue(true),
    findUser: jest.fn().mockResolvedValue(null),
    createUser: fakeCreateUser().createUser,
    hashPassword: jest.fn().mockResolvedValue('hash-bcrypt'),
    getBalanceConfig: jest.fn().mockResolvedValue({ enabled: true, startBalance: 1000 }),
    recordAudit: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as AdminUsersDeps;
}

let prevEnv: Record<string, string | undefined>;

beforeEach(() => {
  prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) {
    delete process.env[k];
  }
  process.env.ALLOW_ADMIN_USER_CREATE = 'true';
  /* Padrão dos testes: deploy de UMA empresa, declarado. Os blocos multiempresa tiram a
   * chave e põem o mapa. */
  process.env.SINGLE_TENANT_MODE = 'true';
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (prevEnv[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = prevEnv[k];
    }
  }
});

describe('POST /api/admin/users — chave do deploy', () => {
  it('desligada: 403 e nenhuma leitura nem gravação', async () => {
    delete process.env.ALLOW_ADMIN_USER_CREATE;
    const deps = createDeps();
    const { req, res, status, json } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ error: 'admin_user_create_disabled' });
    expect(deps.findUser).not.toHaveBeenCalled();
    expect(deps.createUser).not.toHaveBeenCalled();
  });

  it.each(['false', '0', 'yes', ''])('valor %p não liga a criação', async (valor) => {
    process.env.ALLOW_ADMIN_USER_CREATE = valor;
    const deps = createDeps();
    const { req, res, status } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(403);
  });

  /* Rota que esqueceu de injetar a gravação se comporta como desligada, e não quebra
   * no meio do caminho. */
  it('ligada mas sem a gravação injetada: 403', async () => {
    const deps = createDeps({ createUser: undefined });
    const { req, res, status } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(403);
  });
});

describe('POST /api/admin/users — contrato', () => {
  it('cria a conta local e devolve 201 sem a senha', async () => {
    const { createUser } = fakeCreateUser();
    const deps = createDeps({ createUser });
    const { req, res, status, json } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(201);
    const { user } = json.mock.calls[0][0];
    expect(user.email).toBe('pessoa.nova@example.com');
    expect(user.role).toBe(SystemRoles.USER);
    expect(user).not.toHaveProperty('password');
    expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('sup3rsecreta');
  });

  it('grava provider local, e-mail verificado, termos aceitos e a senha em hash', async () => {
    const { createUser } = fakeCreateUser();
    const deps = createDeps({ createUser });
    const { req, res } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(deps.hashPassword).toHaveBeenCalledWith('sup3rsecreta');
    const [data, balanceConfig] = createUser.mock.calls[0];
    expect(data).toMatchObject({
      provider: 'local',
      emailVerified: true,
      termsAccepted: true,
      password: 'hash-bcrypt',
      email: 'pessoa.nova@example.com',
    });
    expect(balanceConfig).toEqual({ enabled: true, startBalance: 1000 });
  });

  it('cria ADMIN quando pedido por um ADMIN', async () => {
    const { createUser } = fakeCreateUser();
    const deps = createDeps({ createUser });
    const { req, res, status } = createReqRes({ ...validBody, role: SystemRoles.ADMIN });

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(201);
    expect(createUser.mock.calls[0][0].role).toBe(SystemRoles.ADMIN);
  });

  /* Delegado com MANAGE_USERS por grant, mas com papel USER: não fabrica um ADMIN (nem
   * para si). Conta USER ele pode criar. */
  it('ator com papel USER não cria ADMIN: 403 role_not_allowed, sem gravar', async () => {
    const deps = createDeps();
    const delegado: Actor = { _id: new Types.ObjectId(), id: 'delegado-1', role: 'USER' };
    const { req, res, status, json } = createReqRes(
      { ...validBody, role: SystemRoles.ADMIN },
      delegado,
    );

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ error: 'role_not_allowed' });
    expect(deps.createUser).not.toHaveBeenCalled();
  });

  it('ator com papel USER cria conta USER', async () => {
    const { createUser } = fakeCreateUser();
    const deps = createDeps({ createUser });
    const delegado: Actor = { _id: new Types.ObjectId(), id: 'delegado-1', role: 'USER' };
    const { req, res, status } = createReqRes(validBody, delegado);

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(201);
    expect(createUser.mock.calls[0][0].role).toBe(SystemRoles.USER);
  });

  it.each([
    ['invalid_role', { ...validBody, role: 'SUPERADMIN' }],
    ['invalid_role', { ...validBody, role: undefined }],
    ['invalid_name', { ...validBody, name: 'ab' }],
    ['invalid_email', { ...validBody, email: 'sem-arroba' }],
    ['invalid_password', { ...validBody, password: 'curta' }],
    ['invalid_password', { ...validBody, password: 'a'.repeat(129) }],
    ['invalid_password', { ...validBody, password: '            ' }],
  ])('400 %s', async (erro, body) => {
    const deps = createDeps();
    const { req, res, status, json } = createReqRes(body);

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ error: erro });
    expect(deps.createUser).not.toHaveBeenCalled();
  });

  /* Unicidade em TODAS as empresas: e-mail repetido em duas deixaria o login local
   * ambíguo. A leitura passa por `runAsSystem`. */
  it('409 para e-mail em uso, conferido fora do contexto da empresa', async () => {
    const runAsSystem = jest.fn(<T>(fn: () => Promise<T>) => fn()) as jest.Mock &
      AdminUsersDeps['runAsSystem'];
    const findUser = jest.fn().mockResolvedValue({ _id: new Types.ObjectId() });
    const deps = createDeps({ runAsSystem, findUser });
    const { req, res, status, json } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({ error: 'email_in_use' });
    expect(runAsSystem).toHaveBeenCalledTimes(1);
    expect(findUser).toHaveBeenCalledWith({ email: 'pessoa.nova@example.com' }, 'email _id');
    expect(deps.createUser).not.toHaveBeenCalled();
  });

  it('403 quando o teto de usuários do deploy foi atingido', async () => {
    const limite = Object.assign(new Error('USER_LIMIT_REACHED'), { code: 'USER_LIMIT_REACHED' });
    const deps = createDeps({ createUser: jest.fn().mockRejectedValue(limite) });
    const { req, res, status, json } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ error: 'user_limit_reached' });
  });

  it('500 genérico em falha da gravação', async () => {
    const deps = createDeps({ createUser: jest.fn().mockRejectedValue(new Error('db fora')) });
    const { req, res, status, json } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({ error: 'Failed to create user' });
  });

  /* Duas criações simultâneas do mesmo e-mail: a segunda esbarra no índice único. */
  it('409 quando o índice único recusa a gravação (corrida)', async () => {
    const duplicado = Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
    const deps = createDeps({ createUser: jest.fn().mockRejectedValue(duplicado) });
    const { req, res, status, json } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({ error: 'email_in_use' });
  });
});

describe('POST /api/admin/users — login por e-mail desligado', () => {
  /* Conta local num deploy só com SSO ficaria fora do IdP e sem tela de login. */
  it('ALLOW_EMAIL_LOGIN=false: 403 e nenhuma leitura nem gravação', async () => {
    process.env.ALLOW_EMAIL_LOGIN = 'false';
    const deps = createDeps();
    const { req, res, status, json } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ error: 'admin_user_create_disabled' });
    expect(deps.findUser).not.toHaveBeenCalled();
    expect(deps.createUser).not.toHaveBeenCalled();
  });

  it('ALLOW_EMAIL_LOGIN ausente ou true: a criação continua disponível', async () => {
    for (const valor of [undefined, 'true']) {
      if (valor === undefined) {
        delete process.env.ALLOW_EMAIL_LOGIN;
      } else {
        process.env.ALLOW_EMAIL_LOGIN = valor;
      }
      const { createUser } = fakeCreateUser();
      const deps = createDeps({ createUser });
      const { req, res, status } = createReqRes();

      await createAdminUsersHandlers(deps).createUser(req, res);

      expect(status).toHaveBeenCalledWith(201);
    }
  });
});

describe('POST /api/admin/users — empresa da conta, deploy de empresa única', () => {
  it('admin raiz cria conta sem empresa, fora de qualquer contexto de empresa', async () => {
    const { createUser, contextos } = fakeCreateUser();
    const deps = createDeps({ createUser });
    const { req, res, status } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(201);
    expect(createUser.mock.calls[0][0]).not.toHaveProperty('tenantId');
    expect(contextos).toEqual([undefined]);
  });

  /* Empresa única ou sem mapa: pedir empresa é erro, nunca "aceito sem conferir". */
  it('pedir empresa é 400, sem gravar', async () => {
    const deps = createDeps();
    const { req, res, status, json } = createReqRes({ ...validBody, tenantId: 'empresa-a' });

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ error: 'invalid_tenant' });
    expect(deps.createUser).not.toHaveBeenCalled();
  });

  /* Sem mapa e sem a chave, o modo não foi declarado: pode ser um multiempresa que
   * perdeu o mapa, e uma conta ADMIN sem empresa ali seria um admin global. */
  it.each([SystemRoles.USER, SystemRoles.ADMIN])(
    'sem mapa e sem SINGLE_TENANT_MODE: 400 tenant_mode_required (%s), sem gravar',
    async (role) => {
      delete process.env.SINGLE_TENANT_MODE;
      const deps = createDeps();
      const { req, res, status, json } = createReqRes({ ...validBody, role });

      await createAdminUsersHandlers(deps).createUser(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'tenant_mode_required' });
      expect(deps.createUser).not.toHaveBeenCalled();
    },
  );

  it('modo empresa única: pedir empresa continua 400', async () => {
    process.env.SINGLE_TENANT_MODE = 'true';
    try {
      const deps = createDeps();
      const { req, res, status } = createReqRes({ ...validBody, tenantId: 'empresa-a' });

      await createAdminUsersHandlers(deps).createUser(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(deps.createUser).not.toHaveBeenCalled();
    } finally {
      delete process.env.SINGLE_TENANT_MODE;
    }
  });
});

describe('POST /api/admin/users — empresa da conta, deploy MULTIEMPRESA', () => {
  beforeEach(() => {
    delete process.env.SINGLE_TENANT_MODE;
    process.env.TENANT_DOMAIN_MAP = DUAS_EMPRESAS;
  });

  /* O domínio que o deploy atribui a outra empresa decide contra o pedido: senão o
   * admin da B criaria a conta de uma pessoa da A dentro da B. */
  it('admin de empresa com e-mail do domínio de OUTRA empresa: 403, sem ler nem gravar', async () => {
    const deps = createDeps();
    const { req, res, status, json } = createReqRes(
      { ...validBody, email: 'Fulano@B.Example.com' },
      adminDaEmpresa('empresa-a'),
    );

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ error: 'email_domain_other_tenant' });
    expect(deps.findUser).not.toHaveBeenCalled();
    expect(deps.createUser).not.toHaveBeenCalled();
  });

  it('admin raiz escolhendo uma empresa com e-mail do domínio de outra: 403', async () => {
    const deps = createDeps();
    const { req, res, status, json } = createReqRes({
      ...validBody,
      email: 'fulano@b.example.com',
      tenantId: 'empresa-a',
    });

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ error: 'email_domain_other_tenant' });
    expect(deps.createUser).not.toHaveBeenCalled();
  });

  it('e-mail do domínio da própria empresa (qualquer caixa): cria nela', async () => {
    const { createUser } = fakeCreateUser();
    const deps = createDeps({ createUser });
    const { req, res, status } = createReqRes(
      { ...validBody, email: 'Ciclano@A.Example.COM' },
      adminDaEmpresa('empresa-a'),
    );

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(201);
    expect(createUser.mock.calls[0][0].tenantId).toBe('empresa-a');
  });

  /* Conta sem empresa num deploy multiempresa ficaria fora de qualquer empresa e,
   * sendo ADMIN, seria um admin global fabricado por esta rota. */
  it.each([SystemRoles.USER, SystemRoles.ADMIN])(
    'admin raiz sem escolher empresa: 400 tenant_required (%s)',
    async (role) => {
      const deps = createDeps();
      const { req, res, status, json } = createReqRes({ ...validBody, role });

      await createAdminUsersHandlers(deps).createUser(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'tenant_required' });
      expect(deps.createUser).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['empresa desconhecida', 'empresa-c'],
    ['slug inválido', 'Empresa A!'],
    ['número', 42],
    ['objeto', { id: 'empresa-a' }],
  ])('admin raiz com %s: 400 invalid_tenant', async (_caso, tenantId) => {
    const deps = createDeps();
    const { req, res, status, json } = createReqRes({ ...validBody, tenantId });

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ error: 'invalid_tenant' });
    expect(deps.createUser).not.toHaveBeenCalled();
  });

  it('admin raiz escolhe empresa conhecida: grava nela, no contexto dela', async () => {
    const { createUser, contextos } = fakeCreateUser();
    const deps = createDeps({ createUser });
    const { req, res, status, json } = createReqRes({ ...validBody, tenantId: ' empresa-b ' });

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(201);
    expect(createUser.mock.calls[0][0].tenantId).toBe('empresa-b');
    expect(contextos).toEqual(['empresa-b']);
    expect(json.mock.calls[0][0].user.tenantId).toBe('empresa-b');
  });

  it('admin de empresa cria na própria empresa, no contexto dela', async () => {
    const { createUser, contextos } = fakeCreateUser();
    const deps = createDeps({ createUser });
    const { req, res, status } = createReqRes(validBody, adminDaEmpresa('empresa-a'));

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(201);
    expect(createUser.mock.calls[0][0].tenantId).toBe('empresa-a');
    expect(contextos).toEqual(['empresa-a']);
  });

  it('admin de empresa pode repetir a própria empresa no corpo', async () => {
    const deps = createDeps();
    const { req, res, status } = createReqRes(
      { ...validBody, tenantId: 'empresa-a' },
      adminDaEmpresa('empresa-a'),
    );

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(201);
  });

  /* Recusar, não ignorar: ignorar em silêncio faria a tela dizer que criou numa
   * empresa e a conta nascer em outra. */
  it('admin de empresa pedindo OUTRA empresa: 403, sem gravar', async () => {
    const deps = createDeps();
    const { req, res, status, json } = createReqRes(
      { ...validBody, tenantId: 'empresa-b' },
      adminDaEmpresa('empresa-a'),
    );

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ error: 'tenant_not_allowed' });
    expect(deps.findUser).not.toHaveBeenCalled();
    expect(deps.createUser).not.toHaveBeenCalled();
  });

  /* `crossTenantRead` libera LEITURA entre empresas, não escrita: o global promovido
   * cria na própria empresa, como em `groups.ts`. */
  it('admin global promovido pedindo outra empresa: 403', async () => {
    const deps = createDeps();
    const { req, res, status } = createReqRes(
      { ...validBody, tenantId: 'empresa-b' },
      adminDaEmpresa('empresa-a', true),
    );

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(deps.createUser).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/users — auditoria', () => {
  it('registra a conta criada, com ator, empresa e papel, sem e-mail nem senha', async () => {
    delete process.env.SINGLE_TENANT_MODE;
    process.env.TENANT_DOMAIN_MAP = DUAS_EMPRESAS;
    const recordAudit = jest.fn().mockResolvedValue(undefined);
    const { createUser } = fakeCreateUser();
    const deps = createDeps({ recordAudit, createUser });
    const { req, res, json } = createReqRes(
      { ...validBody, role: SystemRoles.ADMIN },
      adminDaEmpresa('empresa-a'),
    );

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(recordAudit).toHaveBeenCalledTimes(1);
    const entrada = recordAudit.mock.calls[0][0];
    expect(entrada).toMatchObject({
      action: 'user_created',
      actorId: 'admin-empresa-a',
      actorName: 'Admin empresa-a',
      targetPrincipalType: 'user',
      targetPrincipalId: json.mock.calls[0][0].user.id,
      tenantId: 'empresa-a',
      metadata: { role: SystemRoles.ADMIN, provider: 'local' },
    });
    expect(JSON.stringify(entrada)).not.toContain('sup3rsecreta');
    expect(JSON.stringify(entrada)).not.toContain('pessoa.nova@example.com');
  });

  it('falha da auditoria não desfaz nem esconde a criação', async () => {
    const deps = createDeps({ recordAudit: jest.fn().mockRejectedValue(new Error('log fora')) });
    const { req, res, status } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(status).toHaveBeenCalledWith(201);
  });

  it('não registra nada quando a criação é recusada', async () => {
    const recordAudit = jest.fn();
    const deps = createDeps({ recordAudit, findUser: jest.fn().mockResolvedValue({ _id: 'x' }) });
    const { req, res } = createReqRes();

    await createAdminUsersHandlers(deps).createUser(req, res);

    expect(recordAudit).not.toHaveBeenCalled();
  });
});

describe('GET /api/admin/users — dica de criação na listagem', () => {
  it('allowCreate acompanha a chave e a fiação', async () => {
    const handlers = createAdminUsersHandlers(createDeps());
    const ligado = createReqRes();
    await handlers.listUsers(ligado.req, ligado.res);
    expect(ligado.json.mock.calls[0][0].allowCreate).toBe(true);

    delete process.env.ALLOW_ADMIN_USER_CREATE;
    const desligado = createReqRes();
    await handlers.listUsers(desligado.req, desligado.res);
    expect(desligado.json.mock.calls[0][0].allowCreate).toBe(false);
  });

  it('allowCreate é false com o login por e-mail desligado', async () => {
    process.env.ALLOW_EMAIL_LOGIN = 'false';
    const handlers = createAdminUsersHandlers(createDeps());
    const { req, res, json } = createReqRes();
    await handlers.listUsers(req, res);
    expect(json.mock.calls[0][0].allowCreate).toBe(false);
  });

  it('callerTenantId só para ator preso a uma empresa', async () => {
    const handlers = createAdminUsersHandlers(
      createDeps({
        buildTenantCompanyResolver: jest
          .fn()
          .mockResolvedValue({ resolve: () => ({ tenantId: null, source: 'none' }) }),
      }),
    );
    const raiz = createReqRes();
    await handlers.listUsers(raiz.req, raiz.res);
    expect(raiz.json.mock.calls[0][0]).not.toHaveProperty('callerTenantId');

    const daEmpresa = createReqRes(validBody, adminDaEmpresa('empresa-a'));
    await handlers.listUsers(daEmpresa.req, daEmpresa.res);
    expect(daEmpresa.json.mock.calls[0][0].callerTenantId).toBe('empresa-a');
  });
});
