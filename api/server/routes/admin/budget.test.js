jest.mock('@librechat/data-schemas', () => ({
  /* Vem do módulo REAL de propósito. `resolveTenantScope` consulta a definição
   * canônica de admin global, e reimplementá-la aqui recriaria a divergência que
   * ela existe para acabar: o dublê diria "é global" onde o código de produção diz
   * "não é", e o teste passaria descrevendo um sistema que não existe. */
  isGlobalAdmin: jest.requireActual('@librechat/data-schemas').isGlobalAdmin,
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
  // As três capabilities vêm do enum canônico (packages/data-schemas/src/admin/
  // capabilities.ts), não de literais locais — o mock espelha o enum real.
  SystemCapabilities: {
    ACCESS_ADMIN: 'access:admin',
    READ_BUDGET: 'read:budget',
    MANAGE_BUDGET: 'manage:budget',
  },
  isValidTenantId: (value) =>
    typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value),
  // O contexto de sistema é transparente nos testes: o que importa aqui é o
  // filtro que chega ao Mongo, não a AsyncLocalStorage.
  runAsSystem: (fn) => fn(),
  // Suporte a transação é uma propriedade do CLUSTER, não do código: os testes
  // exercitam os dois caminhos (com sessão e o fallback sequencial) ligando e
  // desligando este mock.
  getTransactionSupport: (...args) => mockGetTransactionSupport(...args),
}));

// `mockUser` é `let` (não `const`) para que cada teste reatribua o ator antes
// da requisição — mesmo padrão de presence.test.js / auditLogs.test.js.
let mockUser = { tenantId: null };
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));

// `@librechat/api` NÃO é mockado aqui de propósito: `resolveBudget` é a
// cascata real (packages/api/src/budget/resolve.ts) e é exatamente o que
// estes testes precisam exercitar de ponta a ponta — mocká-la provaria só
// que o handler chama uma função, não que o teto batido é o certo.

const mockPolicyFind = jest.fn();
const mockPolicyFindOne = jest.fn();
const mockFindOneAndUpdate = jest.fn();
const mockDeleteOne = jest.fn();
const mockDeleteMany = jest.fn();
const mockUserFind = jest.fn();
const mockUserFindOne = jest.fn();
const mockBalanceFind = jest.fn();
const mockBalanceFindOne = jest.fn();
const mockGroupFind = jest.fn();
const mockGroupFindOne = jest.fn();
const mockGetTransactionSupport = jest.fn().mockResolvedValue(false);
const mockRecordAdminAudit = jest.fn();
const mockStartSession = jest.fn();
/* `mongoose` é mockado por PROTÓTIPO (não por spread): o export do pacote é uma
 * instância cujos métodos vivem no prototype, então `{...actual}` perderia
 * `model`, `Schema` e companhia. `Object.create(actual)` mantém tudo acessível
 * pela cadeia e só sombreia `startSession` — a única coisa que estes testes
 * precisam controlar. */
jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  const proxy = Object.create(actual);
  proxy.startSession = (...args) => mockStartSession(...args);
  return proxy;
});
jest.mock('~/server/services/AdminAuditLog', () => ({
  recordAdminAudit: (...args) => mockRecordAdminAudit(...args),
}));
jest.mock('~/db/models', () => ({
  BudgetPolicy: {
    find: (...args) => mockPolicyFind(...args),
    findOne: (...args) => mockPolicyFindOne(...args),
    findOneAndUpdate: (...args) => mockFindOneAndUpdate(...args),
    deleteOne: (...args) => mockDeleteOne(...args),
    deleteMany: (...args) => mockDeleteMany(...args),
  },
  Balance: {
    find: (...args) => mockBalanceFind(...args),
    findOne: (...args) => mockBalanceFindOne(...args),
  },
  Group: {
    find: (...args) => mockGroupFind(...args),
    findOne: (...args) => mockGroupFindOne(...args),
  },
  User: {
    find: (...args) => mockUserFind(...args),
    findOne: (...args) => mockUserFindOne(...args),
  },
}));

const express = require('express');
const request = require('supertest');
const { resolvePolicyScope, assertBoundPolicyFilter } = require('./budget');

/** ObjectIds válidos e distintos — alvo legítimo e alvo de outra empresa. */
const OWN_USER_ID = '6650a1b2c3d4e5f601020304';
const OTHER_USER_ID = '6650a1b2c3d4e5f601020305';
const OWN_GROUP_ID = '6650a1b2c3d4e5f601020306';
const OTHER_GROUP_ID = '6650a1b2c3d4e5f601020307';

describe('resolvePolicyScope', () => {
  it('admin de empresa é fixado ao próprio tenant, ignorando o body', () => {
    const scope = resolvePolicyScope(
      { user: { tenantId: 'tnb' } },
      { scope: 'tenant', tenantId: 'tna' },
    );
    expect(scope).toEqual({
      ok: true,
      scope: 'tenant',
      tenantId: 'tnb',
      userId: null,
      groupId: null,
    });
  });

  /* Deixar um admin de empresa gravar política global mudaria o teto de TODOS
   * os outros tenants a partir de um painel que ele acha ser só do dele. */
  it('admin de empresa não pode criar política global', () => {
    const scope = resolvePolicyScope({ user: { tenantId: 'tnb' } }, { scope: 'global' });
    expect(scope.ok).toBe(false);
    expect(scope.status).toBe(403);
  });

  it('admin global pode criar política global', () => {
    const scope = resolvePolicyScope({ user: {} }, { scope: 'global' });
    expect(scope).toEqual({
      ok: true,
      scope: 'global',
      tenantId: null,
      userId: null,
      groupId: null,
    });
  });

  /* Níveis não usados são `null`, NUNCA `undefined`: o Mongoose apaga do filtro
   * toda chave `undefined`, e chave ausente ALARGA o casamento em vez de
   * restringi-lo. Este teste guarda a forma do retorno na origem. */
  it('devolve null (não undefined) para os níveis não usados', () => {
    const global = resolvePolicyScope({ user: {} }, { scope: 'global' });
    expect(global.tenantId).toBeNull();
    expect(global.userId).toBeNull();
    expect(Object.values(global)).not.toContain(undefined);

    const tenant = resolvePolicyScope({ user: {} }, { scope: 'tenant', tenantId: 'tna' });
    expect(tenant.userId).toBeNull();
    expect(Object.values(tenant)).not.toContain(undefined);
  });

  it('admin global escolhe a empresa pelo body', () => {
    const scope = resolvePolicyScope({ user: {} }, { scope: 'tenant', tenantId: 'tna' });
    expect(scope.tenantId).toBe('tna');
  });

  it('recusa tenantId malformado', () => {
    const scope = resolvePolicyScope({ user: {} }, { scope: 'tenant', tenantId: 'NAO VALE' });
    expect(scope.ok).toBe(false);
    expect(scope.status).toBe(400);
  });

  it('recusa scope desconhecido', () => {
    const scope = resolvePolicyScope({ user: {} }, { scope: 'planeta' });
    expect(scope.ok).toBe(false);
    expect(scope.status).toBe(400);
  });

  /* Critical 1 na origem: sem userId, o nível 'user' não tem alvo — e um
   * `undefined` aqui viraria chave ausente no filtro do Mongo. */
  it('recusa scope user sem userId', () => {
    const scope = resolvePolicyScope({ user: {} }, { scope: 'user' });
    expect(scope.ok).toBe(false);
    expect(scope.status).toBe(400);
  });

  /* Critical 2 na origem: operador do Mongo chegando pelo body. */
  it.each([
    ['operador $ne', { $ne: null }],
    ['operador $exists', { $exists: true }],
    ['array', [OWN_USER_ID, OTHER_USER_ID]],
    ['string que não é ObjectId', 'abcdefghijkl'],
    ['número', 42],
  ])('recusa userId: %s', (_label, userId) => {
    const scope = resolvePolicyScope({ user: {} }, { scope: 'user', userId });
    expect(scope.ok).toBe(false);
    expect(scope.status).toBe(400);
  });

  it('aceita userId ObjectId em string', () => {
    const scope = resolvePolicyScope(
      { user: { tenantId: 'tnb' } },
      {
        scope: 'user',
        userId: OWN_USER_ID,
      },
    );
    expect(scope).toEqual({
      ok: true,
      scope: 'user',
      tenantId: null,
      userId: OWN_USER_ID,
      groupId: null,
    });
  });
});

/*
 * A asserção de invariante existe porque o Mongoose REMOVE chaves `undefined`
 * do filtro: um `undefined` que passe despercebido não estreita a busca, ele a
 * ALARGA. Este bloco guarda essa propriedade diretamente.
 */
describe('assertBoundPolicyFilter', () => {
  it('aceita filtro com string e null', () => {
    expect(
      assertBoundPolicyFilter({
        scope: 'user',
        tenantId: null,
        userId: OWN_USER_ID,
        groupId: null,
      }).ok,
    ).toBe(true);
  });

  it('aceita filtro de grupo com groupId escalar', () => {
    expect(
      assertBoundPolicyFilter({
        scope: 'group',
        tenantId: null,
        userId: null,
        groupId: OWN_USER_ID,
      }).ok,
    ).toBe(true);
  });

  it('recusa valor undefined (chave que o Mongoose apagaria do filtro)', () => {
    expect(
      assertBoundPolicyFilter({
        scope: 'user',
        tenantId: undefined,
        userId: null,
        groupId: null,
      }).ok,
    ).toBe(false);
  });

  it('recusa chave groupId ausente', () => {
    expect(assertBoundPolicyFilter({ scope: 'user', tenantId: null, userId: null }).ok).toBe(false);
  });

  it('recusa chave ausente', () => {
    expect(assertBoundPolicyFilter({ scope: 'user', tenantId: null }).ok).toBe(false);
  });

  it('recusa operador no lugar de escalar', () => {
    expect(
      assertBoundPolicyFilter({
        scope: 'user',
        tenantId: null,
        userId: { $ne: null },
        groupId: null,
      }).ok,
    ).toBe(false);
  });
});

/*
 * Testes de rota: exercitam PUT/DELETE /policies de ponta a ponta via
 * supertest. O assert que importa não é o status HTTP — é o FILTRO que chega
 * ao Mongo. Um 400 pelo motivo errado passaria despercebido olhando só o
 * status, e todos os três Criticals viviam exatamente no filtro.
 */
