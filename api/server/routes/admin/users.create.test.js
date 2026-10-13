// file deepcode ignore NoHardcodedPasswords: dev/test-only fixtures, no real secrets
/**
 * Rota de criação manual de conta (`POST /api/admin/users`), de ponta a ponta.
 *
 * Roda o `createAdminUsersHandlers` REAL. Só a camada de dados (`~/models`), a config,
 * a auditoria e o middleware de autenticação/capability são dublês. O que só este
 * arquivo prova (o spec de `packages/api` injeta tudo à mão):
 * - a rota injeta a gravação, o hash bcrypt, o saldo inicial e a auditoria;
 * - o POST exige `MANAGE_USERS` (não basta o `ACCESS_ADMIN` do router);
 * - a senha chega à camada de dados como hash bcrypt, nunca em texto.
 *
 * A chave `ALLOW_ADMIN_USER_CREATE` é lida do ambiente pelo handler, e cada teste a
 * define explicitamente.
 */

let mockUser = { id: 'admin1', _id: 'admin1', name: 'Admin Raiz' };
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));

/* Gate por capability: um teste nega exatamente uma (ex.: MANAGE_USERS) e deixa as
 * outras passarem, para que uma rota sem o próprio gate seja detectável e não fique
 * mascarada pelo ACCESS_ADMIN do router. */
const { SystemCapabilities } = require('@librechat/data-schemas');
let mockDeniedCapabilities = new Set();
jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: (capability) => (_req, res, next) =>
    mockDeniedCapabilities.has(capability)
      ? res.status(403).json({ message: 'forbidden', capability })
      : next(),
}));

const mockFindUsers = jest.fn();
const mockCountUsers = jest.fn();
const mockFindUser = jest.fn();
const mockCreateUser = jest.fn();
jest.mock('~/models', () => ({
  findUsers: (...a) => mockFindUsers(...a),
  countUsers: (...a) => mockCountUsers(...a),
  findUser: (...a) => mockFindUser(...a),
  createUser: (...a) => mockCreateUser(...a),
  deleteUserById: jest.fn(),
  deleteConfig: jest.fn(),
  deleteAclEntries: jest.fn(),
  updateUser: jest.fn(),
  setUserTenantId: jest.fn(),
}));

jest.mock('~/db/models', () => ({
  Group: { find: () => ({ lean: () => Promise.resolve([]) }) },
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({ balance: { enabled: true, startBalance: 500 } }),
}));

const mockRecordAdminAudit = jest.fn();
jest.mock('~/server/services/AdminAuditLog', () => ({
  recordAdminAudit: (...a) => mockRecordAdminAudit(...a),
}));

const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');

const router = require('./users');

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/users', router);
  return app;
}

const ENV_KEYS = [
  'ALLOW_ADMIN_USER_CREATE',
  'ALLOW_EMAIL_LOGIN',
  'SINGLE_TENANT_MODE',
  'TENANT_DOMAIN_MAP',
  'TENANT_GROUP_MAP',
];
let prevEnv;

const validBody = {
  name: 'Pessoa Nova',
  email: 'Pessoa.Nova@Example.com',
  password: 'sup3rsecreta',
  role: 'USER',
};

