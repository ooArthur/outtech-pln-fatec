/**
 * Análises por empresa — ponta a ponta, com modelos REAIS.
 *
 * ⚠️ Por que este arquivo existe, e o que os outros NÃO provam:
 * `analytics.test.js` mocka `mongoose` e `~/db/models`, então o plugin
 * `applyTenantIsolation` NUNCA roda lá. Foi exatamente por isso que passou
 * despercebido, até a revisão de segurança apontar, que o plugin injeta
 * `tenantId` cru no `pre('aggregate')` e o ANDa com o filtro novo — anulando a
 * correção justamente para o admin PRESO a uma empresa. Um teste que mocka o
 * modelo não consegue ver isso: ele afirma o filtro pedido, não o número que sai.
 *
 * Aqui o Mongo é real (memória), os modelos são os reais (`createModels`), o
 * plugin de isolamento está ligado, e o contexto ALS é montado como em produção.
 * As asserções são sobre o NÚMERO NA RESPOSTA — o efeito no consumidor.
 *
 * Critério de aceite: tem que ficar VERMELHO se `runScoped` parar de escapar do
 * contexto, se o degrau da transação órfã sair, ou se a quebra por empresa voltar
 * a jogar gasto sem carimbo no balde `__none__`.
 */

process.env.ANALYTICS_TIMEZONE = 'UTC';

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { tenantStorage } = require('@librechat/data-schemas');

const EMPRESA_A = 'empresa-a';
const EMPRESA_B = 'empresa-b';
const NO_TENANT = '__none__';
const CREDITS_PER_USD = 1_000_000;

let mockUser = { id: 'admin-global' };

/** Espelha produção: ator com empresa roda dentro do contexto ALS. */
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    const { tenantId } = req.user ?? {};
    if (!tenantId) {
      next();
      return;
    }
    require('@librechat/data-schemas').tenantStorage.run({ tenantId }, () => next());
  },
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(async () => ({})),
}));

let mongod;

/** Ids fixos para as asserções ficarem legíveis. */
const ids = {
  stampedA: new mongoose.Types.ObjectId(),
  domainA: new mongoose.Types.ObjectId(),
  groupA: new mongoose.Types.ObjectId(),
  stampedB: new mongoose.Types.ObjectId(),
  semEmpresa: new mongoose.Types.ObjectId(),
  /** Dono que não existe mais: a transação dele é órfã. */
  apagado: new mongoose.Types.ObjectId(),
};

const app = () => {
  const router = require('../analytics');
  const instance = express();
  instance.use('/api/admin/analytics', router);
  return instance;
};

/**
 * Semeia pela coleção, não pelo modelo: os hooks de escrita do plugin carimbam
 * `tenantId` a partir do contexto, e aqui o ponto é controlar exatamente quais
 * documentos têm carimbo e quais não têm.
 */
const insert = (name, docs) => mongoose.connection.collection(name).insertMany(docs);

const tx = ({ user, tenantId, tokens, usd }) => ({
  user,
  tokenType: 'prompt',
  model: 'claude-sonnet',
  rawAmount: -tokens,
  tokenValue: -usd * CREDITS_PER_USD,
  ...(tenantId === undefined ? {} : { tenantId }),
  createdAt: new Date(),
  updatedAt: new Date(),
});