describe('/api/admin/budget/policies — limites do filtro', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { _id: 'admin-1', tenantId: null };
    mockFindOneAndUpdate.mockReturnValue({ lean: async () => ({ _id: 'policy-1' }) });
    mockDeleteOne.mockResolvedValue({ deletedCount: 1 });
    // Por padrão o alvo é da mesma empresa do ator fixado nos testes ('tnb').
    mockUserFindOne.mockReturnValue({
      lean: async () => ({ _id: OWN_USER_ID, tenantId: 'tnb' }),
    });
    mockGroupFindOne.mockReturnValue({
      lean: async () => ({ _id: OWN_GROUP_ID, tenantId: 'tnb' }),
    });
    app = express();
    app.use(express.json());
    app.use('/api/admin/budget', require('./budget'));
  });

  /** Nenhum valor do filtro pode ser `undefined` — seria chave apagada. */
  const expectFullyBound = (filter) => {
    expect(Object.keys(filter).sort()).toEqual(['groupId', 'scope', 'tenantId', 'userId']);
    for (const value of Object.values(filter)) {
      expect(value).not.toBeUndefined();
      expect(value === null || typeof value === 'string').toBe(true);
    }
  };

  describe('PUT', () => {
    /* Critical 1: `{scope:'user'}` sem userId chegava ao Mongo como filtro
     * aberto e, com upsert, reescrevia a política de outra empresa. */
    it('recusa scope user sem userId e não escreve nada', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'user', monthlyLimitUsd: 0 });

      expect(res.status).toBe(400);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
      expect(mockUserFindOne).not.toHaveBeenCalled();
    });

    /* Critical 2: operador vindo do body vira varredura da coleção inteira. */
    it('recusa userId com operador do Mongo e não escreve nada', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'user', userId: { $ne: null }, monthlyLimitUsd: 0 });

      expect(res.status).toBe(400);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    /* Critical 3: a política plantada é aplicada de verdade na cascata, então
     * a barreira precisa estar aqui, antes da gravação. */
    it('recusa ator fixado apontando para usuário de OUTRA empresa', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      mockUserFindOne.mockReturnValue({
        lean: async () => ({ _id: OTHER_USER_ID, tenantId: 'tna' }),
      });

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'user', userId: OTHER_USER_ID, monthlyLimitUsd: 0 });

      expect(res.status).toBe(404);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    /* Fail-closed: usuário sem tenantId (nunca backfillado) não é "de todo
     * mundo" — é de ninguém, e um ator fixado não encosta nele. */
    it('recusa ator fixado apontando para usuário sem empresa', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      mockUserFindOne.mockReturnValue({ lean: async () => ({ _id: OWN_USER_ID }) });

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'user', userId: OWN_USER_ID, monthlyLimitUsd: 10 });

      expect(res.status).toBe(404);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it('recusa usuário inexistente', async () => {
      mockUser = { _id: 'admin-1', tenantId: null };
      mockUserFindOne.mockReturnValue({ lean: async () => null });

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'user', userId: OWN_USER_ID, monthlyLimitUsd: 10 });

      expect(res.status).toBe(404);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it('aceita ator fixado apontando para usuário da PRÓPRIA empresa, com filtro fechado', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'user', userId: OWN_USER_ID, monthlyLimitUsd: 25 });

      expect(res.status).toBe(200);
      const [filter, update, options] = mockFindOneAndUpdate.mock.calls[0];
      expectFullyBound(filter);
      expect(filter).toEqual({ scope: 'user', tenantId: null, userId: OWN_USER_ID, groupId: null });
      expect(update.$set.monthlyLimitUsd).toBe(25);
      // Sem runValidators o `min: 0` e o range de warnThresholdPct não valem em update.
      expect(options).toEqual(expect.objectContaining({ runValidators: true, upsert: true }));
    });

    it('admin global encosta em usuário de qualquer empresa, com filtro fechado', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockUserFindOne.mockReturnValue({
        lean: async () => ({ _id: OTHER_USER_ID, tenantId: 'tna' }),
      });

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'user', userId: OTHER_USER_ID, monthlyLimitUsd: 5 });

      expect(res.status).toBe(200);
      const [filter] = mockFindOneAndUpdate.mock.calls[0];
      expectFullyBound(filter);
      expect(filter.userId).toBe(OTHER_USER_ID);
    });

    it('política de empresa e global também chegam com filtro fechado', async () => {
      mockUser = { _id: 'root', tenantId: null };

      await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'tenant', tenantId: 'tna', monthlyLimitUsd: 100 });
      expectFullyBound(mockFindOneAndUpdate.mock.calls[0][0]);
      expect(mockFindOneAndUpdate.mock.calls[0][0]).toEqual({
        scope: 'tenant',
        tenantId: 'tna',
        userId: null,
        groupId: null,
      });

      await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'global', monthlyLimitUsd: 100 });
      expect(mockFindOneAndUpdate.mock.calls[1][0]).toEqual({
        scope: 'global',
        tenantId: null,
        userId: null,
        groupId: null,
      });
    });

    /* timezone inválido explode como RangeError no chokepoint de gasto, a cada
     * mensagem — negação de serviço gravada por um PUT. */
    it('recusa timezone inválido antes de gravar', async () => {
      mockUser = { _id: 'root', tenantId: null };

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'global', monthlyLimitUsd: 10, timezone: 'Marte/Olympus' });

      expect(res.status).toBe(400);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    /* unlimited (Opção B) só é permitido a nível de USUÁRIO nesta versão.
     * global/tenant devem ser recusados antes de gravar. */
    it('grava unlimited=true para scope user', async () => {
      mockUser = { _id: 'root', tenantId: null };

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'user', userId: OWN_USER_ID, monthlyLimitUsd: 0, unlimited: true });

      expect(res.status).toBe(200);
      const [, update] = mockFindOneAndUpdate.mock.calls[0];
      expect(update.$set.unlimited).toBe(true);
    });

    /* Um PUT que NÃO menciona `unlimited` está editando outra coisa — o teto, o
     * fuso, o aviso. Escrever `unlimited: false` nesse caso revoga uma
     * concessão existente em silêncio e derruba o alvo para US$ 0 efetivo. Os
     * campos vizinhos (`warnThresholdPct`, `timezone`, `enabled`) já são
     * omitidos quando ausentes; este destoava. */
    it('não toca em unlimited quando o corpo omite o campo', async () => {
      mockUser = { _id: 'root', tenantId: null };

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'user', userId: OWN_USER_ID, monthlyLimitUsd: 42 });

      expect(res.status).toBe(200);
      const [, update] = mockFindOneAndUpdate.mock.calls[0];
      expect(update.$set).not.toHaveProperty('unlimited');
    });

    it('revoga unlimited quando o corpo manda false explicitamente', async () => {
      mockUser = { _id: 'root', tenantId: null };

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'user', userId: OWN_USER_ID, monthlyLimitUsd: 42, unlimited: false });

      expect(res.status).toBe(200);
      const [, update] = mockFindOneAndUpdate.mock.calls[0];
      expect(update.$set.unlimited).toBe(false);
    });

    it('recusa unlimited=true em scope global e não grava', async () => {
      mockUser = { _id: 'root', tenantId: null };

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'global', monthlyLimitUsd: 0, unlimited: true });

      expect(res.status).toBe(400);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it('recusa unlimited=true em scope tenant e não grava', async () => {
      mockUser = { _id: 'root', tenantId: null };

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'tenant', tenantId: 'tna', monthlyLimitUsd: 0, unlimited: true });

      expect(res.status).toBe(400);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    /* ── Nível de GRUPO ─────────────────────────────────────────────── */

    it('grava política de grupo com filtro fechado (groupId presente)', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      mockGroupFindOne.mockReturnValue({
        lean: async () => ({ _id: OWN_GROUP_ID, tenantId: 'tnb' }),
      });

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'group', groupId: OWN_GROUP_ID, monthlyLimitUsd: 30 });

      expect(res.status).toBe(200);
      const [filter, update] = mockFindOneAndUpdate.mock.calls[0];
      expectFullyBound(filter);
      expect(filter).toEqual({
        scope: 'group',
        tenantId: null,
        userId: null,
        groupId: OWN_GROUP_ID,
      });
      expect(update.$set.monthlyLimitUsd).toBe(30);
    });

    /* SEGURANÇA: ator fixado na empresa 'tnb' NÃO pode gravar orçamento de um
     * grupo da empresa 'tna'. 404 (mesma resposta de "não existe"), sem gravar. */
    it('recusa ator fixado gravando política de grupo de OUTRA empresa', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      mockGroupFindOne.mockReturnValue({
        lean: async () => ({ _id: OTHER_GROUP_ID, tenantId: 'tna' }),
      });

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'group', groupId: OTHER_GROUP_ID, monthlyLimitUsd: 30 });

      expect(res.status).toBe(404);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it('recusa grupo inexistente', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockGroupFindOne.mockReturnValue({ lean: async () => null });

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'group', groupId: OWN_GROUP_ID, monthlyLimitUsd: 30 });

      expect(res.status).toBe(404);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it('recusa groupId com operador do Mongo e não grava', async () => {
      mockUser = { _id: 'root', tenantId: null };

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'group', groupId: { $ne: null }, monthlyLimitUsd: 30 });

      expect(res.status).toBe(400);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it('aceita unlimited=true para scope group', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockGroupFindOne.mockReturnValue({
        lean: async () => ({ _id: OWN_GROUP_ID, tenantId: null }),
      });

      const res = await request(app)
        .put('/api/admin/budget/policies')
        .send({ scope: 'group', groupId: OWN_GROUP_ID, monthlyLimitUsd: 0, unlimited: true });

      expect(res.status).toBe(200);
      const [, update] = mockFindOneAndUpdate.mock.calls[0];
      expect(update.$set.unlimited).toBe(true);
    });
  });

  describe('GET /group/:groupId', () => {
    it('devolve o teto próprio do grupo', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockGroupFindOne.mockReturnValue({
        lean: async () => ({ _id: OWN_GROUP_ID, tenantId: 'tnb' }),
      });
      mockPolicyFindOne.mockReturnValue({
        lean: async () => ({ scope: 'group', groupId: OWN_GROUP_ID, monthlyLimitUsd: 42 }),
      });

      const res = await request(app).get(`/api/admin/budget/group/${OWN_GROUP_ID}`).expect(200);
      expect(res.body.budget).toMatchObject({ limitUsd: 42, unlimited: false });
    });

    it('devolve limitUsd null com unlimited quando a política de grupo é unlimited', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockGroupFindOne.mockReturnValue({
        lean: async () => ({ _id: OWN_GROUP_ID, tenantId: null }),
      });
      mockPolicyFindOne.mockReturnValue({
        lean: async () => ({
          scope: 'group',
          groupId: OWN_GROUP_ID,
          monthlyLimitUsd: 0,
          unlimited: true,
        }),
      });

      const res = await request(app).get(`/api/admin/budget/group/${OWN_GROUP_ID}`).expect(200);
      expect(res.body.budget).toMatchObject({ limitUsd: null, unlimited: true });
    });

    it('devolve teto null (herda) quando o grupo não tem política própria', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockGroupFindOne.mockReturnValue({
        lean: async () => ({ _id: OWN_GROUP_ID, tenantId: null }),
      });
      mockPolicyFindOne.mockReturnValue({ lean: async () => null });

      const res = await request(app).get(`/api/admin/budget/group/${OWN_GROUP_ID}`).expect(200);
      expect(res.body.budget).toMatchObject({ limitUsd: null, unlimited: false });
    });

    /* ISOLAMENTO: ator fixado não lê orçamento de grupo de outra empresa. */
    it('404 para grupo de outra empresa (ator fixado)', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      mockGroupFindOne.mockReturnValue({
        lean: async () => ({ _id: OTHER_GROUP_ID, tenantId: 'tna' }),
      });

      const res = await request(app).get(`/api/admin/budget/group/${OTHER_GROUP_ID}`).expect(404);
      expect(res.body.error).toBeDefined();
    });

    it('recusa groupId inválido sem tocar o banco', async () => {
      mockUser = { _id: 'root', tenantId: null };
      const res = await request(app).get('/api/admin/budget/group/nao-e-objectid').expect(400);
      expect(res.body.error).toMatch(/ObjectId/);
    });
  });

  describe('DELETE', () => {
    it('recusa scope user sem userId e não apaga nada', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };

      const res = await request(app).delete('/api/admin/budget/policies').send({ scope: 'user' });

      expect(res.status).toBe(400);
      expect(mockDeleteOne).not.toHaveBeenCalled();
    });

    it('recusa userId com operador do Mongo e não apaga nada', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };

      const res = await request(app)
        .delete('/api/admin/budget/policies')
        .send({ scope: 'user', userId: { $exists: true } });

      expect(res.status).toBe(400);
      expect(mockDeleteOne).not.toHaveBeenCalled();
    });

    it('recusa ator fixado apagando política de usuário de OUTRA empresa', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      mockUserFindOne.mockReturnValue({
        lean: async () => ({ _id: OTHER_USER_ID, tenantId: 'tna' }),
      });

      const res = await request(app)
        .delete('/api/admin/budget/policies')
        .send({ scope: 'user', userId: OTHER_USER_ID });

      expect(res.status).toBe(404);
      expect(mockDeleteOne).not.toHaveBeenCalled();
    });

    it('apaga a política do usuário da própria empresa com filtro fechado', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };

      const res = await request(app)
        .delete('/api/admin/budget/policies')
        .send({ scope: 'user', userId: OWN_USER_ID });

      expect(res.status).toBe(200);
      const [filter] = mockDeleteOne.mock.calls[0];
      expectFullyBound(filter);
      expect(filter).toEqual({ scope: 'user', tenantId: null, userId: OWN_USER_ID, groupId: null });
    });
  });
});

// ---------------------------------------------------------------------------

const leanOf = (result) => ({ lean: () => Promise.resolve(result) });

function makeApp() {
  const app = express();
  app.use('/api/admin/budget', require('./budget'));
  return app;
}

function policy({
  scope,
  tenantId,
  userId,
  groupId,
  monthlyLimitUsd,
  enabled = true,
  warnThresholdPct = 80,
  timezone = 'America/Sao_Paulo',
  unlimited = false,
}) {
  return {
    scope,
    tenantId,
    userId,
    groupId,
    monthlyLimitUsd,
    enabled,
    warnThresholdPct,
    timezone,
    unlimited,
  };
}

/* Escopado nos describes de /usage (e não no topo do arquivo) para não pisar
 * nos mocks de PUT/DELETE acima, que têm beforeEach próprio. */
function resetUsageMocks() {
  mockUser = { tenantId: null };
  mockUserFind.mockReset().mockReturnValue(leanOf([]));
  mockBalanceFind.mockReset().mockReturnValue(leanOf([]));
  mockPolicyFind.mockReset().mockReturnValue(leanOf([]));
  mockGroupFind.mockReset().mockReturnValue(leanOf([]));
}