beforeEach(() => {
  prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) {
    delete process.env[k];
  }
  process.env.ALLOW_ADMIN_USER_CREATE = 'true';
  /* Padrão: deploy de uma empresa, declarado. Os casos multiempresa tiram a chave. */
  process.env.SINGLE_TENANT_MODE = 'true';
  mockDeniedCapabilities = new Set();
  mockUser = { id: 'admin1', _id: 'admin1', name: 'Admin Raiz', role: 'ADMIN' };
  mockFindUsers.mockReset().mockResolvedValue([]);
  mockCountUsers.mockReset().mockResolvedValue(0);
  mockFindUser.mockReset().mockResolvedValue(null);
  mockRecordAdminAudit.mockReset().mockResolvedValue(undefined);
  mockCreateUser.mockReset().mockImplementation(async (data) => ({
    _id: '6a95c8472c8253a3574d370a',
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...data,
  }));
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

describe('POST /api/admin/users', () => {
  it('cria a conta e devolve 201 sem a senha', async () => {
    const res = await request(makeApp()).post('/api/admin/users').send(validBody);

    expect(res.status).toBe(201);
    expect(res.body.user.email).toBe('pessoa.nova@example.com');
    expect(res.body.user).not.toHaveProperty('password');
    expect(JSON.stringify(res.body)).not.toContain('sup3rsecreta');
  });

  it('a camada de dados recebe hash bcrypt verificável, nunca o texto', async () => {
    await request(makeApp()).post('/api/admin/users').send(validBody);

    expect(mockCreateUser).toHaveBeenCalledTimes(1);
    const [data, balanceConfig] = mockCreateUser.mock.calls[0];
    expect(data.password).toMatch(/^\$2[aby]\$10\$/);
    expect(data.password).not.toBe('sup3rsecreta');
    expect(await bcrypt.compare('sup3rsecreta', data.password)).toBe(true);
    expect(data).toMatchObject({ provider: 'local', emailVerified: true, termsAccepted: true });
    /* Mesmo saldo inicial do registro público, lido da config base. */
    expect(balanceConfig).toMatchObject({ enabled: true, startBalance: 500 });
  });

  it('registra a criação na auditoria', async () => {
    await request(makeApp()).post('/api/admin/users').send(validBody);

    expect(mockRecordAdminAudit).toHaveBeenCalledTimes(1);
    expect(mockRecordAdminAudit.mock.calls[0][0]).toMatchObject({
      action: 'user_created',
      actorId: 'admin1',
      targetPrincipalType: 'user',
      targetPrincipalId: '6a95c8472c8253a3574d370a',
    });
  });

  it('403 com a chave do deploy desligada', async () => {
    delete process.env.ALLOW_ADMIN_USER_CREATE;

    const res = await request(makeApp()).post('/api/admin/users').send(validBody);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'admin_user_create_disabled' });
    expect(mockCreateUser).not.toHaveBeenCalled();
  });

  it('403 sem a capability MANAGE_USERS', async () => {
    mockDeniedCapabilities = new Set([SystemCapabilities.MANAGE_USERS]);

    const res = await request(makeApp()).post('/api/admin/users').send(validBody);

    expect(res.status).toBe(403);
    expect(res.body.capability).toBe(SystemCapabilities.MANAGE_USERS);
    expect(mockCreateUser).not.toHaveBeenCalled();
  });

  it('409 para e-mail em uso', async () => {
    mockFindUser.mockResolvedValue({ _id: 'existente', email: 'pessoa.nova@example.com' });

    const res = await request(makeApp()).post('/api/admin/users').send(validBody);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'email_in_use' });
  });

  it('deploy multiempresa: admin raiz cria na empresa conhecida escolhida', async () => {
    delete process.env.SINGLE_TENANT_MODE;
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'b.example.com': 'empresa-b' });

    const res = await request(makeApp())
      .post('/api/admin/users')
      .send({ ...validBody, tenantId: 'empresa-b' });

    expect(res.status).toBe(201);
    expect(mockCreateUser.mock.calls[0][0].tenantId).toBe('empresa-b');
  });

  it('deploy multiempresa: admin de empresa pedindo outra empresa é 403', async () => {
    delete process.env.SINGLE_TENANT_MODE;
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({
      'a.example.com': 'empresa-a',
      'b.example.com': 'empresa-b',
    });
    mockUser = { id: 'admin-a', _id: 'admin-a', tenantId: 'empresa-a', role: 'ADMIN' };

    const res = await request(makeApp())
      .post('/api/admin/users')
      .send({ ...validBody, tenantId: 'empresa-b' });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'tenant_not_allowed' });
    expect(mockCreateUser).not.toHaveBeenCalled();
  });
});

describe('GET /api/admin/users — dica de criação', () => {
  it('allowCreate acompanha a chave do deploy', async () => {
    const ligado = await request(makeApp()).get('/api/admin/users');
    expect(ligado.status).toBe(200);
    expect(ligado.body.allowCreate).toBe(true);

    delete process.env.ALLOW_ADMIN_USER_CREATE;
    const desligado = await request(makeApp()).get('/api/admin/users');
    expect(desligado.body.allowCreate).toBe(false);
  });
});