beforeAll(async () => {
  process.env.TENANT_DOMAIN_MAP = JSON.stringify({
    'empresa-a.test': EMPRESA_A,
    'empresa-b.test': EMPRESA_B,
  });
  process.env.TENANT_GROUP_MAP = JSON.stringify({ All_Users_A: EMPRESA_A });

  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  require('~/db/models');

  await insert('users', [
    // Empresa carimbada no documento.
    { _id: ids.stampedA, email: 'ana@outro.test', name: 'Ana', tenantId: EMPRESA_A },
    // Sem carimbo: só o domínio do e-mail diz a empresa.
    { _id: ids.domainA, email: 'bruno@empresa-a.test', name: 'Bruno', tenantId: null },
    // Sem carimbo e domínio não mapeado: só o grupo diz a empresa (SCIM).
    {
      _id: ids.groupA,
      email: 'carla@nao-mapeado.test',
      name: 'Carla',
      tenantId: null,
      idOnTheSource: 'entra-carla',
    },
    { _id: ids.stampedB, email: 'dora@outro.test', name: 'Dora', tenantId: EMPRESA_B },
    // Não resolve para empresa nenhuma.
    { _id: ids.semEmpresa, email: 'zed@nao-mapeado.test', name: 'Zed', tenantId: null },
  ]);

  await insert('groups', [{ name: 'All_Users_A', memberIds: ['entra-carla'] }]);

  await insert('transactions', [
    tx({ user: ids.stampedA, tenantId: EMPRESA_A, tokens: 100, usd: 1 }),
    tx({ user: ids.domainA, tenantId: null, tokens: 200, usd: 2 }),
    tx({ user: ids.groupA, tokens: 300, usd: 3 }), // campo tenantId AUSENTE
    tx({ user: ids.stampedB, tenantId: EMPRESA_B, tokens: 400, usd: 4 }),
    // Órfã: dono apagado, carimbo é a única evidência de quem gastou.
    tx({ user: ids.apagado, tenantId: EMPRESA_A, tokens: 500, usd: 5 }),
    tx({ user: ids.semEmpresa, tenantId: null, tokens: 600, usd: 6 }),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
  delete process.env.TENANT_DOMAIN_MAP;
  delete process.env.TENANT_GROUP_MAP;
});

beforeEach(() => {
  mockUser = { id: 'admin-global' };
});

const overview = (query = '') => request(app()).get(`/api/admin/analytics/overview${query}`);
const spend = (query = '') => request(app()).get(`/api/admin/analytics/spend-timeline${query}`);

/* Totais esperados, derivados da semente acima:
 *   empresa-a → 100 (carimbado) + 200 (domínio) + 300 (grupo) + 500 (órfã) = 1100 tokens, US$ 11
 *   empresa-b → 400 tokens, US$ 4
 *   __none__  → 600 tokens, US$ 6
 *   global    → 2100 tokens, US$ 21
 */
const TOKENS_A = 1100;
const USD_A = 11;
const TOKENS_GLOBAL = 2100;
const USD_GLOBAL = 21;

describe('custo por empresa com modelos reais e plugin de isolamento ligado', () => {
  it('admin global com ?tenantId= soma carimbado + domínio + grupo + órfã', async () => {
    const res = await overview(`?tenantId=${EMPRESA_A}`).expect(200);

    expect(res.body.totalPromptTokens).toBe(TOKENS_A);
    // Pessoas contam só quem existe: a órfã entra no custo, não no headcount.
    expect(res.body.totalUsers).toBe(3);
    expect(res.body.activeUsersInPeriod).toBe(3);
  });

  it('admin PRESO à empresa vê os mesmos números do admin global', async () => {
    /* O caso que a revisão pegou. Dentro do contexto ALS, sem a escapada de
     * `runScoped`, o plugin ANDaria `tenantId: empresa-a` na agregação e o
     * resultado cairia para 100 tokens (só o carimbado) — a correção não teria
     * efeito nenhum justamente para quem mais sofre a subcontagem. */
    mockUser = { id: 'admin-empresa-a', tenantId: EMPRESA_A };

    const res = await overview().expect(200);

    expect(res.body.totalPromptTokens).toBe(TOKENS_A);
    expect(res.body.totalUsers).toBe(3);
  });

  it('gasto da empresa em dólar fecha com a soma das transações dela', async () => {
    const res = await spend(`?tenantId=${EMPRESA_A}`).expect(200);

    expect(res.body.currency).toBe('USD');
    expect(res.body.totalCost).toBeCloseTo(USD_A, 6);
  });

  it('SEGURANÇA: ator preso em A com ?tenantId=B continua vendo A', async () => {
    mockUser = { id: 'admin-empresa-a', tenantId: EMPRESA_A };

    const res = await overview(`?tenantId=${EMPRESA_B}`).expect(200);

    expect(res.body.totalPromptTokens).toBe(TOKENS_A);
    expect(res.body.totalUsers).toBe(3);
  });

  it('empresa sem ninguém resolvido não puxa gasto de outra', async () => {
    const res = await overview('?tenantId=empresa-inexistente').expect(200);

    expect(res.body.totalPromptTokens).toBe(0);
    expect(res.body.totalUsers).toBe(0);
  });
});

describe('visão padrão do admin global — a quebra por empresa fecha com a fatura', () => {
  it('atribui gasto sem carimbo à empresa do dono, e a soma bate com o total', async () => {
    const res = await overview().expect(200);

    const byTenant = Object.fromEntries(
      res.body.byTenant.map((row) => [row.tenantId, row.totalPromptTokens]),
    );
    expect(byTenant[EMPRESA_A]).toBe(TOKENS_A);
    expect(byTenant[EMPRESA_B]).toBe(400);
    // Só quem não resolve para empresa nenhuma fica na sentinela.
    expect(byTenant[NO_TENANT]).toBe(600);

    const soma = res.body.byTenant.reduce((acc, row) => acc + row.totalPromptTokens, 0);
    expect(soma).toBe(TOKENS_GLOBAL);
    expect(res.body.totalPromptTokens).toBe(TOKENS_GLOBAL);
  });

  it('a empresa mostra o MESMO número na visão padrão e na filtrada', async () => {
    /* Era a discrepância que originou este trabalho: a tela de Usuários e a de
     * Análises davam números diferentes para a mesma empresa. */
    const padrao = await overview().expect(200);
    const filtrada = await overview(`?tenantId=${EMPRESA_A}`).expect(200);

    const naPadrao = padrao.body.byTenant.find((row) => row.tenantId === EMPRESA_A);
    expect(naPadrao.totalPromptTokens).toBe(filtrada.body.totalPromptTokens);
  });

  it('gasto: soma das empresas igual ao total do endpoint', async () => {
    const res = await spend().expect(200);

    const soma = res.body.byTenant.reduce((acc, row) => acc + row.totalCost, 0);
    expect(soma).toBeCloseTo(res.body.totalCost, 6);
    expect(res.body.totalCost).toBeCloseTo(USD_GLOBAL, 6);

    const porEmpresa = Object.fromEntries(
      res.body.byTenant.map((row) => [row.tenantId, row.totalCost]),
    );
    expect(porEmpresa[EMPRESA_A]).toBeCloseTo(USD_A, 6);
    expect(porEmpresa[NO_TENANT]).toBeCloseTo(6, 6);
  });

  it('gasto da empresa é o mesmo na visão padrão e na filtrada', async () => {
    const padrao = await spend().expect(200);
    const filtrada = await spend(`?tenantId=${EMPRESA_A}`).expect(200);

    const naPadrao = padrao.body.byTenant.find((row) => row.tenantId === EMPRESA_A);
    expect(naPadrao.totalCost).toBeCloseTo(filtrada.body.totalCost, 6);
  });

  it('ator preso a uma empresa não recebe quebra por empresa', async () => {
    mockUser = { id: 'admin-empresa-a', tenantId: EMPRESA_A };

    const res = await overview().expect(200);

    expect(res.body).not.toHaveProperty('byTenant');
  });
});

describe('tabela por usuário e séries', () => {
  it('/users lista quem o campo cru perdia, com o gasto certo', async () => {
    const res = await request(app())
      .get(`/api/admin/analytics/users?tenantId=${EMPRESA_A}`)
      .expect(200);

    const porNome = Object.fromEntries(res.body.users.map((u) => [u.name, u]));
    expect(Object.keys(porNome).sort()).toEqual(['Ana', 'Bruno', 'Carla']);
    expect(porNome.Bruno.promptTokens).toBe(200);
    expect(porNome.Carla.promptTokens).toBe(300);
    // Insumo da cascata não vaza na resposta.
    expect(res.body.users[0]).not.toHaveProperty('idOnTheSource');
  });

  it('/timeline soma a janela da empresa, incluindo a órfã', async () => {
    const res = await request(app())
      .get(`/api/admin/analytics/timeline?tenantId=${EMPRESA_A}`)
      .expect(200);

    const total = res.body.timeline.reduce((acc, bucket) => acc + bucket.prompt, 0);
    expect(total).toBe(TOKENS_A);
  });

  it('drill-down por usuário dentro da empresa mostra só aquela pessoa', async () => {
    const res = await overview(`?tenantId=${EMPRESA_A}&userId=${ids.domainA}`).expect(200);

    expect(res.body.totalPromptTokens).toBe(200);
  });

  it('drill-down de usuário de OUTRA empresa não escapa do escopo', async () => {
    const res = await overview(`?tenantId=${EMPRESA_A}&userId=${ids.stampedB}`).expect(200);

    expect(res.body.totalPromptTokens).toBe(0);
  });
});

describe('contexto de isolamento', () => {
  it('a leitura dos sem-empresa acontece fora do contexto do ator', async () => {
    /* Prova indireta mas pelo efeito: dentro do contexto de `empresa-a` o plugin
     * injetaria `tenantId: empresa-a` sobre `{ tenantId: null }` — filtro
     * contraditório, zero resultados, e Bruno/Carla desapareceriam da contagem. */
    mockUser = { id: 'admin-empresa-a', tenantId: EMPRESA_A };

    const res = await overview().expect(200);

    expect(res.body.totalUsers).toBe(3);
    expect(tenantStorage.getStore()).toBeUndefined();
  });
});