describe('GET /usage — identidade e teto efetivo', () => {
  beforeEach(resetUsageMocks);

  it('inclui usuário que nunca gastou (sem documento em Balance)', async () => {
    mockUserFind.mockReturnValue(
      leanOf([
        { _id: 'u1', name: 'Antiga', email: 'antiga@empresa.com', tenantId: null },
        { _id: 'u2', name: 'Nova', email: 'novo@empresa.com', tenantId: null },
      ]),
    );
    // Só u1 tem documento de Balance — u2 nunca gastou.
    mockBalanceFind.mockReturnValue(
      leanOf([{ user: 'u1', tokenCredits: 500, periodLimit: 1000, tenantId: null }]),
    );

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    expect(res.body.usage).toHaveLength(2);
    const semSaldo = res.body.usage.find((u) => u.email === 'novo@empresa.com');
    /* null, não 0: "nunca teve saldo" e "saldo zerado" levam o admin a
     * decisões opostas. */
    expect(semSaldo.remainingCredits).toBeNull();
    expect(semSaldo.periodLimit).toBeNull();
  });

  it('pede idOnTheSource também para quem já tem tenantId', async () => {
    /* `resolveGroupPoliciesForUsers` casa usuário com grupo pela chave
     * `idOnTheSource || _id`, porque é assim que `Group.memberIds` guarda quem
     * veio do SCIM. A leitura de quem já tem `tenantId` não pedia o campo, então
     * a chave caía no `_id` e NUNCA casava: o orçamento de grupo ficava
     * invisível exatamente para os usuários que o têm. A leitura por usuário
     * (`/usage/:userId`) pede o campo e discordava desta.
     *
     * O mock devolve o objeto pronto, então quem carrega o defeito é a
     * projeção — e é ela que este teste fixa. */
    mockUserFind.mockReturnValue(
      leanOf([{ _id: 'u1', name: 'Fulana', email: 'fulana@empresa.com', tenantId: 'tnb' }]),
    );

    await request(makeApp()).get('/api/admin/budget/usage').expect(200);

    const [, projecaoDeQuemTemTenant] = mockUserFind.mock.calls[0];
    expect(projecaoDeQuemTemTenant).toContain('idOnTheSource');
  });

  it('devolve nome e e-mail de cada usuário', async () => {
    mockUserFind.mockReturnValue(
      leanOf([{ _id: 'u1', name: 'Fulana', email: 'fulana@empresa.com', tenantId: null }]),
    );

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    expect(res.body.usage[0]).toMatchObject({
      name: expect.any(String),
      email: expect.any(String),
    });
  });

  it('carimba a origem do teto seguindo a cascata usuário → empresa → global', async () => {
    mockUserFind.mockReturnValue(
      leanOf([
        { _id: 'x', name: 'X', email: 'x@a.com', tenantId: 'A' },
        { _id: 'y', name: 'Y', email: 'y@a.com', tenantId: 'A' },
        { _id: 'z', name: 'Z', email: 'z@b.com', tenantId: 'B' },
      ]),
    );
    mockBalanceFind.mockReturnValue(leanOf([]));
    mockPolicyFind.mockReturnValue(
      leanOf([
        policy({ scope: 'global', monthlyLimitUsd: 10 }),
        policy({ scope: 'tenant', tenantId: 'A', monthlyLimitUsd: 25 }),
        policy({ scope: 'user', userId: 'x', monthlyLimitUsd: 5 }),
      ]),
    );

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    const byEmail = Object.fromEntries(res.body.usage.map((u) => [u.email, u]));
    expect(byEmail['x@a.com']).toMatchObject({ limitUsd: 5, limitSource: 'user' });
    expect(byEmail['y@a.com']).toMatchObject({ limitUsd: 25, limitSource: 'tenant' });
    expect(byEmail['z@b.com']).toMatchObject({ limitUsd: 10, limitSource: 'global' });
  });

  it('scopes duplicate external member ids by tenant when resolving group policies', async () => {
    mockUserFind.mockReturnValue(
      leanOf([
        {
          _id: 'u-a',
          name: 'Tenant A',
          email: 'a@example.com',
          tenantId: 'A',
          idOnTheSource: 'shared-id',
        },
        {
          _id: 'u-b',
          name: 'Tenant B',
          email: 'b@example.com',
          tenantId: 'B',
          idOnTheSource: 'shared-id',
        },
      ]),
    );
    mockBalanceFind.mockReturnValue(leanOf([]));
    mockGroupFind.mockReturnValue(
      leanOf([
        { _id: 'g-a', tenantId: 'A', memberIds: ['shared-id'] },
        { _id: 'g-b', tenantId: 'B', memberIds: ['shared-id'] },
      ]),
    );
    mockPolicyFind.mockReturnValue(
      leanOf([
        policy({ scope: 'group', groupId: 'g-a', monthlyLimitUsd: 11 }),
        policy({ scope: 'group', groupId: 'g-b', monthlyLimitUsd: 22 }),
      ]),
    );

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    const byEmail = Object.fromEntries(res.body.usage.map((user) => [user.email, user]));
    expect(byEmail['a@example.com']).toMatchObject({ limitUsd: 11, limitSource: 'group' });
    expect(byEmail['b@example.com']).toMatchObject({ limitUsd: 22, limitSource: 'group' });
  });

  it('sem política nenhuma: teto efetivo 0 e bloqueado (fail-closed)', async () => {
    mockUserFind.mockReturnValue(
      leanOf([{ _id: 'u1', name: 'Sem Teto', email: 'semteto@nenhuma.com', tenantId: null }]),
    );
    mockPolicyFind.mockReturnValue(leanOf([]));

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    /* Fail-closed: ausência de política é teto 0 (bloqueado), não ilimitado.
     * limitSource segue null (source 'none' não é um nível de política). */
    expect(res.body.usage[0].limitUsd).toBe(0);
    expect(res.body.usage[0].limitSource).toBeNull();
    expect(res.body.usage[0].unlimited).toBe(false);
    expect(res.body.usage[0].blocked).toBe(true);
  });

  it('marca blocked quando consumiu 100%+ de uma cota materializada (com política vigente)', async () => {
    mockUserFind.mockReturnValue(
      leanOf([
        { _id: 'e1', name: 'Esgotado', email: 'esgotado@a.com', tenantId: 'A' },
        { _id: 's1', name: 'SemTeto', email: 'semteto@a.com', tenantId: 'A' },
      ]),
    );
    mockBalanceFind.mockReturnValue(
      leanOf([{ user: 'e1', tokenCredits: 0, periodLimit: 1000, tenantId: 'A' }]),
    );
    /* Política vigente é obrigatória para "bloqueado por cota esgotada": sem
     * política a empresa A é ilimitada (source 'none') e um saldo materializado
     * legado NÃO pode ressuscitar bloqueio. */
    mockPolicyFind.mockReturnValue(
      leanOf([policy({ scope: 'tenant', tenantId: 'A', monthlyLimitUsd: 10 })]),
    );

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    const byEmail = Object.fromEntries(res.body.usage.map((u) => [u.email, u]));
    expect(byEmail['esgotado@a.com'].blocked).toBe(true); // teto 10, saldo esgotado
    expect(byEmail['semteto@a.com'].blocked).toBe(false); // teto 10, nunca gastou (sem Balance)
  });

  it('marca blocked quando o teto efetivo é US$ 0, MESMO sem nunca ter logado (sem Balance)', async () => {
    mockUserFind.mockReturnValue(
      leanOf([{ _id: 'z1', name: 'Zerado', email: 'zerado@a.com', tenantId: 'A' }]),
    );
    mockBalanceFind.mockReturnValue(leanOf([])); // nunca logou/gastou
    mockPolicyFind.mockReturnValue(
      leanOf([policy({ scope: 'tenant', tenantId: 'A', monthlyLimitUsd: 0 })]),
    );

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    const row = res.body.usage.find((u) => u.email === 'zerado@a.com');
    expect(row).toMatchObject({ limitUsd: 0, limitSource: 'tenant', blocked: true });
    // Sem Balance: os campos materializados seguem null, mas o bloqueio vem do teto efetivo.
    expect(row.periodLimit).toBeNull();
    expect(row.remainingCredits).toBeNull();
  });

  it('teto US$ 0 herdado do GLOBAL bloqueia quem nunca logou', async () => {
    mockUserFind.mockReturnValue(
      leanOf([{ _id: 'g1', name: 'GlobalZero', email: 'gz@a.com', tenantId: 'A' }]),
    );
    mockBalanceFind.mockReturnValue(leanOf([]));
    mockPolicyFind.mockReturnValue(leanOf([policy({ scope: 'global', monthlyLimitUsd: 0 })]));

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    const row = res.body.usage.find((u) => u.email === 'gz@a.com');
    expect(row).toMatchObject({ limitUsd: 0, limitSource: 'global', blocked: true });
  });

  it('sem política + Balance legado esgotado: agora BLOQUEADO (fail-closed)', async () => {
    mockUserFind.mockReturnValue(
      leanOf([{ _id: 'u1', name: 'Legado', email: 'legado@a.com', tenantId: 'A' }]),
    );
    // Balance legado: periodLimit setado, saldo <= 0. Sem política => teto 0.
    mockBalanceFind.mockReturnValue(
      leanOf([{ user: 'u1', tokenCredits: 0, periodLimit: 1000, tenantId: 'A' }]),
    );
    mockPolicyFind.mockReturnValue(leanOf([])); // nenhuma política => fail-closed (teto 0)

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    const row = res.body.usage.find((u) => u.email === 'legado@a.com');
    expect(row).toMatchObject({ limitUsd: 0, limitSource: null, unlimited: false, blocked: true });
  });

  it('usuário com política unlimited NUNCA bloqueia, mesmo com Balance esgotado', async () => {
    mockUserFind.mockReturnValue(
      leanOf([{ _id: 'u1', name: 'Liberado', email: 'liberado@a.com', tenantId: 'A' }]),
    );
    mockBalanceFind.mockReturnValue(
      leanOf([{ user: 'u1', tokenCredits: 0, periodLimit: 1000, tenantId: 'A' }]),
    );
    mockPolicyFind.mockReturnValue(
      leanOf([policy({ scope: 'user', userId: 'u1', monthlyLimitUsd: 0, unlimited: true })]),
    );

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    const row = res.body.usage.find((u) => u.email === 'liberado@a.com');
    expect(row).toMatchObject({
      limitUsd: null,
      limitSource: 'user',
      unlimited: true,
      blocked: false,
    });
  });

  it('teto efetivo > 0 sem consumo NÃO bloqueia', async () => {
    mockUserFind.mockReturnValue(
      leanOf([{ _id: 'ok1', name: 'ComTeto', email: 'comteto@a.com', tenantId: 'A' }]),
    );
    mockBalanceFind.mockReturnValue(
      leanOf([{ user: 'ok1', tokenCredits: 1000, periodLimit: 1000, tenantId: 'A' }]),
    );
    mockPolicyFind.mockReturnValue(
      leanOf([policy({ scope: 'tenant', tenantId: 'A', monthlyLimitUsd: 10 })]),
    );

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    const row = res.body.usage.find((u) => u.email === 'comteto@a.com');
    expect(row.blocked).toBe(false);
  });

  it('não vaza usuário de outra empresa para ator fixado', async () => {
    mockUser = { tenantId: 'A' };
    mockUserFind.mockImplementation((filter) => {
      const all = [
        { _id: 'x', name: 'X', email: 'x@a.com', tenantId: 'A' },
        { _id: 'w', name: 'W', email: 'w@b.com', tenantId: 'B' },
      ];
      const scoped = filter?.tenantId ? all.filter((u) => u.tenantId === filter.tenantId) : all;
      return leanOf(scoped);
    });

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);
    expect(res.body.usage.every((u) => u.tenantId === 'A')).toBe(true);
    expect(mockUserFind).toHaveBeenCalledWith(
      { tenantId: 'A' },
      'name email tenantId idOnTheSource',
    );
  });
});

