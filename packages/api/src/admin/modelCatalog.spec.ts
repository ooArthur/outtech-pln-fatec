/**
 * C-D5 — inventário cru de modelos, por empresa dona.
 *
 * A rota existe para quebrar um ciclo: a tela Modelos → Exibição oferecia como opções o
 * próprio `modelSpecs`, isto é, as escolhas já feitas. Modelo tirado da lista saía também
 * das opções e não havia como recolocá-lo pela tela — foi assim que seis modelos ficaram
 * escondidos de todos em três empresas.
 *
 * Então o que estes testes protegem não é "a rota responde", é: ela devolve o que EXISTE,
 * e não o recorte do que alguém pode ver.
 */
import type { AdminModelCatalogDeps } from './modelCatalog';
import { createAdminModelCatalogHandlers, agruparPorDono } from './modelCatalog';

function res() {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  return { res: { status, json } as never, status, json };
}

function req(user: Record<string, unknown> | null) {
  return { user, params: {}, query: {}, body: {} } as never;
}

const GLOBAL_RAIZ = { id: 'u1', role: 'ADMIN' };
const GLOBAL_PROMOVIDO = { id: 'u2', role: 'ADMIN', tenantId: 'tnb', crossTenantRead: true };
const ADMIN_SBT = { id: 'u3', role: 'ADMIN', tenantId: 'tnb' };

/** Catálogo do deploy: o que o chat pode publicar. */
const APP_CONFIG = {
  endpoints: {
    custom: [
      {
        name: 'Acme',
        models: { default: ['tnb-claude-sonnet-5', 'holding-gpt-5.6-sol', 'embed-titan-v2'] },
      },
    ],
  },
} as never;

const SNAPSHOT = {
  names: ['tnb-claude-sonnet-5', 'holding-gpt-5.6-sol', 'embed-titan-v2', 'tnc-novo'],
  pricing: {},
  owners: {
    'tnb-claude-sonnet-5': 'tnb',
    'holding-gpt-5.6-sol': 'tna',
    'tnc-novo': 'tnc',
  },
};

function deps(over: Partial<AdminModelCatalogDeps> = {}): AdminModelCatalogDeps {
  return {
    getAppConfig: jest.fn().mockResolvedValue(APP_CONFIG),
    fetchCatalogSnapshot: jest.fn().mockResolvedValue(SNAPSHOT),
    ...over,
  };
}

describe('autorização', () => {
  it('sem sessão ⇒ 401', async () => {
    const h = createAdminModelCatalogHandlers(deps());
    const { res: r, status } = res();

    await h.getModelCatalog(req(null), r);

    expect(status).toHaveBeenCalledWith(401);
  });

  /* O inventário atravessa empresas: quem administra uma não tem por que ler o parque
   * das outras. */
  it('admin de empresa ⇒ 403, e nada é lido', async () => {
    const d = deps();
    const h = createAdminModelCatalogHandlers(d);
    const { res: r, status } = res();

    await h.getModelCatalog(req(ADMIN_SBT), r);

    expect(status).toHaveBeenCalledWith(403);
    expect(d.getAppConfig).not.toHaveBeenCalled();
    expect(d.fetchCatalogSnapshot).not.toHaveBeenCalled();
  });

  /* O promovido é admin global. Barrá-lo aqui repetiria o bug que a Parte A já corrigiu
   * em outro lugar: ele perde a área que deveria administrar. */
  it('admin global promovido passa', async () => {
    const h = createAdminModelCatalogHandlers(deps());
    const { res: r, status } = res();

    await h.getModelCatalog(req(GLOBAL_PROMOVIDO), r);

    expect(status).toHaveBeenCalledWith(200);
  });
});