// ---------------------------------------------------------------------------
// resolveTenantScope (~/server/utils/tenantScope, compartilhado com
// analytics.js): admin global escolhe empresa pela query; ator fixado nunca
// pode ser desviado por ela. Estes 4 casos são o motivo desta task — o (4) é
// o de segurança: precisa travar no FILTRO mandado ao Mongo, não só no corpo
// da resposta, senão um 200 pelo motivo errado passa no teste.
// ---------------------------------------------------------------------------
describe('GET /usage — escopo por empresa (resolveTenantScope)', () => {
  beforeEach(resetUsageMocks);

  function mockUsersByTenant() {
    mockUserFind.mockImplementation((filter) => {
      const all = [
        { _id: 'x', name: 'X', email: 'x@empresa-a.com', tenantId: 'empresa-a' },
        { _id: 'w', name: 'W', email: 'w@empresa-b.com', tenantId: 'empresa-b' },
      ];
      const scoped = filter?.tenantId ? all.filter((u) => u.tenantId === filter.tenantId) : all;
      return leanOf(scoped);
    });
  }

  it('admin global com ?tenantId=A vê só os usuários da empresa A (falha hoje sem o fix)', async () => {
    mockUser = { tenantId: null };
    mockUsersByTenant();

    const res = await request(makeApp())
      .get('/api/admin/budget/usage?tenantId=empresa-a')
      .expect(200);

    expect(res.body.usage).toHaveLength(1);
    expect(res.body.usage[0].tenantId).toBe('empresa-a');
    expect(mockUserFind).toHaveBeenCalledWith(
      { tenantId: 'empresa-a' },
      'name email tenantId idOnTheSource',
    );
  });

  it('admin global sem parâmetro vê todas as empresas', async () => {
    mockUser = { tenantId: null };
    mockUsersByTenant();

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);

    expect(res.body.usage).toHaveLength(2);
    expect(mockUserFind).toHaveBeenCalledWith({}, 'name email tenantId idOnTheSource');
  });

  it('admin global com tenantId inválido vê todas as empresas, sem erro', async () => {
    mockUser = { tenantId: null };
    mockUsersByTenant();

    const res = await request(makeApp())
      .get('/api/admin/budget/usage?tenantId=NAO VALE')
      .expect(200);

    expect(res.body.usage).toHaveLength(2);
    expect(mockUserFind).toHaveBeenCalledWith({}, 'name email tenantId idOnTheSource');
  });

  it('ator fixado na empresa A com ?tenantId=B continua vendo só A (caso de segurança)', async () => {
    mockUser = { tenantId: 'empresa-a' };
    mockUsersByTenant();

    const res = await request(makeApp())
      .get('/api/admin/budget/usage?tenantId=empresa-b')
      .expect(200);

    expect(res.body.usage).toHaveLength(1);
    expect(res.body.usage[0].tenantId).toBe('empresa-a');
    // Trava no filtro mandado ao Mongo, não só na resposta: um 200 pelo
    // motivo errado (ex.: filtro {} que por acaso devolveu 1 doc) não pode passar.
    expect(mockUserFind).toHaveBeenCalledWith(
      { tenantId: 'empresa-a' },
      'name email tenantId idOnTheSource',
    );
    expect(mockUserFind).not.toHaveBeenCalledWith(
      { tenantId: 'empresa-b' },
      'name email tenantId idOnTheSource',
    );
  });

  /* ------------------------------------------------------------------------
   * Política INDIVIDUAL (scope: 'user') sob filtro de empresa.
   *
   * Políticas de usuário têm `tenantId: null` (o tenant mora no `userId`, ver
   * `resolvePolicyScope`). O filtro por `tenantId` sozinho descartava TODAS
   * elas sob `?tenantId=`, então o teto individual de quem já está no escopo
   * caía no fail-closed (`limitUsd: 0`, `source: 'none'`) — teto/gasto/% zerados
   * na aba Análises. Em produção: 1.214 usuários da TNB com teto individual
   * ficavam invisíveis assim que o filtro da empresa era aplicado (confirmado
   * por consulta read-only). Os 3 testes abaixo cobrem: teto individual
   * respeitado sob filtro, regressão sem política própria, e isolamento.
   * ---------------------------------------------------------------------- */

  it('respeita a política individual do usuário sob ?tenantId= (o bug da TNB)', async () => {
    mockUser = { tenantId: null };
    mockUserFind.mockImplementation((filter) => {
      const all = [
        { _id: 'tnb-user', name: 'Sônia', email: 'sonia@tnb.com.br', tenantId: 'tnb' },
        { _id: 'jq-user', name: 'João', email: 'joao@tenantf.com.br', tenantId: 'tenantf' },
      ];
      const scoped = filter?.tenantId ? all.filter((u) => u.tenantId === filter.tenantId) : all;
      return leanOf(scoped);
    });
    // Política global de US$ 0 (o estado real da TNB: fail-closed sem teto
    // individual) + o teto individual positivo do usuário da TNB.
    mockPolicyFind.mockReturnValue(
      leanOf([
        policy({ scope: 'global', monthlyLimitUsd: 0 }),
        policy({ scope: 'user', userId: 'tnb-user', monthlyLimitUsd: 42 }),
      ]),
    );

    const res = await request(makeApp()).get('/api/admin/budget/usage?tenantId=tnb').expect(200);

    expect(res.body.usage).toHaveLength(1);
    // Sem o fix, cai para { limitUsd: 0, limitSource: null } (global/none).
    expect(res.body.usage[0]).toMatchObject({
      email: 'sonia@tnb.com.br',
      limitUsd: 42,
      limitSource: 'user',
    });
  });

  it('sem política própria, o usuário filtrado segue a cascata normal (regressão)', async () => {
    mockUser = { tenantId: null };
    mockUserFind.mockImplementation((filter) => {
      const all = [{ _id: 'tnb-user', name: 'Sônia', email: 'sonia@tnb.com.br', tenantId: 'tnb' }];
      const scoped = filter?.tenantId ? all.filter((u) => u.tenantId === filter.tenantId) : all;
      return leanOf(scoped);
    });
    // Só global (US$ 10) e uma política de tenant da TNB (US$ 25). Nenhuma
    // individual — o comportamento não pode mudar com o fix.
    mockPolicyFind.mockReturnValue(
      leanOf([
        policy({ scope: 'global', monthlyLimitUsd: 10 }),
        policy({ scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 25 }),
      ]),
    );

    const res = await request(makeApp()).get('/api/admin/budget/usage?tenantId=tnb').expect(200);

    expect(res.body.usage).toHaveLength(1);
    expect(res.body.usage[0]).toMatchObject({ limitUsd: 25, limitSource: 'tenant' });
  });

  it('não deixa vazar a política individual de usuário de OUTRA empresa (isolamento)', async () => {
    mockUser = { tenantId: null };
    mockUserFind.mockImplementation((filter) => {
      const all = [
        { _id: 'tnb-user', name: 'Sônia', email: 'sonia@tnb.com.br', tenantId: 'tnb' },
        { _id: 'jq-user', name: 'João', email: 'joao@tenantf.com.br', tenantId: 'tenantf' },
      ];
      const scoped = filter?.tenantId ? all.filter((u) => u.tenantId === filter.tenantId) : all;
      return leanOf(scoped);
    });
    // Existe política individual para o usuário da Tenantf, mas o filtro é TNB:
    // ela não pode entrar no índice nem afetar a linha da TNB.
    mockPolicyFind.mockReturnValue(
      leanOf([
        policy({ scope: 'global', monthlyLimitUsd: 10 }),
        policy({ scope: 'user', userId: 'jq-user', monthlyLimitUsd: 999 }),
      ]),
    );

    const res = await request(makeApp()).get('/api/admin/budget/usage?tenantId=tnb').expect(200);

    // Só o usuário da TNB aparece, e cai no global — nunca no teto (999) do
    // usuário da outra empresa.
    expect(res.body.usage).toHaveLength(1);
    expect(res.body.usage[0]).toMatchObject({
      email: 'sonia@tnb.com.br',
      limitUsd: 10,
      limitSource: 'global',
    });
    expect(res.body.usage.some((u) => u.limitUsd === 999)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Cascata completa de empresa (packages/api/src/tenant/resolve.ts):
// tenantId gravado → domínio de e-mail → grupo de empresa.
//
// O motivo destes casos: `User.tenantId` só é carimbado no login (strategy do
// SAML) e pelo backfill. Em produção, 3631 dos 3655 usuários estão com
// `tenantId` nulo — o filtro por empresa escondia 99,3% de todo mundo, e
// tabela, cartões e contagem de "N usuários herdam" saíam todos errados, sem
// erro nenhum na tela.
//
// Os nomes de grupo e os slugs são os REAIS de produção, inclusive os dois em
// que o nome do grupo NÃO é o slug da empresa (`All_Users_Holding` → `tna`,
// `All_User_Tnc` → `tnc`). Derivar a empresa do nome do grupo criaria as
// empresas fantasma `holding` e `tnc_group` ao lado das reais.
// ---------------------------------------------------------------------------
describe('GET /usage — empresa pela cascata completa (tenantId → domínio → grupo)', () => {
  /** O mapa real de produção (5 grupos → 5 empresas). */
  const GROUP_MAP = JSON.stringify({
    All_Users_SBT: 'tnb',
    All_Users_Tenantf: 'tenantf',
    All_Users_Tenante: 'tenante',
    All_Users_Holding: 'tna',
    All_User_Tnc: 'tnc',
  });

  beforeEach(() => {
    resetUsageMocks();
    process.env.TENANT_GROUP_MAP = GROUP_MAP;
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'tenantf.com.br': 'tenantf' });
  });

  afterEach(() => {
    delete process.env.TENANT_GROUP_MAP;
    delete process.env.TENANT_DOMAIN_MAP;
  });

  /**
   * Espelha o comportamento do Mongo nos dois filtros que a rota usa:
   * `{ tenantId: 'x' }` casa só os carimbados com 'x'; `{ tenantId: null }`
   * casa o campo nulo E o ausente; `{}` casa todos. Sem essa fidelidade o
   * teste de isolamento passaria por acidente.
   */
  function mockUsers(all) {
    mockUserFind.mockImplementation((filter) => {
      if (filter && 'tenantId' in filter) {
        return leanOf(all.filter((u) => (u.tenantId ?? null) === filter.tenantId));
      }
      return leanOf(all);
    });
  }

  function mockGroups(groups) {
    mockGroupFind.mockReturnValue(leanOf(groups));
  }

  it('inclui usuário sem tenantId que pertence ao grupo da empresa', async () => {
    mockUsers([
      // Já logou por SAML: tem a empresa carimbada.
      { _id: 'u1', name: 'Ana', email: 'ana@terceirizada.com', tenantId: 'tenantf' },
      // Provisionado por SCIM, nunca logou: `tenantId` nulo — o caso do bug.
      {
        _id: 'u2',
        name: 'Bruno',
        email: 'bruno@terceirizada.com',
        tenantId: null,
        idOnTheSource: 'entra-bruno',
      },
    ]);
    // `memberIds` guarda `idOnTheSource || _id` — aqui, o id externo do Entra.
    mockGroups([{ name: 'All_Users_Tenantf', memberIds: ['entra-bruno'] }]);

    const res = await request(makeApp())
      .get('/api/admin/budget/usage?tenantId=tenantf')
      .expect(200);

    const byEmail = Object.fromEntries(res.body.usage.map((u) => [u.email, u]));
    expect(Object.keys(byEmail).sort()).toEqual(['ana@terceirizada.com', 'bruno@terceirizada.com']);
    expect(byEmail['bruno@terceirizada.com'].tenantId).toBe('tenantf');
  });

  it('inclui usuário cujo domínio de e-mail mapeia para a empresa', async () => {
    mockUsers([
      { _id: 'u3', name: 'Carla', email: 'carla@tenantf.com.br', tenantId: null },
      { _id: 'u4', name: 'Dino', email: 'dino@outra.com', tenantId: null },
    ]);
    mockGroups([]);

    const res = await request(makeApp())
      .get('/api/admin/budget/usage?tenantId=tenantf')
      .expect(200);

    expect(res.body.usage).toHaveLength(1);
    expect(res.body.usage[0]).toMatchObject({
      email: 'carla@tenantf.com.br',
      tenantId: 'tenantf',
    });
  });

  /* Ordem da cascata: `tenantId` gravado é autoritativo. Se o grupo vencesse,
   * a tela discordaria do que o resto da plataforma (SCIM, backfill, ACL de
   * modelos) acredita sobre a empresa da pessoa. */
  it('prefere tenantId sobre grupo quando os dois existem', async () => {
    mockUsers([{ _id: 'u5', name: 'Dora', email: 'dora@terceirizada.com', tenantId: 'tna' }]);
    // Dora está no grupo da Tenantf (indexada pelo `_id`, como usuário local),
    // mas o carimbo diz tna.
    mockGroups([{ name: 'All_Users_Tenantf', memberIds: ['u5'] }]);

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);

    expect(res.body.usage).toHaveLength(1);
    expect(res.body.usage[0].tenantId).toBe('tna');

    // E o filtro pela outra empresa não a alcança.
    const filtered = await request(makeApp())
      .get('/api/admin/budget/usage?tenantId=tenantf')
      .expect(200);
    expect(filtered.body.usage).toHaveLength(0);
  });

  /* Os dois grupos de produção em que o nome NÃO é o slug: `All_User_Tnc`
   * é a empresa `tnc` e `All_Users_Holding` é `tna`. Fim a fim, na rota. */
  it('resolve empresa por grupo cujo nome não é o slug da empresa', async () => {
    mockUsers([
      {
        _id: 'u6',
        name: 'Edu',
        email: 'edu@terceirizada.com',
        tenantId: null,
        idOnTheSource: 'entra-edu',
      },
      {
        _id: 'u7',
        name: 'Fabi',
        email: 'fabi@terceirizada.com',
        tenantId: null,
        idOnTheSource: 'entra-fabi',
      },
    ]);
    mockGroups([
      { name: 'All_User_Tnc', memberIds: ['entra-edu'] },
      { name: 'All_Users_Holding', memberIds: ['entra-fabi'] },
    ]);

    const tnc = await request(makeApp()).get('/api/admin/budget/usage?tenantId=tnc').expect(200);
    expect(tnc.body.usage).toHaveLength(1);
    expect(tnc.body.usage[0]).toMatchObject({ email: 'edu@terceirizada.com', tenantId: 'tnc' });

    const tna = await request(makeApp()).get('/api/admin/budget/usage?tenantId=tna').expect(200);
    expect(tna.body.usage).toHaveLength(1);
    expect(tna.body.usage[0]).toMatchObject({ email: 'fabi@terceirizada.com', tenantId: 'tna' });

    /* E as empresas fantasma que a derivação pelo nome criaria não existem. */
    const fantasma = await request(makeApp())
      .get('/api/admin/budget/usage?tenantId=tnc_group')
      .expect(200);
    expect(fantasma.body.usage).toHaveLength(0);
    const fantasma2 = await request(makeApp())
      .get('/api/admin/budget/usage?tenantId=holding')
      .expect(200);
    expect(fantasma2.body.usage).toHaveLength(0);
  });

  /* Caso de SEGURANÇA. A cascata alarga QUEM é encontrado para uma empresa;
   * não pode alargar QUAIS empresas um ator alcança. Dois vetores de vazamento
   * de uma vez: (1) alguém de outra empresa membro do grupo DESTA (o degrau de
   * grupo não pode passar por cima do carimbo), e (2) alguém sem carimbo que a
   * leitura larga dos sem-empresa traz e cuja empresa resolvida é outra. */
  it('não vaza usuário de outra empresa para ator fixado, nem via grupo', async () => {
    mockUser = { tenantId: 'tenantf' };
    mockUsers([
      { _id: 'a1', name: 'Ana', email: 'ana@terceirizada.com', tenantId: 'tenantf' },
      {
        _id: 'b1',
        name: 'Bia',
        email: 'bia@terceirizada.com',
        tenantId: 'tna',
        idOnTheSource: 'entra-bia',
      },
      {
        _id: 'c1',
        name: 'Caio',
        email: 'caio@terceirizada.com',
        tenantId: null,
        idOnTheSource: 'entra-caio',
      },
    ]);
    mockGroups([
      // Bia é da tna mas está no grupo da Tenantf.
      { name: 'All_Users_Tenantf', memberIds: ['entra-bia'] },
      // Caio não tem carimbo e é da tna pelo grupo.
      { name: 'All_Users_Holding', memberIds: ['entra-caio'] },
    ]);

    const res = await request(makeApp()).get('/api/admin/budget/usage?tenantId=tna').expect(200);

    expect(res.body.usage.map((u) => u.email)).toEqual(['ana@terceirizada.com']);
    expect(res.body.usage.every((u) => u.tenantId === 'tenantf')).toBe(true);
    // Trava também no filtro mandado ao Mongo: a empresa do ator, nunca a da query.
    expect(mockUserFind).toHaveBeenCalledWith(
      { tenantId: 'tenantf' },
      'name email tenantId idOnTheSource',
    );
    expect(mockUserFind).not.toHaveBeenCalledWith(
      { tenantId: 'tna' },
      expect.stringContaining('tenantId'),
    );
  });

  /* Grupo fora do mapa é grupo nenhum — nunca uma empresa derivada do nome.
   * Grupo novo no Entra tem que virar uma linha de configuração, não uma
   * empresa nova aparecendo sozinha na tela. */
  it('devolve empresa nula para quem não cai em nenhum passo da cascata', async () => {
    mockUsers([{ _id: 'z1', name: 'Zeta', email: 'zeta@terceirizada.com', tenantId: null }]);
    mockGroups([{ name: 'acme-gruposs-piloto', memberIds: ['z1'] }]);

    const res = await request(makeApp()).get('/api/admin/budget/usage').expect(200);

    expect(res.body.usage).toHaveLength(1);
    // null, nunca string vazia nem a primeira empresa que aparecer.
    expect(res.body.usage[0].tenantId).toBeNull();
  });

  /* Este endpoint devolve TODOS os usuários do escopo (3655 em produção): as
   * leituras de grupo têm que ser em NÚMERO CONSTANTE, nunca uma por usuário
   * (N+1). São exatamente duas: a do resolvedor de empresa
   * (`buildTenantCompanyResolver`) e a do nível de orçamento por grupo
   * (`resolveGroupPoliciesForUsers`) — ambas independentes da quantidade de
   * usuários. */
  it('lê os grupos em número constante, não uma vez por usuário (sem N+1)', async () => {
    mockUsers(
      Array.from({ length: 10 }, (_, i) => ({
        _id: `n${i}`,
        name: `N${i}`,
        email: `n${i}@terceirizada.com`,
        tenantId: null,
      })),
    );
    mockGroups([{ name: 'All_Users_Tenantf', memberIds: ['n0'] }]);

    await request(makeApp()).get('/api/admin/budget/usage').expect(200);

    // Duas leituras de Group.find no total (empresa + orçamento de grupo),
    // não 10 — o que importa é não escalar com o número de usuários.
    expect(mockGroupFind).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// GET /usage/:userId — teto/consumo de UM usuário, para a tela de detalhe do
// usuário no painel pré-carregar o teto vigente antes de editar.
//
// O caso que importa é o de SEGURANÇA (4): um ator fixado numa empresa NÃO
// pode ler o teto de um usuário de outra empresa. A trava é a comparação
// explícita da empresa resolvida contra a do ator — a mesma barreira de
// `resolvePolicyTarget`. 404 (não 403) para "outra empresa", igual a "não
// existe", para não virar enumerador.
// ---------------------------------------------------------------------------
describe('GET /usage/:userId — usuário único e isolamento', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { _id: 'admin-1', tenantId: null };
    mockUserFindOne.mockReturnValue({ lean: async () => null });
    mockBalanceFindOne.mockReturnValue({ lean: async () => null });
    mockPolicyFind.mockReturnValue(leanOf([]));
    mockGroupFind.mockReturnValue(leanOf([]));
  });

  it('recusa userId que não é ObjectId, sem tocar o banco', async () => {
    const res = await request(makeApp()).get('/api/admin/budget/usage/abcdefghijkl').expect(400);
    expect(res.body.error).toMatch(/ObjectId/);
    expect(mockUserFindOne).not.toHaveBeenCalled();
  });

  it('404 quando o usuário não existe', async () => {
    mockUserFindOne.mockReturnValue({ lean: async () => null });
    await request(makeApp()).get(`/api/admin/budget/usage/${OWN_USER_ID}`).expect(404);
    expect(mockBalanceFindOne).not.toHaveBeenCalled();
  });

  it('admin global lê o teto de um usuário de qualquer empresa, com a origem certa', async () => {
    mockUser = { _id: 'root', tenantId: null };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({ _id: OTHER_USER_ID, name: 'Bia', email: 'bia@b.com', tenantId: 'tna' }),
    });
    mockBalanceFindOne.mockReturnValue({
      lean: async () => ({ user: OTHER_USER_ID, tokenCredits: 3_000_000, periodLimit: 5_000_000 }),
    });
    mockPolicyFind.mockReturnValue(
      leanOf([
        policy({ scope: 'global', monthlyLimitUsd: 10 }),
        policy({ scope: 'tenant', tenantId: 'tna', monthlyLimitUsd: 25 }),
      ]),
    );

    const res = await request(makeApp())
      .get(`/api/admin/budget/usage/${OTHER_USER_ID}`)
      .expect(200);

    expect(res.body.usage).toMatchObject({
      userId: OTHER_USER_ID,
      email: 'bia@b.com',
      tenantId: 'tna',
      limitUsd: 25,
      limitSource: 'tenant',
      blocked: false,
    });
  });

  it('marca blocked com teto materializado e saldo esgotado', async () => {
    mockUser = { _id: 'root', tenantId: null };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({ _id: OWN_USER_ID, name: 'Zé', email: 'ze@a.com', tenantId: 'a' }),
    });
    mockBalanceFindOne.mockReturnValue({
      lean: async () => ({ user: OWN_USER_ID, tokenCredits: 0, periodLimit: 1_000_000 }),
    });
    mockPolicyFind.mockReturnValue(
      leanOf([policy({ scope: 'tenant', tenantId: 'a', monthlyLimitUsd: 1 })]),
    );

    const res = await request(makeApp()).get(`/api/admin/budget/usage/${OWN_USER_ID}`).expect(200);
    expect(res.body.usage.blocked).toBe(true);
  });

  it('marca blocked com teto efetivo US$ 0 mesmo sem Balance (nunca logou)', async () => {
    mockUser = { _id: 'root', tenantId: null };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({ _id: OWN_USER_ID, name: 'ZeroNunca', email: 'zn@a.com', tenantId: 'a' }),
    });
    mockBalanceFindOne.mockReturnValue({ lean: async () => null });
    mockPolicyFind.mockReturnValue(leanOf([policy({ scope: 'global', monthlyLimitUsd: 0 })]));

    const res = await request(makeApp()).get(`/api/admin/budget/usage/${OWN_USER_ID}`).expect(200);
    expect(res.body.usage).toMatchObject({ limitUsd: 0, limitSource: 'global', blocked: true });
  });

  it('usuário unlimited (flag) não bloqueia no endpoint por-usuário, mesmo com Balance esgotado', async () => {
    mockUser = { _id: 'root', tenantId: null };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({ _id: OWN_USER_ID, name: 'Livre', email: 'livre@a.com', tenantId: 'a' }),
    });
    mockBalanceFindOne.mockReturnValue({
      lean: async () => ({ user: OWN_USER_ID, tokenCredits: 0, periodLimit: 1_000_000 }),
    });
    mockPolicyFind.mockReturnValue(
      leanOf([policy({ scope: 'user', userId: OWN_USER_ID, monthlyLimitUsd: 0, unlimited: true })]),
    );

    const res = await request(makeApp()).get(`/api/admin/budget/usage/${OWN_USER_ID}`).expect(200);
    expect(res.body.usage).toMatchObject({
      limitUsd: null,
      limitSource: 'user',
      unlimited: true,
      blocked: false,
    });
  });

  it('sem política no endpoint por-usuário: bloqueado (fail-closed)', async () => {
    mockUser = { _id: 'root', tenantId: null };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({
        _id: OWN_USER_ID,
        name: 'SemPol',
        email: 'sempol@a.com',
        tenantId: 'a',
      }),
    });
    mockBalanceFindOne.mockReturnValue({ lean: async () => null });
    mockPolicyFind.mockReturnValue(leanOf([]));

    const res = await request(makeApp()).get(`/api/admin/budget/usage/${OWN_USER_ID}`).expect(200);
    expect(res.body.usage).toMatchObject({ limitUsd: 0, unlimited: false, blocked: true });
  });

  it('devolve remainingCredits/periodLimit null (não 0) quando nunca gastou', async () => {
    mockUser = { _id: 'root', tenantId: null };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({ _id: OWN_USER_ID, name: 'Novo', email: 'novo@a.com', tenantId: 'a' }),
    });
    mockBalanceFindOne.mockReturnValue({ lean: async () => null });

    const res = await request(makeApp()).get(`/api/admin/budget/usage/${OWN_USER_ID}`).expect(200);
    expect(res.body.usage.remainingCredits).toBeNull();
    expect(res.body.usage.periodLimit).toBeNull();
  });

  /* SEGURANÇA: ator fixado na empresa A pedindo um usuário da empresa B recebe
   * 404 e o saldo NUNCA é lido — a barreira fica antes da leitura de Balance. */
  it('ator fixado não lê usuário de outra empresa (404, sem ler saldo)', async () => {
    mockUser = { _id: 'admin-a', tenantId: 'empresa-a' };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({
        _id: OTHER_USER_ID,
        name: 'Alheio',
        email: 'alheio@b.com',
        tenantId: 'empresa-b',
      }),
    });

    await request(makeApp()).get(`/api/admin/budget/usage/${OTHER_USER_ID}`).expect(404);
    expect(mockBalanceFindOne).not.toHaveBeenCalled();
  });

  it('ator fixado lê usuário da própria empresa', async () => {
    mockUser = { _id: 'admin-a', tenantId: 'empresa-a' };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({
        _id: OWN_USER_ID,
        name: 'Meu',
        email: 'meu@a.com',
        tenantId: 'empresa-a',
      }),
    });
    mockBalanceFindOne.mockReturnValue({ lean: async () => null });
    mockPolicyFind.mockReturnValue(
      leanOf([policy({ scope: 'user', userId: OWN_USER_ID, monthlyLimitUsd: 7 })]),
    );

    const res = await request(makeApp()).get(`/api/admin/budget/usage/${OWN_USER_ID}`).expect(200);
    expect(res.body.usage).toMatchObject({
      limitUsd: 7,
      limitSource: 'user',
      tenantId: 'empresa-a',
    });
  });

  /* Cascata para ATOR FIXADO: um usuário da própria empresa que herda o teto
   * da EMPRESA (nenhuma política de usuário). O filtro de visibilidade do
   * endpoint por-usuário precisa incluir a política do tenant do ator — senão
   * o teto herdado sumia e o input do painel vinha vazio. */
  it('ator fixado lê teto herdado da própria EMPRESA (tenant)', async () => {
    mockUser = { _id: 'admin-a', tenantId: 'empresa-a' };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({
        _id: OWN_USER_ID,
        name: 'Herda',
        email: 'h@a.com',
        tenantId: 'empresa-a',
      }),
    });
    mockBalanceFindOne.mockReturnValue({ lean: async () => null });
    mockPolicyFind.mockReturnValue(
      leanOf([policy({ scope: 'tenant', tenantId: 'empresa-a', monthlyLimitUsd: 25 })]),
    );

    const res = await request(makeApp()).get(`/api/admin/budget/usage/${OWN_USER_ID}`).expect(200);
    expect(res.body.usage).toMatchObject({ limitUsd: 25, limitSource: 'tenant' });
  });

  /* Cascata para ATOR FIXADO herdando do GLOBAL: a política global não tem
   * tenantId; o filtro de visibilidade precisa deixá-la passar mesmo para um
   * ator fixado, senão o teto efetivo herdado do global não aparece. */
  it('ator fixado lê teto herdado do GLOBAL', async () => {
    mockUser = { _id: 'admin-a', tenantId: 'empresa-a' };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({
        _id: OWN_USER_ID,
        name: 'Global',
        email: 'g@a.com',
        tenantId: 'empresa-a',
      }),
    });
    mockBalanceFindOne.mockReturnValue({ lean: async () => null });
    mockPolicyFind.mockReturnValue(leanOf([policy({ scope: 'global', monthlyLimitUsd: 10 })]));

    const res = await request(makeApp()).get(`/api/admin/budget/usage/${OWN_USER_ID}`).expect(200);
    expect(res.body.usage).toMatchObject({ limitUsd: 10, limitSource: 'global' });
  });

  /* SEGURANÇA via cascata: usuário sem carimbo que resolve para outra empresa
   * por grupo também não pode ser alcançado por um ator fixado. */
  it('ator fixado não alcança usuário sem carimbo que resolve para outra empresa via grupo', async () => {
    process.env.TENANT_GROUP_MAP = JSON.stringify({ All_Users_Holding: 'tna' });
    mockUser = { _id: 'admin-a', tenantId: 'empresa-a' };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({
        _id: OTHER_USER_ID,
        name: 'SemCarimbo',
        email: 'sc@x.com',
        tenantId: null,
        idOnTheSource: 'entra-sc',
      }),
    });
    mockGroupFind.mockReturnValue(leanOf([{ name: 'All_Users_Holding', memberIds: ['entra-sc'] }]));

    await request(makeApp()).get(`/api/admin/budget/usage/${OTHER_USER_ID}`).expect(404);
    expect(mockBalanceFindOne).not.toHaveBeenCalled();
    delete process.env.TENANT_GROUP_MAP;
  });

  /* EXIBIÇÃO: o teto efetivo mostrado no painel reflete o nível de GRUPO. Alvo
   * sem teto próprio, membro de um grupo com política — a linha deve sair com
   * limitSource 'group'. (O `resolveGroupPolicyForUser` casa o grupo do alvo à
   * política de grupo.) */
  it('reflete o teto de GRUPO no teto efetivo exibido', async () => {
    mockUser = { _id: 'root', tenantId: null };
    mockUserFindOne.mockReturnValue({
      lean: async () => ({ _id: OWN_USER_ID, name: 'Membro', email: 'm@a.com', tenantId: 'a' }),
    });
    mockBalanceFindOne.mockReturnValue({ lean: async () => null });
    // resolveGroupPolicyForUser: Group.find -> grupo do alvo; BudgetPolicy.find -> política de grupo.
    mockGroupFind.mockReturnValue(leanOf([{ _id: OWN_GROUP_ID, tenantId: 'a' }]));
    mockPolicyFind.mockReturnValue(
      leanOf([policy({ scope: 'group', groupId: OWN_GROUP_ID, monthlyLimitUsd: 42 })]),
    );

    const res = await request(makeApp()).get(`/api/admin/budget/usage/${OWN_USER_ID}`).expect(200);
    expect(res.body.usage).toMatchObject({ limitUsd: 42, limitSource: 'group', blocked: false });
  });
});

/* ───────────────────────── override em massa da cascata ─────────────────────────
 *
 * `POST /override-apply` apaga políticas mais específicas em LOTE. A propriedade
 * que estes testes existem para proteger é uma só: `deletePolicyIds` chega do
 * NAVEGADOR do admin e é um PEDIDO, nunca uma autorização. Todo id é
 * reverificado no servidor contra o alcance real do nível alvo.
 *
 * Por isso as asserções são sobre o que chega ao `deleteMany` — não sobre o
 * corpo da resposta. Um teste que só olhasse `skipped` continuaria verde se o
 * handler apagasse o documento e reportasse "skipped" do mesmo jeito.
 */

/** Ids de política (documentos de BudgetPolicy), distintos dos ids de user/group. */
const OWN_USER_POLICY_ID = '7750a1b2c3d4e5f601020301';
const OTHER_USER_POLICY_ID = '7750a1b2c3d4e5f601020302';
const OWN_GROUP_POLICY_ID = '7750a1b2c3d4e5f601020303';
const OTHER_GROUP_POLICY_ID = '7750a1b2c3d4e5f601020304';
const TENANT_POLICY_ID = '7750a1b2c3d4e5f601020305';
const GLOBAL_POLICY_ID = '7750a1b2c3d4e5f601020306';

/** Documento de política como sai do Mongo (com `_id`), para o lote. */
function policyDoc(id, fields) {
  return { _id: id, monthlyLimitUsd: 2, enabled: true, unlimited: false, ...fields };
}