describe('leitura do catálogo', () => {
  /* `baseOnly` é o ponto: a config MESCLADA já traz o recorte por empresa, e ler ela
   * reintroduziria o ciclo que esta rota existe para contornar. */
  it('lê a config BASE, não a mesclada', async () => {
    const d = deps();
    const h = createAdminModelCatalogHandlers(d);
    const { res: r } = res();

    await h.getModelCatalog(req(GLOBAL_RAIZ), r);

    expect(d.getAppConfig).toHaveBeenCalledWith({ baseOnly: true });
  });

  it('agrupa por dono, empresas em ordem e sem dono no fim', async () => {
    const h = createAdminModelCatalogHandlers(deps());
    const { res: r, json } = res();

    await h.getModelCatalog(req(GLOBAL_RAIZ), r);

    const { groups } = json.mock.calls[0][0];
    expect(groups.map((g: { tenantId: string | null }) => g.tenantId)).toEqual([
      'tna',
      'tnb',
      'tnc',
      null,
    ]);
  });

  /* Modelo no YAML e fora da LiteLLM é config quebrada; na LiteLLM e fora do YAML existe
   * mas não é publicável. Esconder qualquer um dos dois é como o parque chegou ao estado
   * que motivou o plano. */
  it('marca published e live separadamente', async () => {
    const h = createAdminModelCatalogHandlers(
      deps({
        getAppConfig: jest.fn().mockResolvedValue({
          endpoints: { custom: [{ name: 'Acme', models: { default: ['so-no-yaml'] } }] },
        } as never),
        fetchCatalogSnapshot: jest
          .fn()
          .mockResolvedValue({ names: ['so-na-litellm'], pricing: {}, owners: {} }),
      }),
    );
    const { res: r, json } = res();

    await h.getModelCatalog(req(GLOBAL_RAIZ), r);

    const modelos = json.mock.calls[0][0].groups[0].models;
    expect(modelos).toEqual([
      { name: 'so-na-litellm', published: false, live: true, endpoint: null },
      { name: 'so-no-yaml', published: true, live: false, endpoint: 'Acme' },
    ]);
  });

  /* "Não sei" e "não tem dono" são respostas diferentes. Sem a distinção, a tela mostraria
   * tudo como sem dono e alguém investigaria uma semente que não falhou. */
  it('LiteLLM fora ⇒ ownershipKnown false, e o catálogo do YAML ainda vem', async () => {
    const h = createAdminModelCatalogHandlers(
      deps({ fetchCatalogSnapshot: jest.fn().mockResolvedValue(null) }),
    );
    const { res: r, json, status } = res();

    await h.getModelCatalog(req(GLOBAL_RAIZ), r);

    const corpo = json.mock.calls[0][0];
    expect(status).toHaveBeenCalledWith(200);
    expect(corpo.ownershipKnown).toBe(false);
    expect(corpo.groups).toEqual([
      {
        tenantId: null,
        models: [
          { name: 'embed-titan-v2', published: true, live: false, endpoint: 'Acme' },
          { name: 'holding-gpt-5.6-sol', published: true, live: false, endpoint: 'Acme' },
          { name: 'tnb-claude-sonnet-5', published: true, live: false, endpoint: 'Acme' },
        ],
      },
    ]);
  });

  it('com a LiteLLM respondendo, ownershipKnown é true', async () => {
    const h = createAdminModelCatalogHandlers(deps());
    const { res: r, json } = res();

    await h.getModelCatalog(req(GLOBAL_RAIZ), r);

    expect(json.mock.calls[0][0].ownershipKnown).toBe(true);
  });

  it('erro na leitura ⇒ 500, sem vazar detalhe', async () => {
    const h = createAdminModelCatalogHandlers(
      deps({ getAppConfig: jest.fn().mockRejectedValue(new Error('mongo fora')) }),
    );
    const { res: r, json, status } = res();

    await h.getModelCatalog(req(GLOBAL_RAIZ), r);

    expect(status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('mongo fora');
  });

  it('YAML sem endpoints.custom não estoura', async () => {
    const h = createAdminModelCatalogHandlers(
      deps({ getAppConfig: jest.fn().mockResolvedValue({} as never) }),
    );
    const { res: r, status, json } = res();

    await h.getModelCatalog(req(GLOBAL_RAIZ), r);

    expect(status).toHaveBeenCalledWith(200);
    expect(json.mock.calls[0][0].groups.length).toBeGreaterThan(0);
  });

  /* `modelItemSchema` aceita string ou objeto com `name`. O values do Acme usa string,
   * mas um upgrade de schema não pode esvaziar a tela sem erro nenhum. */
  it('aceita entrada de modelo como objeto, não só string', async () => {
    const h = createAdminModelCatalogHandlers(
      deps({
        getAppConfig: jest.fn().mockResolvedValue({
          endpoints: {
            custom: [{ name: 'Acme', models: { default: [{ name: 'tnb-objeto' }] } }],
          },
        } as never),
        fetchCatalogSnapshot: jest.fn().mockResolvedValue(null),
      }),
    );
    const { res: r, json } = res();

    await h.getModelCatalog(req(GLOBAL_RAIZ), r);

    expect(json.mock.calls[0][0].groups[0].models[0].name).toBe('tnb-objeto');
  });
});

describe('agruparPorDono', () => {
  it('ordena modelos dentro do grupo', () => {
    const grupos = agruparPorDono(
      ['z-modelo', 'a-modelo'],
      { 'z-modelo': 'tnb', 'a-modelo': 'tnb' },
      new Map(),
      new Set(),
    );

    expect(grupos[0].models.map((m) => m.name)).toEqual(['a-modelo', 'z-modelo']);
  });

  it('sem dono vira grupo null, mesmo sendo o único', () => {
    const grupos = agruparPorDono(['orfao'], {}, new Map([['orfao', 'Acme']]), new Set());

    expect(grupos).toEqual([
      {
        tenantId: null,
        models: [{ name: 'orfao', published: true, live: false, endpoint: 'Acme' }],
      },
    ]);
  });

  it('catálogo vazio devolve nenhum grupo, não um grupo vazio', () => {
    expect(agruparPorDono([], {}, new Map(), new Set())).toEqual([]);
  });
});

/**
 * O endpoint de cada modelo.
 *
 * A tela monta as linhas por endpoint. Com um endpoint só no deploy de hoje, o painel
 * conseguiria adivinhar e acertar — e erraria calado no dia em que houver dois. Então o
 * campo vem do servidor, que é quem sabe.
 */
describe('endpoint declarante', () => {
  it('cada modelo aponta o endpoint que o declara', async () => {
    const h = createAdminModelCatalogHandlers(
      deps({
        getAppConfig: jest.fn().mockResolvedValue({
          endpoints: {
            custom: [
              { name: 'Acme', models: { default: ['tnb-a'] } },
              { name: 'Outro', models: { default: ['tnc-b'] } },
            ],
          },
        } as never),
        fetchCatalogSnapshot: jest.fn().mockResolvedValue({
          names: [],
          pricing: {},
          owners: { 'tnb-a': 'tnb', 'tnc-b': 'tnc' },
        }),
      }),
    );
    const { res: r, json } = res();

    await h.getModelCatalog(req(GLOBAL_RAIZ), r);

    const { groups } = json.mock.calls[0][0];
    expect(groups).toEqual([
      {
        tenantId: 'tnb',
        models: [{ name: 'tnb-a', published: true, live: false, endpoint: 'Acme' }],
      },
      {
        tenantId: 'tnc',
        models: [{ name: 'tnc-b', published: true, live: false, endpoint: 'Outro' }],
      },
    ]);
  });

  /* Declaração duplicada é erro de values. Escolher o primeiro é estável; escolher o
   * último faria a tela mudar de resposta a cada reordenação do arquivo. */
  it('modelo em dois endpoints fica com o primeiro', async () => {
    const h = createAdminModelCatalogHandlers(
      deps({
        getAppConfig: jest.fn().mockResolvedValue({
          endpoints: {
            custom: [
              { name: 'Primeiro', models: { default: ['dup'] } },
              { name: 'Segundo', models: { default: ['dup'] } },
            ],
          },
        } as never),
        fetchCatalogSnapshot: jest.fn().mockResolvedValue(null),
      }),
    );
    const { res: r, json } = res();

    await h.getModelCatalog(req(GLOBAL_RAIZ), r);

    expect(json.mock.calls[0][0].groups[0].models[0].endpoint).toBe('Primeiro');
  });

  /* Endpoint sem `name` no values não pode virar endpoint `''`: a tela agruparia sob um
   * rótulo vazio em vez de mostrar que o modelo não é publicável. */
  it('endpoint sem nome não produz endpoint vazio', async () => {
    const h = createAdminModelCatalogHandlers(
      deps({
        getAppConfig: jest
          .fn()
          .mockResolvedValue({ endpoints: { custom: [{ models: { default: ['x'] } }] } } as never),
        fetchCatalogSnapshot: jest.fn().mockResolvedValue(null),
      }),
    );
    const { res: r, json } = res();

    await h.getModelCatalog(req(GLOBAL_RAIZ), r);

    expect(json.mock.calls[0][0].groups[0].models[0].endpoint).toBeNull();
  });
});

/* O nome que a tela recebe é o que ela grava em `modelSpecs`; o chat publica o modelo com
 * o nome do YAML. Devolver a chave normalizada faria um modelo declarado com maiúsculas
 * aparecer com um nome que o chat não reconhece. */
describe('nome declarado com caixa mista', () => {
  const CONFIG_MISTA = {
    endpoints: {
      custom: [{ name: 'Gateway', models: { default: ['Empresa-A-Claude-Sonnet', 'embed-v2'] } }],
    },
  } as never;
  const SNAPSHOT_MISTO = {
    names: ['empresa-a-claude-sonnet', 'embed-v2', 'so-na-litellm'],
    pricing: {},
    owners: { 'empresa-a-claude-sonnet': 'empresa-a' },
  };

  async function catalogo() {
    const h = createAdminModelCatalogHandlers(
      deps({
        getAppConfig: jest.fn().mockResolvedValue(CONFIG_MISTA),
        fetchCatalogSnapshot: jest.fn().mockResolvedValue(SNAPSHOT_MISTO),
      }),
    );
    const { res: r, json } = res();
    await h.getModelCatalog(req(GLOBAL_RAIZ), r);
    return json.mock.calls[0][0] as {
      groups: { tenantId: string | null; models: { name: string; live: boolean }[] }[];
    };
  }

  it('devolve o nome como foi declarado no YAML, e casa com a LiteLLM sem depender da caixa', async () => {
    const { groups } = await catalogo();

    const empresa = groups.find((g) => g.tenantId === 'empresa-a');
    expect(empresa?.models).toEqual([
      expect.objectContaining({ name: 'Empresa-A-Claude-Sonnet', live: true, published: true }),
    ]);
  });

  it('modelo só da LiteLLM sai com a chave normalizada', async () => {
    const { groups } = await catalogo();

    const semDono = groups.find((g) => g.tenantId === null);
    expect(semDono?.models.map((m) => m.name)).toEqual(['embed-v2', 'so-na-litellm']);
  });

  it('agruparPorDono sem declarados mantém a chave', () => {
    const grupos = agruparPorDono(['x'], {}, new Map([['x', 'E']]), new Set(['x']));
    expect(grupos[0].models[0].name).toBe('x');
  });
});