describe('POST /override-apply — reverificação de alcance no servidor', () => {
  let app;
  /** Documentos que `BudgetPolicy.find({_id:{$in}})` devolve para o lote. */
  let batchDocs;
  /** Ids que "resistiram" ao deleteMany (para exercitar `failed`). */
  let survivors;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { _id: 'admin-1', tenantId: null };
    batchDocs = [];
    survivors = [];

    /* `mockReset()` e não só `clearAllMocks()`: `clear` apaga as CHAMADAS mas
     * NÃO a fila de `mockReturnValueOnce`. Um valor `Once` não consumido vaza
     * para o teste seguinte e o faz falhar por um motivo que não é o dele — foi
     * exatamente o que apareceu na rodada de sabotagem deste arquivo. */
    mockGetTransactionSupport.mockReset().mockResolvedValue(false);
    mockStartSession.mockReset();
    mockRecordAdminAudit.mockReset();

    /* Duas chamadas distintas caem no mesmo mock: o carregamento do lote e a
     * releitura de sobreviventes (projeção `_id`). Distinguidas pela projeção. */
    mockPolicyFind
      .mockReset()
      .mockImplementation((_filter, projection) =>
        leanOf(projection === '_id' ? survivors.map((id) => ({ _id: id })) : batchDocs),
      );
    mockDeleteMany.mockReset().mockImplementation(async (filter) => ({
      deletedCount: (filter?._id?.$in ?? []).filter((id) => !survivors.includes(id)).length,
    }));
    mockFindOneAndUpdate
      .mockReset()
      .mockReturnValue({ lean: async () => ({ _id: 'policy-target' }) });
    mockUserFind.mockReset().mockReturnValue(leanOf([]));
    mockGroupFind.mockReset().mockReturnValue(leanOf([]));
    mockGroupFindOne.mockReset().mockReturnValue(leanOf(null));
    mockUserFindOne.mockReset().mockReturnValue(leanOf(null));

    app = express();
    /* Mesmo limite de corpo do servidor real (`api/server/index.js:120`): o caso
     * de produção desta feature são ~3.650 ids, ≈99KB de JSON — acima do padrão
     * de 100kb do `express.json()`. Um app de teste com o padrão devolveria 413
     * e esconderia o handler. */
    app.use(express.json({ limit: '3mb' }));
    app.use('/api/admin/budget', require('./budget'));
  });

  /** Ids efetivamente enviados ao `deleteMany` (vazio quando não foi chamado). */
  const deletedIds = () => {
    if (mockDeleteMany.mock.calls.length === 0) {
      return [];
    }
    return mockDeleteMany.mock.calls[0][0]._id.$in;
  };

  const apply = (body) => request(app).post('/api/admin/budget/override-apply').send(body);

  describe('alvo tenant', () => {
    /* ⚠️ TESTE DE SABOTAGEM — o mais importante do arquivo.
     *
     * Desligar a reverificação de empresa em `resolveOverrideReach` (deixar o
     * `allowed` receber todo candidato) tem de deixar ESTE teste VERMELHO: o id
     * da política de um usuário de OUTRA empresa passaria a entrar no
     * `deleteMany`. Um erro aqui apaga o orçamento de outra empresa numa tacada.
     */
    it('não apaga política de usuário de OUTRA empresa, mesmo com o id pedido', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      batchDocs = [
        policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID, tenantId: null }),
        policyDoc(OTHER_USER_POLICY_ID, { scope: 'user', userId: OTHER_USER_ID, tenantId: null }),
      ];
      /* O usuário de 'tna' existe e o cliente pediu o id dele. A ÚNICA coisa que
       * o barra é a comparação de empresa feita no servidor. */
      mockUserFind.mockReturnValue(
        leanOf([
          { _id: OWN_USER_ID, email: 'dentro@tnb.com', tenantId: 'tnb' },
          { _id: OTHER_USER_ID, email: 'fora@tna.com', tenantId: 'tna' },
        ]),
      );

      const res = await apply({
        target: { scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID, OTHER_USER_POLICY_ID],
      }).expect(200);

      expect(deletedIds()).toEqual([OWN_USER_POLICY_ID]);
      expect(deletedIds()).not.toContain(OTHER_USER_POLICY_ID);
      expect(res.body.deletedCount).toBe(1);
      expect(res.body.skipped).toEqual([{ id: OTHER_USER_POLICY_ID, reason: 'tenant-mismatch' }]);
    });

    /* Ator fixado manda `tenantId` de outra empresa no target: `resolvePolicyScope`
     * ignora o body e fixa a empresa dele. O alcance então é calculado contra a
     * empresa DELE — não a pedida. */
    it('ignora o tenantId do body para ator fixado e calcula o alcance pela empresa dele', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      batchDocs = [
        policyDoc(OTHER_USER_POLICY_ID, { scope: 'user', userId: OTHER_USER_ID, tenantId: null }),
      ];
      mockUserFind.mockReturnValue(leanOf([{ _id: OTHER_USER_ID, tenantId: 'tna' }]));

      const res = await apply({
        target: { scope: 'tenant', tenantId: 'tna', monthlyLimitUsd: 4 },
        deletePolicyIds: [OTHER_USER_POLICY_ID],
      }).expect(200);

      expect(mockDeleteMany).not.toHaveBeenCalled();
      expect(res.body.skipped[0]).toEqual({
        id: OTHER_USER_POLICY_ID,
        reason: 'tenant-mismatch',
      });
      const [filter] = mockFindOneAndUpdate.mock.calls[0];
      expect(filter).toEqual({ scope: 'tenant', tenantId: 'tnb', userId: null, groupId: null });
    });

    it('alcança política de GRUPO da própria empresa e recusa a de outra', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      batchDocs = [
        policyDoc(OWN_GROUP_POLICY_ID, { scope: 'group', groupId: OWN_GROUP_ID, tenantId: null }),
        policyDoc(OTHER_GROUP_POLICY_ID, {
          scope: 'group',
          groupId: OTHER_GROUP_ID,
          tenantId: null,
        }),
      ];
      mockGroupFind.mockReturnValue(
        leanOf([
          { _id: OWN_GROUP_ID, tenantId: 'tnb' },
          { _id: OTHER_GROUP_ID, tenantId: 'tna' },
        ]),
      );

      const res = await apply({
        target: { scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_GROUP_POLICY_ID, OTHER_GROUP_POLICY_ID],
      }).expect(200);

      expect(deletedIds()).toEqual([OWN_GROUP_POLICY_ID]);
      expect(res.body.skipped).toEqual([{ id: OTHER_GROUP_POLICY_ID, reason: 'tenant-mismatch' }]);
    });

    /* Empresa resolvida nula não é "de todo mundo" — é de ninguém. Mesmo
     * fail-closed do `PUT /policies` para usuário sem empresa. */
    it('não alcança usuário sem empresa resolvida', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      batchDocs = [
        policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID, tenantId: null }),
      ];
      mockUserFind.mockReturnValue(leanOf([{ _id: OWN_USER_ID }]));

      const res = await apply({
        target: { scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(200);

      expect(mockDeleteMany).not.toHaveBeenCalled();
      expect(res.body.skipped[0].reason).toBe('tenant-mismatch');
    });

    /* Alcance é VERTICAL e só para baixo: a política da própria empresa (e a
     * global) não são "mais específicas" que o alvo tenant. Sem este corte, um
     * override de empresa poderia apagar a política global. */
    it('não apaga a própria política de tenant nem a global', async () => {
      mockUser = { _id: 'root', tenantId: null };
      batchDocs = [
        policyDoc(TENANT_POLICY_ID, { scope: 'tenant', tenantId: 'tnb' }),
        policyDoc(GLOBAL_POLICY_ID, { scope: 'global', tenantId: null }),
      ];

      const res = await apply({
        target: { scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 4 },
        deletePolicyIds: [TENANT_POLICY_ID, GLOBAL_POLICY_ID],
      }).expect(200);

      expect(mockDeleteMany).not.toHaveBeenCalled();
      expect(res.body.skipped).toEqual([
        { id: TENANT_POLICY_ID, reason: 'scope-not-more-specific' },
        { id: GLOBAL_POLICY_ID, reason: 'scope-not-more-specific' },
      ]);
    });
  });

  describe('alvo group — membership relida no apply', () => {
    /* ⚠️ TESTE DE SABOTAGEM.
     *
     * O preview foi montado quando o usuário AINDA era membro; entre abrir a
     * tela e confirmar, ele saiu do grupo. Trocar a releitura de `memberIds` por
     * confiança no snapshot do cliente tem de deixar este teste VERMELHO.
     */
    it('não apaga política de quem NÃO é mais membro do grupo', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      /* O grupo é lido duas vezes (autorização do alvo e membership): a lista de
       * membros ATUAL não contém mais OWN_USER_ID. */
      mockGroupFindOne.mockReturnValue(
        leanOf({ _id: OWN_GROUP_ID, tenantId: 'tnb', memberIds: ['ainda-membro'] }),
      );
      batchDocs = [
        policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID, tenantId: null }),
      ];
      mockUserFind.mockReturnValue(leanOf([{ _id: OWN_USER_ID, tenantId: 'tnb' }]));

      const res = await apply({
        target: { scope: 'group', groupId: OWN_GROUP_ID, monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(200);

      expect(mockDeleteMany).not.toHaveBeenCalled();
      expect(res.body.skipped[0]).toEqual({
        id: OWN_USER_POLICY_ID,
        reason: 'not-a-current-group-member',
      });
    });

    it('alcança membro atual, casando por idOnTheSource (a chave de memberIds)', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      mockGroupFindOne.mockReturnValue(
        leanOf({ _id: OWN_GROUP_ID, tenantId: 'tnb', memberIds: ['entra-obj-id'] }),
      );
      batchDocs = [
        policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID, tenantId: null }),
      ];
      /* `memberIds` NÃO guarda `_id`: guarda `idOnTheSource || _id`. Casar pelo
       * `_id` deixaria de fora exatamente quem veio do SCIM. */
      mockUserFind.mockReturnValue(
        leanOf([{ _id: OWN_USER_ID, tenantId: 'tnb', idOnTheSource: 'entra-obj-id' }]),
      );

      const res = await apply({
        target: { scope: 'group', groupId: OWN_GROUP_ID, monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(200);

      expect(deletedIds()).toEqual([OWN_USER_POLICY_ID]);
      expect(res.body.deletedCount).toBe(1);
      expect(res.body.skipped).toEqual([]);
    });

    /* Membro de um grupo de OUTRA empresa não recebe o teto daquele grupo hoje
     * (`resolveGroupPoliciesForUsers` descarta), então o override do grupo
     * também não pode alcançá-lo. */
    it('não apaga política de membro cuja empresa não é a do grupo', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockGroupFindOne.mockReturnValue(
        leanOf({ _id: OWN_GROUP_ID, tenantId: 'tnb', memberIds: [OTHER_USER_ID] }),
      );
      batchDocs = [
        policyDoc(OTHER_USER_POLICY_ID, { scope: 'user', userId: OTHER_USER_ID, tenantId: null }),
      ];
      mockUserFind.mockReturnValue(leanOf([{ _id: OTHER_USER_ID, tenantId: 'tna' }]));

      const res = await apply({
        target: { scope: 'group', groupId: OWN_GROUP_ID, monthlyLimitUsd: 4 },
        deletePolicyIds: [OTHER_USER_POLICY_ID],
      }).expect(200);

      expect(mockDeleteMany).not.toHaveBeenCalled();
      expect(res.body.skipped[0].reason).toBe('not-a-current-group-member');
    });

    it('recusa ator fixado apontando para grupo de outra empresa, sem escrever nada', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      mockGroupFindOne.mockReturnValue(leanOf({ _id: OTHER_GROUP_ID, tenantId: 'tna' }));

      await apply({
        target: { scope: 'group', groupId: OTHER_GROUP_ID, monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(404);

      expect(mockDeleteMany).not.toHaveBeenCalled();
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    /* Grupo alvo apagado entre a autorização e a releitura de membership: sem a
     * lista de membros não há como provar pertencimento — fail-closed. */
    it('não apaga nada quando o grupo alvo desaparece antes da releitura', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockGroupFindOne
        .mockReturnValueOnce(leanOf({ _id: OWN_GROUP_ID, tenantId: 'tnb' }))
        .mockReturnValueOnce(leanOf(null));
      batchDocs = [
        policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID, tenantId: null }),
      ];

      const res = await apply({
        target: { scope: 'group', groupId: OWN_GROUP_ID, monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(200);

      expect(mockDeleteMany).not.toHaveBeenCalled();
      expect(res.body.skipped[0].reason).toBe('group-not-found');
    });

    /* Alcance do grupo é só `user`: um grupo não alcança a política da empresa
     * acima dele — isso seria subir na cascata, não descer. */
    it('não alcança política de tenant a partir de um grupo', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockGroupFindOne.mockReturnValue(
        leanOf({ _id: OWN_GROUP_ID, tenantId: 'tnb', memberIds: [] }),
      );
      batchDocs = [policyDoc(TENANT_POLICY_ID, { scope: 'tenant', tenantId: 'tnb' })];

      const res = await apply({
        target: { scope: 'group', groupId: OWN_GROUP_ID, monthlyLimitUsd: 4 },
        deletePolicyIds: [TENANT_POLICY_ID],
      }).expect(200);

      expect(mockDeleteMany).not.toHaveBeenCalled();
      expect(res.body.skipped[0].reason).toBe('scope-not-more-specific');
    });
  });

  describe('alvo global', () => {
    it('alcança tenant, group e user, mas não a própria política global', async () => {
      mockUser = { _id: 'root', tenantId: null };
      batchDocs = [
        policyDoc(TENANT_POLICY_ID, { scope: 'tenant', tenantId: 'tnb' }),
        policyDoc(OWN_GROUP_POLICY_ID, { scope: 'group', groupId: OWN_GROUP_ID }),
        policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID }),
        policyDoc(GLOBAL_POLICY_ID, { scope: 'global', tenantId: null }),
      ];

      const res = await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [
          TENANT_POLICY_ID,
          OWN_GROUP_POLICY_ID,
          OWN_USER_POLICY_ID,
          GLOBAL_POLICY_ID,
        ],
      }).expect(200);

      expect(deletedIds()).toEqual([TENANT_POLICY_ID, OWN_GROUP_POLICY_ID, OWN_USER_POLICY_ID]);
      expect(res.body.skipped).toEqual([
        { id: GLOBAL_POLICY_ID, reason: 'scope-not-more-specific' },
      ]);
      expect(res.body.deletedCount).toBe(3);
    });

    /* Mesmo 403 do `PUT /policies`: um admin de empresa gravando política
     * global mudaria o teto de todos os outros tenants. */
    it('recusa ator fixado, sem escrever nada', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(403);

      expect(mockDeleteMany).not.toHaveBeenCalled();
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('contrato de entrada', () => {
    it('recusa alvo scope user — não existe nível mais específico', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockUserFindOne.mockReturnValue(leanOf({ _id: OWN_USER_ID, tenantId: 'tnb' }));

      const res = await apply({
        target: { scope: 'user', userId: OWN_USER_ID, monthlyLimitUsd: 4 },
        deletePolicyIds: [],
      }).expect(400);

      expect(res.body.error).toMatch(/scope "user"/);
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it('recusa deletePolicyIds que não é array, sem escrever nada', async () => {
      mockUser = { _id: 'root', tenantId: null };

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: 'todos',
      }).expect(400);

      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
      expect(mockDeleteMany).not.toHaveBeenCalled();
    });

    /* Um operador do Mongo no lugar de um id (`{$ne:null}`) alargaria o `$in`
     * para "toda política que não seja nula" — a coleção inteira. Ele nunca
     * chega ao filtro: é `skipped` antes da leitura. */
    it('nunca deixa um operador do Mongo entrar no $in', async () => {
      mockUser = { _id: 'root', tenantId: null };
      batchDocs = [policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID })];

      const res = await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [{ $ne: null }, 'abcdefghijkl', OWN_USER_POLICY_ID],
      }).expect(200);

      const [readFilter] = mockPolicyFind.mock.calls[0];
      expect(readFilter._id.$in).toEqual([OWN_USER_POLICY_ID]);
      expect(deletedIds()).toEqual([OWN_USER_POLICY_ID]);
      expect(res.body.skipped).toEqual([
        { id: null, reason: 'invalid-id' },
        { id: 'abcdefghijkl', reason: 'invalid-id' },
      ]);
    });

    it('recusa lote acima do teto de ids', async () => {
      mockUser = { _id: 'root', tenantId: null };

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: new Array(20001).fill(OWN_USER_POLICY_ID),
      }).expect(400);

      expect(mockPolicyFind).not.toHaveBeenCalled();
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    /* O caso REAL desta feature: a população de ~3.650 políticas individuais de
     * US$2 em produção. Passa pelo teto de ids e pelo limite de corpo (99KB de
     * JSON contra os 3mb do servidor). Se alguém reduzir um dos dois, o cenário
     * que motivou a feature quebra — e é este teste que avisa. */
    it('aceita o lote de produção (~3.650 ids) em uma única operação', async () => {
      mockUser = { _id: 'root', tenantId: null };
      const ids = Array.from(
        { length: 3650 },
        (_unused, i) => `7750a1b2c3d4e5f6${String(i).padStart(8, '0')}`,
      );
      batchDocs = ids.map((id, i) => policyDoc(id, { scope: 'user', userId: `user-${i}` }));

      const res = await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: ids,
      }).expect(200);

      expect(res.body.deletedCount).toBe(3650);
      // Uma operação, não N chamadas.
      expect(mockDeleteMany).toHaveBeenCalledTimes(1);
    });

    /* Mesma validação do `PUT /policies`, pela MESMA função: um valor que o PUT
     * recusa não pode entrar por aqui. Nada é apagado — o 400 é antes de tudo. */
    it('recusa target inválido com a mesma regra do PUT, antes de qualquer escrita', async () => {
      mockUser = { _id: 'root', tenantId: null };

      await apply({
        target: { scope: 'global', monthlyLimitUsd: -1 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(400);
      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4, timezone: 'Marte/Olympus' },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(400);
      /* `unlimited` global tem alcance grande demais — recusado no PUT e aqui. */
      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4, unlimited: true },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(400);

      expect(mockDeleteMany).not.toHaveBeenCalled();
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('falha parcial', () => {
    /* Idempotência: rodar de novo depois de uma falha parcial só afeta quem
     * sobrou. Nem `skipped` nem `failed` abortam o lote — o teto do nível alvo
     * é gravado e o admin recebe a lista explícita do que não saiu. */
    it('skipped e failed não abortam o lote', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      /* OTHER_USER_POLICY_ID é de outra empresa → skipped.
       * TENANT_POLICY_ID não existe mais → failed.
       * OWN_USER_POLICY_ID é legítimo → apagado. */
      batchDocs = [
        policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID }),
        policyDoc(OTHER_USER_POLICY_ID, { scope: 'user', userId: OTHER_USER_ID }),
      ];
      mockUserFind.mockReturnValue(
        leanOf([
          { _id: OWN_USER_ID, tenantId: 'tnb' },
          { _id: OTHER_USER_ID, tenantId: 'tna' },
        ]),
      );

      const res = await apply({
        target: { scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID, OTHER_USER_POLICY_ID, TENANT_POLICY_ID],
      }).expect(200);

      expect(deletedIds()).toEqual([OWN_USER_POLICY_ID]);
      expect(res.body.deletedCount).toBe(1);
      expect(res.body.failed).toEqual([{ id: TENANT_POLICY_ID, reason: 'not-found' }]);
      expect(res.body.skipped).toEqual([{ id: OTHER_USER_POLICY_ID, reason: 'tenant-mismatch' }]);
      /* O teto do nível alvo é gravado mesmo assim. */
      expect(res.body.policy).toEqual({ _id: 'policy-target' });
    });

    /* `deleteMany` não diz QUAIS ids sobraram — a releitura identifica, para que
     * `failed` seja verdade em vez de estimativa. */
    it('reporta em failed o documento que resistiu ao deleteMany', async () => {
      mockUser = { _id: 'root', tenantId: null };
      batchDocs = [
        policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID }),
        policyDoc(OTHER_USER_POLICY_ID, { scope: 'user', userId: OTHER_USER_ID }),
      ];
      survivors = [OTHER_USER_POLICY_ID];

      const res = await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID, OTHER_USER_POLICY_ID],
      }).expect(200);

      expect(res.body.deletedCount).toBe(1);
      expect(res.body.failed).toEqual([{ id: OTHER_USER_POLICY_ID, reason: 'not-deleted' }]);
    });

    it('não relê sobreviventes quando a contagem fecha', async () => {
      mockUser = { _id: 'root', tenantId: null };
      batchDocs = [policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID })];

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(200);

      // Uma única leitura: a do lote. Sem releitura de sobreviventes.
      expect(mockPolicyFind).toHaveBeenCalledTimes(1);
    });

    it('lote vazio grava o nível alvo e não chama deleteMany', async () => {
      mockUser = { _id: 'root', tenantId: null };

      const res = await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [],
      }).expect(200);

      expect(mockDeleteMany).not.toHaveBeenCalled();
      expect(res.body.deletedCount).toBe(0);
      expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(1);
    });
  });

  describe('transação', () => {
    /* O DocumentDB do ambiente pode não estar como replica set com transação
     * multi-documento. O caminho sem sessão precisa funcionar — e é o padrão
     * destes testes. */
    it('fallback sequencial quando o cluster não suporta transação', async () => {
      mockUser = { _id: 'root', tenantId: null };
      batchDocs = [policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID })];

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(200);

      expect(mockStartSession).not.toHaveBeenCalled();
      // Nenhuma opção de sessão vaza para as escritas.
      expect(mockDeleteMany.mock.calls[0][1]).toEqual({});
      expect(mockFindOneAndUpdate.mock.calls[0][2].session).toBeUndefined();
    });

    it('usa sessão nas DUAS escritas quando o cluster suporta transação', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockGetTransactionSupport.mockResolvedValue(true);
      const session = {
        startTransaction: jest.fn(),
        commitTransaction: jest.fn(),
        abortTransaction: jest.fn(),
        endSession: jest.fn(),
      };
      mockStartSession.mockResolvedValue(session);
      batchDocs = [policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID })];

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(200);

      expect(session.startTransaction).toHaveBeenCalled();
      expect(mockDeleteMany.mock.calls[0][1]).toEqual({ session });
      expect(mockFindOneAndUpdate.mock.calls[0][2].session).toBe(session);
      expect(session.commitTransaction).toHaveBeenCalled();
      expect(session.abortTransaction).not.toHaveBeenCalled();
      expect(session.endSession).toHaveBeenCalled();
    });

    it('aborta a transação e devolve 500 quando uma escrita falha', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockGetTransactionSupport.mockResolvedValue(true);
      const session = {
        startTransaction: jest.fn(),
        commitTransaction: jest.fn(),
        abortTransaction: jest.fn(),
        endSession: jest.fn(),
      };
      mockStartSession.mockResolvedValue(session);
      batchDocs = [policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID })];
      mockFindOneAndUpdate.mockReturnValue({
        lean: async () => {
          throw new Error('escrita do alvo falhou');
        },
      });

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(500);

      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
      expect(session.endSession).toHaveBeenCalled();
    });

    /* ⚠️ SEM transação, uma falha DEPOIS dos deletes deixa políticas de billing
     * apagadas, e o 500 é o único sinal. Como a reversão é manual pelo audit log,
     * não auditar exatamente aí é o mesmo que não ter reversão. O que saiu é
     * APURADO por releitura, nunca estimado. */
    it('audita o que já foi apagado quando a escrita falha sem transação', async () => {
      mockUser = { _id: 'root', tenantId: null };
      batchDocs = [
        policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID }),
        policyDoc(OTHER_USER_POLICY_ID, { scope: 'user', userId: OTHER_USER_ID }),
      ];
      // O primeiro saiu; o segundo resistiu. A upsert do alvo então falha.
      survivors = [OTHER_USER_POLICY_ID];
      mockUserFind.mockReturnValue(
        leanOf([{ _id: OWN_USER_ID, email: 'saiu@empresa.com', tenantId: 'tnb' }]),
      );
      mockFindOneAndUpdate.mockReturnValue({
        lean: async () => {
          throw new Error('escrita do alvo falhou');
        },
      });

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID, OTHER_USER_POLICY_ID],
      }).expect(500);

      expect(mockRecordAdminAudit).toHaveBeenCalledTimes(1);
      const { metadata } = mockRecordAdminAudit.mock.calls[0][0];
      expect(metadata.outcome).toBe('failed');
      expect(metadata.error).toBe('escrita do alvo falhou');
      expect(metadata.deletedCount).toBe(1);
      expect(metadata.deletedPolicies).toHaveLength(1);
      expect(metadata.deletedPolicies[0]).toMatchObject({
        id: OWN_USER_POLICY_ID,
        email: 'saiu@empresa.com',
      });
    });

    /* Se a própria apuração falhar, o registro não pode ser perdido — e o erro
     * que chega ao cliente tem de ser o ORIGINAL, não o da apuração. */
    it('audita a falha mesmo quando a releitura de apuração também falha', async () => {
      mockUser = { _id: 'root', tenantId: null };
      batchDocs = [policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID })];
      mockFindOneAndUpdate.mockReturnValue({
        lean: async () => {
          throw new Error('escrita do alvo falhou');
        },
      });
      mockPolicyFind.mockImplementation((_filter, projection) => {
        if (projection === '_id') {
          throw new Error('banco fora do ar');
        }
        return leanOf(batchDocs);
      });

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(500);

      const { metadata } = mockRecordAdminAudit.mock.calls[0][0];
      expect(metadata.outcome).toBe('failed');
      expect(metadata.error).toBe('escrita do alvo falhou');
      expect(metadata.deletedPolicies).toEqual([]);
    });

    /* Com transação abortada nada saiu: a auditoria da falha não pode acusar
     * delete que não aconteceu. */
    it('audita deletedCount zero quando a transação foi abortada', async () => {
      mockUser = { _id: 'root', tenantId: null };
      mockGetTransactionSupport.mockResolvedValue(true);
      mockStartSession.mockResolvedValue({
        startTransaction: jest.fn(),
        commitTransaction: jest.fn(),
        abortTransaction: jest.fn(),
        endSession: jest.fn(),
      });
      batchDocs = [policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID })];
      // Rollback: o documento continua lá depois do abort.
      survivors = [OWN_USER_POLICY_ID];
      mockFindOneAndUpdate.mockReturnValue({
        lean: async () => {
          throw new Error('escrita do alvo falhou');
        },
      });

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(500);

      const { metadata } = mockRecordAdminAudit.mock.calls[0][0];
      expect(metadata.outcome).toBe('failed');
      expect(metadata.deletedCount).toBe(0);
      expect(metadata.deletedPolicies).toEqual([]);
    });
  });

  describe('auditoria', () => {
    /* A reversão desta ação é MANUAL, pelo audit log. Sem os valores antigos de
     * cada política apagada não existe caminho de volta — por isso o snapshot
     * restaurável é parte do contrato, não enfeite. */
    it('registra budget.override com o snapshot restaurável do que foi apagado', async () => {
      mockUser = { _id: 'admin-1', id: 'admin-1', name: 'Ana Admin', tenantId: 'tnb' };
      batchDocs = [
        {
          _id: OWN_USER_POLICY_ID,
          scope: 'user',
          userId: OWN_USER_ID,
          tenantId: null,
          groupId: null,
          monthlyLimitUsd: 2,
          unlimited: true,
          warnThresholdPct: 90,
          timezone: 'America/Sao_Paulo',
          enabled: true,
        },
      ];
      mockUserFind.mockReturnValue(
        leanOf([{ _id: OWN_USER_ID, email: 'dentro@tnb.com', tenantId: 'tnb' }]),
      );

      await apply({
        target: { scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(200);

      expect(mockRecordAdminAudit).toHaveBeenCalledTimes(1);
      const entry = mockRecordAdminAudit.mock.calls[0][0];
      expect(entry).toMatchObject({
        action: 'budget.override',
        actorId: 'admin-1',
        actorName: 'Ana Admin',
        targetPrincipalType: 'tenant',
        targetPrincipalId: 'tnb',
        tenantId: 'tnb',
      });
      expect(entry.metadata).toMatchObject({
        requestedCount: 1,
        deletedCount: 1,
        skippedCount: 0,
        failedCount: 0,
        detailTruncated: false,
      });
      expect(entry.metadata.appliedPolicy.monthlyLimitUsd).toBe(4);
      /* Tudo que a reversão manual precisa, incluindo a concessão de uso
       * ilimitado que estava sendo revogada. */
      expect(entry.metadata.deletedPolicies).toEqual([
        {
          id: OWN_USER_POLICY_ID,
          scope: 'user',
          tenantId: null,
          userId: OWN_USER_ID,
          groupId: null,
          email: 'dentro@tnb.com',
          monthlyLimitUsd: 2,
          unlimited: true,
          warnThresholdPct: 90,
          timezone: 'America/Sao_Paulo',
          enabled: true,
        },
      ]);
    });

    /* O tally por motivo é o que responde, depois, "o cliente mandou ids fora do
     * alcance?". Contagem total não distingue um id inválido digitado de uma
     * lista cheia de documentos de outra empresa. */
    it('registra o tally de skipped por motivo', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };
      batchDocs = [
        policyDoc(OTHER_USER_POLICY_ID, { scope: 'user', userId: OTHER_USER_ID }),
        policyDoc(TENANT_POLICY_ID, { scope: 'tenant', tenantId: 'tnb' }),
      ];
      mockUserFind.mockReturnValue(leanOf([{ _id: OTHER_USER_ID, tenantId: 'tna' }]));

      await apply({
        target: { scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 4 },
        deletePolicyIds: [OTHER_USER_POLICY_ID, TENANT_POLICY_ID, 'abcdefghijkl'],
      }).expect(200);

      const { metadata } = mockRecordAdminAudit.mock.calls[0][0];
      expect(metadata.skippedCount).toBe(3);
      expect(metadata.skippedByReason).toEqual({
        'invalid-id': 1,
        'tenant-mismatch': 1,
        'scope-not-more-specific': 1,
      });
    });

    it('não registra nada quando a requisição é recusada antes de escrever', async () => {
      mockUser = { _id: 'admin-1', tenantId: 'tnb' };

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(403);

      expect(mockRecordAdminAudit).not.toHaveBeenCalled();
    });

    it('não inclui em deletedPolicies o documento que resistiu ao deleteMany', async () => {
      mockUser = { _id: 'root', tenantId: null };
      batchDocs = [
        policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID }),
        policyDoc(OTHER_USER_POLICY_ID, { scope: 'user', userId: OTHER_USER_ID }),
      ];
      survivors = [OTHER_USER_POLICY_ID];

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID, OTHER_USER_POLICY_ID],
      }).expect(200);

      const { deletedPolicies } = mockRecordAdminAudit.mock.calls[0][0].metadata;
      expect(deletedPolicies.map((p) => p.id)).toEqual([OWN_USER_POLICY_ID]);
    });

    /* ⚠️ REGRESSÃO ENCONTRADA NO SECURITY-REVIEW.
     *
     * O alvo GLOBAL retornava de `resolveOverrideReach` antes da leitura dos
     * usuários, então `emailByUserId` chegava vazio e o snapshot saía com
     * `email` undefined — justamente no override de MAIOR alcance (milhares de
     * políticas, de todas as empresas, de uma vez), que é o que mais precisa de
     * um audit log autossuficiente, já que a reversão é manual por ele.
     *
     * Nenhum teste cobria este caminho: o único que inspecionava o snapshot
     * usava alvo `tenant`, e o único com alvo `global` testava só o 403 do ator
     * fixado. Voltar o early-return para antes da leitura de usuários deixa este
     * teste VERMELHO.
     */
    it('registra o e-mail no snapshot TAMBÉM no override global', async () => {
      mockUser = { _id: 'root', id: 'root', name: 'Root', tenantId: null };
      batchDocs = [
        {
          _id: OWN_USER_POLICY_ID,
          scope: 'user',
          userId: OWN_USER_ID,
          tenantId: null,
          groupId: null,
          monthlyLimitUsd: 2,
          unlimited: false,
          warnThresholdPct: 80,
          timezone: 'America/Sao_Paulo',
          enabled: true,
        },
      ];
      mockUserFind.mockReturnValue(
        leanOf([{ _id: OWN_USER_ID, email: 'pessoa@empresa.com', tenantId: 'tnb' }]),
      );

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [OWN_USER_POLICY_ID],
      }).expect(200);

      const { deletedPolicies } = mockRecordAdminAudit.mock.calls[0][0].metadata;
      expect(deletedPolicies).toHaveLength(1);
      expect(deletedPolicies[0].email).toBe('pessoa@empresa.com');
      expect(deletedPolicies[0]).toMatchObject({
        id: OWN_USER_POLICY_ID,
        scope: 'user',
        userId: OWN_USER_ID,
        monthlyLimitUsd: 2,
      });
    });

    /* O lote global mistura os três níveis. Só as políticas de USUÁRIO têm
     * e-mail a registrar; empresa e grupo se identificam pelo próprio id, e a
     * ausência de `email` neles não pode ser confundida com o bug acima. */
    it('registra os três níveis no snapshot de um override global', async () => {
      mockUser = { _id: 'root', tenantId: null };
      batchDocs = [
        policyDoc(TENANT_POLICY_ID, { scope: 'tenant', tenantId: 'tnb', monthlyLimitUsd: 500 }),
        policyDoc(OWN_GROUP_POLICY_ID, { scope: 'group', groupId: OWN_GROUP_ID }),
        policyDoc(OWN_USER_POLICY_ID, { scope: 'user', userId: OWN_USER_ID }),
      ];
      mockUserFind.mockReturnValue(
        leanOf([{ _id: OWN_USER_ID, email: 'pessoa@empresa.com', tenantId: 'tnb' }]),
      );

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: [TENANT_POLICY_ID, OWN_GROUP_POLICY_ID, OWN_USER_POLICY_ID],
      }).expect(200);

      const { deletedPolicies } = mockRecordAdminAudit.mock.calls[0][0].metadata;
      const byId = new Map(deletedPolicies.map((p) => [p.id, p]));
      expect(byId.get(TENANT_POLICY_ID)).toMatchObject({ scope: 'tenant', tenantId: 'tnb' });
      expect(byId.get(TENANT_POLICY_ID).email).toBeUndefined();
      expect(byId.get(OWN_GROUP_POLICY_ID)).toMatchObject({
        scope: 'group',
        groupId: OWN_GROUP_ID,
      });
      expect(byId.get(OWN_USER_POLICY_ID).email).toBe('pessoa@empresa.com');
    });

    /* O detalhe da auditoria tem de cobrir TODO documento que a rota aceita
     * apagar: um teto menor que o de ids abriria um buraco silencioso no único
     * caminho de reversão. */
    it('não trunca o detalhe no lote máximo aceito pela rota', async () => {
      mockUser = { _id: 'root', tenantId: null };
      const ids = Array.from(
        { length: 6000 },
        (_unused, i) => `7750a1b2c3d4e5f6${String(i).padStart(8, '0')}`,
      );
      batchDocs = ids.map((id, i) => policyDoc(id, { scope: 'user', userId: `user-${i}` }));

      await apply({
        target: { scope: 'global', monthlyLimitUsd: 4 },
        deletePolicyIds: ids,
      }).expect(200);

      const { metadata } = mockRecordAdminAudit.mock.calls[0][0];
      expect(metadata.detailTruncated).toBe(false);
      expect(metadata.deletedPolicies).toHaveLength(6000);
    });
  });
});

describe('GET /usage?groupId= — preview de override em group', () => {
  beforeEach(() => {
    resetUsageMocks();
    mockGroupFindOne.mockReturnValue(leanOf(null));
  });

  const usageOf = (query) => request(makeApp()).get(`/api/admin/budget/usage${query}`);

  it('filtra aos membros ATUAIS do grupo', async () => {
    mockGroupFindOne.mockReturnValue(
      leanOf({ _id: OWN_GROUP_ID, tenantId: null, memberIds: ['u1', 'entra-3'] }),
    );
    mockUserFind.mockReturnValue(
      leanOf([
        { _id: 'u1', email: 'membro@empresa.com', tenantId: null },
        { _id: 'u2', email: 'fora@empresa.com', tenantId: null },
        { _id: 'u3', email: 'scim@empresa.com', tenantId: null, idOnTheSource: 'entra-3' },
      ]),
    );

    const res = await usageOf(`?groupId=${OWN_GROUP_ID}`).expect(200);

    /* u1 por `_id`, u3 por `idOnTheSource` (a chave real de `memberIds`); u2
     * não é membro. */
    expect(res.body.usage.map((u) => u.email).sort()).toEqual([
      'membro@empresa.com',
      'scim@empresa.com',
    ]);
  });

  it('recusa groupId malformado antes de qualquer leitura', async () => {
    await usageOf('?groupId=abcdefghijkl').expect(400);
    expect(mockUserFind).not.toHaveBeenCalled();
  });

  /* Mesmo 404 de "não existe": um ator fixado não pode nem descobrir que o
   * grupo de outra empresa existe. */
  it('devolve 404 para grupo de outra empresa', async () => {
    mockUser = { tenantId: 'tnb' };
    mockGroupFindOne.mockReturnValue(leanOf({ _id: OTHER_GROUP_ID, tenantId: 'tna' }));

    await usageOf(`?groupId=${OTHER_GROUP_ID}`).expect(404);
    expect(mockUserFind).not.toHaveBeenCalled();
  });

  /* O filtro por grupo ESTREITA; nunca alarga. Um membro de outra empresa no
   * `memberIds` continua invisível para o ator fixado. */
  it('não alarga o escopo do ator fixado', async () => {
    mockUser = { tenantId: 'tnb' };
    mockGroupFindOne.mockReturnValue(
      leanOf({ _id: OWN_GROUP_ID, tenantId: 'tnb', memberIds: ['u1', 'u9'] }),
    );
    mockUserFind.mockReturnValue(
      leanOf([
        { _id: 'u1', email: 'dentro@tnb.com', tenantId: 'tnb' },
        { _id: 'u9', email: 'fora@tna.com', tenantId: 'tna' },
      ]),
    );

    const res = await usageOf(`?groupId=${OWN_GROUP_ID}`).expect(200);
    expect(res.body.usage.map((u) => u.email)).toEqual(['dentro@tnb.com']);
  });

  it('sem groupId, o comportamento de hoje não muda', async () => {
    mockUserFind.mockReturnValue(
      leanOf([{ _id: 'u1', email: 'qualquer@empresa.com', tenantId: null }]),
    );

    const res = await usageOf('').expect(200);
    expect(res.body.usage).toHaveLength(1);
    expect(mockGroupFindOne).not.toHaveBeenCalled();
  });
});

/* ─────────────── GET /policies — visibilidade de user/group por empresa ───────────────
 *
 * Políticas de USUÁRIO e de GRUPO têm `tenantId: null` (o tenant mora no
 * `userId`/`groupId`), então o filtro por `tenantId` sozinho as descartava todas
 * e um admin de empresa recebia só a global + a da própria empresa. Sem o `_id`
 * dessas políticas, o preview do override em massa nasce vazio para ele.
 *
 * A propriedade a proteger tem DOIS lados: o admin de empresa passa a ver as
 * políticas da PRÓPRIA empresa, e continua sem ver as de outra.
 */
describe('GET /policies — políticas de usuário e grupo dentro do escopo do ator', () => {
  beforeEach(() => {
    resetUsageMocks();
    mockUserFindOne.mockReset().mockReturnValue(leanOf(null));
    mockGroupFindOne.mockReset().mockReturnValue(leanOf(null));
  });

  const listPolicies = () => request(makeApp()).get('/api/admin/budget/policies');

  it('admin global recebe tudo, sem leitura extra de usuário ou grupo', async () => {
    mockUser = { tenantId: null };
    mockPolicyFind.mockReturnValue(
      leanOf([
        { _id: GLOBAL_POLICY_ID, scope: 'global', tenantId: null },
        { _id: OWN_USER_POLICY_ID, scope: 'user', userId: OWN_USER_ID, tenantId: null },
      ]),
    );

    const res = await listPolicies().expect(200);

    expect(res.body.policies.map((p) => p._id)).toEqual([GLOBAL_POLICY_ID, OWN_USER_POLICY_ID]);
    expect(mockUserFind).not.toHaveBeenCalled();
  });

  it('admin de empresa vê a política individual de quem é da própria empresa', async () => {
    mockUser = { tenantId: 'tnb' };
    mockPolicyFind.mockReturnValue(
      leanOf([
        { _id: GLOBAL_POLICY_ID, scope: 'global', tenantId: null },
        { _id: TENANT_POLICY_ID, scope: 'tenant', tenantId: 'tnb' },
        { _id: OWN_USER_POLICY_ID, scope: 'user', userId: OWN_USER_ID, tenantId: null },
      ]),
    );
    mockUserFind.mockReturnValue(leanOf([{ _id: OWN_USER_ID, tenantId: 'tnb' }]));

    const res = await listPolicies().expect(200);

    expect(res.body.policies.map((p) => p._id).sort()).toEqual(
      [GLOBAL_POLICY_ID, TENANT_POLICY_ID, OWN_USER_POLICY_ID].sort(),
    );
  });

  /* ⚠️ O lado negativo da mesma propriedade: alargar a visibilidade não pode
   * atravessar empresa. */
  it('admin de empresa NÃO vê a política individual de outra empresa', async () => {
    mockUser = { tenantId: 'tnb' };
    mockPolicyFind.mockReturnValue(
      leanOf([
        { _id: OWN_USER_POLICY_ID, scope: 'user', userId: OWN_USER_ID, tenantId: null },
        { _id: OTHER_USER_POLICY_ID, scope: 'user', userId: OTHER_USER_ID, tenantId: null },
      ]),
    );
    mockUserFind.mockReturnValue(
      leanOf([
        { _id: OWN_USER_ID, tenantId: 'tnb' },
        { _id: OTHER_USER_ID, tenantId: 'tna' },
      ]),
    );

    const res = await listPolicies().expect(200);

    expect(res.body.policies.map((p) => p._id)).toEqual([OWN_USER_POLICY_ID]);
  });

  it('admin de empresa vê a política do grupo da própria empresa e não a de outra', async () => {
    mockUser = { tenantId: 'tnb' };
    mockPolicyFind.mockReturnValue(
      leanOf([
        { _id: OWN_GROUP_POLICY_ID, scope: 'group', groupId: OWN_GROUP_ID, tenantId: null },
        { _id: OTHER_GROUP_POLICY_ID, scope: 'group', groupId: OTHER_GROUP_ID, tenantId: null },
      ]),
    );
    mockGroupFind.mockReturnValue(
      leanOf([
        { _id: OWN_GROUP_ID, tenantId: 'tnb' },
        { _id: OTHER_GROUP_ID, tenantId: 'tna' },
      ]),
    );

    const res = await listPolicies().expect(200);

    expect(res.body.policies.map((p) => p._id)).toEqual([OWN_GROUP_POLICY_ID]);
  });

  /* Duplicata seria pior que ausência: o mesmo `_id` em duas linhas conta duas
   * vezes no resumo da seleção e duplica chave de lista. Um documento legado de
   * usuário com `tenantId` gravado casaria no filtro base E no caminho de
   * usuário. */
  it('não devolve a mesma política duas vezes', async () => {
    mockUser = { tenantId: 'tnb' };
    mockPolicyFind.mockReturnValue(
      leanOf([
        // Legado: política de usuário COM tenantId gravado (hoje o write grava null).
        { _id: OWN_USER_POLICY_ID, scope: 'user', userId: OWN_USER_ID, tenantId: 'tnb' },
      ]),
    );
    mockUserFind.mockReturnValue(leanOf([{ _id: OWN_USER_ID, tenantId: 'tnb' }]));

    const res = await listPolicies().expect(200);

    expect(res.body.policies).toHaveLength(1);
    expect(res.body.policies[0]._id).toBe(OWN_USER_POLICY_ID);
  });

  /* Usuário sem empresa resolvida não é de todo mundo — é de ninguém. Mesmo
   * fail-closed do resto do arquivo. */
  it('admin de empresa não vê política de usuário sem empresa resolvida', async () => {
    mockUser = { tenantId: 'tnb' };
    mockPolicyFind.mockReturnValue(
      leanOf([{ _id: OWN_USER_POLICY_ID, scope: 'user', userId: OWN_USER_ID, tenantId: null }]),
    );
    mockUserFind.mockReturnValue(leanOf([{ _id: OWN_USER_ID }]));

    const res = await listPolicies().expect(200);

    expect(res.body.policies).toEqual([]);
  });
});
