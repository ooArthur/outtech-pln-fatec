import type { AdminConfigDeps } from './config';
import { createAdminConfigHandlers } from './config';

/**
 * Alvo de escrita de Config (Parte B).
 *
 * O contrato: admin global grava no documento GLOBAL por padrão e em qualquer
 * empresa via `?tenantId=`; admin de empresa grava só na própria e não escolhe
 * alvo. Antes disto o alvo vinha do contexto ALS, e o admin global PROMOVIDO
 * gravava no documento da própria empresa quando a intenção era a plataforma.
 */
const ambiente = { TENANT_DOMAIN_MAP: '{"tnb.com.br":"tnb","tenante.com.br":"tenante"}' };

function createDeps(overrides: Partial<AdminConfigDeps> = {}): AdminConfigDeps {
  return {
    listAllConfigs: jest.fn().mockResolvedValue([]),
    findConfigByPrincipal: jest.fn().mockResolvedValue({ _id: 'c1', overrides: {}, priority: 10 }),
    upsertConfig: jest.fn().mockResolvedValue({ _id: 'c1', configVersion: 2 }),
    patchConfigFields: jest.fn().mockResolvedValue({ _id: 'c1', overrides: {} }),
    unsetConfigField: jest.fn().mockResolvedValue({ _id: 'c1', overrides: {} }),
    tombstoneConfigField: jest.fn().mockResolvedValue({ _id: 'c1', tombstones: [] }),
    deleteConfig: jest.fn().mockResolvedValue({ _id: 'c1' }),
    toggleConfigActive: jest.fn().mockResolvedValue({ _id: 'c1', isActive: false }),
    hasConfigCapability: jest.fn().mockResolvedValue(true),
    /* Pré-checagem de leitura do upstream (#14472): o padrão é negar, então as leituras
     * daqui precisam declarar que o ator lê alguma seção. */
    hasAnyConfigReadAccess: jest.fn().mockResolvedValue(true),
    invalidateConfigCaches: jest.fn().mockResolvedValue(undefined),
    recordAudit: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function req(user: Record<string, unknown>, query: Record<string, unknown> = {}) {
  return {
    user,
    params: { principalType: 'role', principalId: '__base__' },
    query,
    body: { entries: [{ fieldPath: 'costTracking.currency', value: 'BRL' }] },
  } as never;
}

function res() {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  return { res: { status, json } as never, status, json };
}

const GLOBAL_RAIZ = { id: 'u1', role: 'ADMIN' };
const GLOBAL_PROMOVIDO = { id: 'u2', role: 'ADMIN', tenantId: 'tnb', crossTenantRead: true };
const ADMIN_SBT = { id: 'u3', role: 'ADMIN', tenantId: 'tnb' };

beforeAll(() => {
  process.env.TENANT_DOMAIN_MAP = ambiente.TENANT_DOMAIN_MAP;
});
afterAll(() => {
  delete process.env.TENANT_DOMAIN_MAP;
});

describe('alvo padrão', () => {
  it('admin global raiz grava no documento GLOBAL', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.patchConfigField(req(GLOBAL_RAIZ), r);

    expect((deps.patchConfigFields as jest.Mock).mock.calls[0][6]).toEqual({ tenantId: null });
  });

  /* O caso que motivou a Parte B: antes ele gravava em `tnb`, porque o alvo vinha
   * do ALS. A intenção dele ao editar Configuração é a plataforma. */
  it('admin global PROMOVIDO também grava no documento GLOBAL, não no da empresa dele', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.patchConfigField(req(GLOBAL_PROMOVIDO), r);

    expect((deps.patchConfigFields as jest.Mock).mock.calls[0][6]).toEqual({ tenantId: null });
  });

  it('admin de empresa grava na PRÓPRIA empresa, explicitamente', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.patchConfigField(req(ADMIN_SBT), r);

    expect((deps.patchConfigFields as jest.Mock).mock.calls[0][6]).toEqual({ tenantId: 'tnb' });
  });
});

describe('?tenantId=', () => {
  it('admin global redireciona para a empresa pedida', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.patchConfigField(req(GLOBAL_RAIZ, { tenantId: 'tenante' }), r);

    expect((deps.patchConfigFields as jest.Mock).mock.calls[0][6]).toEqual({
      tenantId: 'tenante',
    });
  });

  /* Silenciar o parâmetro seria pior que recusar: a tela diria que gravou onde não
   * gravou. */
  it('admin de empresa com ?tenantId= recebe 403 e NADA é gravado', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r, status } = res();

    await h.patchConfigField(req(ADMIN_SBT, { tenantId: 'tenante' }), r);

    expect(status).toHaveBeenCalledWith(403);
    expect(deps.patchConfigFields).not.toHaveBeenCalled();
  });

  it('admin de empresa apontando para a PRÓPRIA empresa também recebe 403: ele não escolhe alvo', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r, status } = res();

    await h.patchConfigField(req(ADMIN_SBT, { tenantId: 'tnb' }), r);

    expect(status).toHaveBeenCalledWith(403);
    expect(deps.patchConfigFields).not.toHaveBeenCalled();
  });

  it('empresa desconhecida ⇒ 400, sem criar documento órfão', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r, status } = res();

    await h.patchConfigField(req(GLOBAL_RAIZ, { tenantId: 'empresa-inventada' }), r);

    expect(status).toHaveBeenCalledWith(400);
    expect(deps.patchConfigFields).not.toHaveBeenCalled();
  });

  it('formato inválido ⇒ 400', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r, status } = res();

    await h.patchConfigField(req(GLOBAL_RAIZ, { tenantId: 'NAO VALE!!' }), r);

    expect(status).toHaveBeenCalledWith(400);
    expect(deps.patchConfigFields).not.toHaveBeenCalled();
  });

  /* `typeof []` é `'object'`: sem checagem explícita o array atravessaria a
   * validação de string e viraria alvo indefinido. */
  it('array ⇒ 400', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r, status } = res();

    await h.patchConfigField(req(GLOBAL_RAIZ, { tenantId: ['tnb', 'tenante'] }), r);

    expect(status).toHaveBeenCalledWith(400);
    expect(deps.patchConfigFields).not.toHaveBeenCalled();
  });
});

describe('efeitos colaterais do alvo', () => {
  it('invalida o cache do ALVO, não o do ator', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.patchConfigField(req(GLOBAL_RAIZ, { tenantId: 'tenante' }), r);

    expect(deps.invalidateConfigCaches).toHaveBeenCalledWith('tenante');
  });

  it('escrita global invalida o cache global (sem empresa)', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.patchConfigField(req(GLOBAL_RAIZ), r);

    expect(deps.invalidateConfigCaches).toHaveBeenCalledWith(undefined);
  });

  it('audita a escrita cross-tenant', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.patchConfigField(req(GLOBAL_RAIZ, { tenantId: 'tenante' }), r);

    expect(deps.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'config.patch_fields',
        metadata: expect.objectContaining({ targetTenantId: 'tenante' }),
      }),
    );
  });

  /* Escrita no próprio escopo não é evento de auditoria: seria ruído em cada save
   * de cada admin, e afogaria o caso que importa. */
  it('NÃO audita escrita global nem escrita do admin de empresa', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.patchConfigField(req(GLOBAL_RAIZ), r);
    await h.patchConfigField(req(ADMIN_SBT), r);

    expect(deps.recordAudit).not.toHaveBeenCalled();
  });

  /* Ler o mesmo documento em que vai gravar: senão o formulário mostra o global e
   * grava por cima da empresa, e a preservação do segredo do OpenID vem do doc
   * errado. */
  it('a leitura do documento existente usa o mesmo alvo da escrita', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.patchConfigField(req(GLOBAL_RAIZ, { tenantId: 'tenante' }), r);

    const chamada = (deps.findConfigByPrincipal as jest.Mock).mock.calls[0];
    expect(chamada[4]).toEqual({ tenantId: 'tenante' });
  });
});

/**
 * Achado do security-review: a restrição de área era contornável por LEITURA.
 *
 * `GET /:type/:id` filtrava as seções restritas, e `GET /` (listConfigs) não —
 * devolvia `branding`, `modelSpecs` e `ssoProviders` para o mesmo ator, inclusive o
 * valor cifrado do `clientSecret`, que a redação do outro caminho substitui. Dois
 * caminhos para o mesmo dado precisam concordar, e o mais permissivo é o que vale
 * na prática.
 */
describe('listConfigs aplica o mesmo filtro de getConfig', () => {
  const TUDO_RESTRITO = {
    configuration: true,
    sso: true,
    branding: true,
    models_display: true,
  } as const;

  const docDaEmpresa = {
    _id: 'c-tnb',
    tenantId: 'tnb',
    overrides: {
      costTracking: { currency: 'BRL' },
      branding: { title: 'TNB' },
      modelSpecs: { list: [] },
      ssoProviders: { openIdProviders: [{ clientSecret: 'v3:iv:cifrado' }] },
      adminPanel: { tenantAdminRestrictions: { sso: true } },
    },
  };

  function depsComPolitica() {
    return createDeps({
      listAllConfigs: jest.fn().mockResolvedValue([docDaEmpresa]),
      getAreaRestrictions: jest.fn().mockResolvedValue({ ...TUDO_RESTRITO }),
    });
  }

  it('admin de empresa NÃO recebe as seções restritas na listagem', async () => {
    const deps = depsComPolitica();
    const h = createAdminConfigHandlers(deps);
    const { res: r, json } = res();

    await h.listConfigs(req(ADMIN_SBT), r);

    const devolvido = json.mock.calls[0][0].configs[0];
    expect(Object.keys(devolvido.overrides)).toEqual(['costTracking']);
  });

  /* O segredo cifrado é material de credencial: entregá-lo a um ator de menor
   * privilégio é falha de defesa em profundidade, mesmo não sendo texto claro. */
  it('o clientSecret cifrado não vaza na listagem', async () => {
    const deps = depsComPolitica();
    const h = createAdminConfigHandlers(deps);
    const { res: r, json } = res();

    await h.listConfigs(req(ADMIN_SBT), r);

    expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('v3:iv:cifrado');
  });

  /* `adminPanel` é a própria política: nunca vai para o editor genérico, nem para o
   * admin global. */
  it('adminPanel é omitido até para o admin global', async () => {
    const deps = depsComPolitica();
    const h = createAdminConfigHandlers(deps);
    const { res: r, json } = res();

    await h.listConfigs(req(GLOBAL_RAIZ), r);

    const devolvido = json.mock.calls[0][0].configs[0];
    expect(Object.keys(devolvido.overrides)).not.toContain('adminPanel');
  });
});

/**
 * Mesmo achado, terceiro caminho: `GET /base`.
 *
 * `getConfig` e `listConfigs` filtram as seções restritas; `/base` devolvia a config
 * efetiva INTEIRA da plataforma — `ssoProviders` e `branding` globais, mais o YAML
 * original dentro da chave `config`. A restrição de área valia para escrita e para
 * dois dos três caminhos de leitura, que é o mesmo que não valer.
 *
 * Aqui o catch-all `configuration` também se aplica, e para o ator restrito isso
 * esvazia quase toda a resposta — é o resultado pretendido. As telas que consomem
 * este payload (Configuração e SSO) já são barradas na rota para o mesmo ator.
 */
describe('/base aplica o mesmo veredito de área', () => {
  const TUDO_RESTRITO = {
    configuration: true,
    sso: true,
    branding: true,
    models_display: true,
  } as const;

  /** Formato do `AppConfig` de verdade: YAML aninhado em `config`, overrides no topo. */
  const appConfigVivo = {
    config: {
      ssoProviders: { openId: { issuer: 'https://idp-interno.exemplo/' } },
      branding: { title: 'Plataforma' },
    },
    fileStrategy: 'local',
    imageOutputType: 'png',
    interfaceConfig: { modelSelect: true },
    registration: { socialLogins: ['openid'] },
    branding: { title: 'TNB' },
    ssoProviders: {
      openIdProviders: [{ id: 'azure', name: 'Microsoft', clientSecret: 'v3:iv:cifrado' }],
    },
    modelSpecs: { list: [] },
    costTracking: { currency: 'BRL' },
    adminPanel: { tenantAdminRestrictions: { sso: true } },
  };

  function depsBase(overrides: Partial<AdminConfigDeps> = {}) {
    return createDeps({
      getAppConfig: jest.fn().mockResolvedValue(appConfigVivo),
      getAreaRestrictions: jest.fn().mockResolvedValue({ ...TUDO_RESTRITO }),
      ...overrides,
    });
  }

  it('admin de empresa recebe só o que administra', async () => {
    const h = createAdminConfigHandlers(depsBase());
    const { res: r, json } = res();

    await h.getBaseConfig(req(ADMIN_SBT), r);

    expect(Object.keys(json.mock.calls[0][0].config)).toEqual(['costTracking']);
  });

  /* Filtrar, não negar: o painel busca `/base` e `role/__base__` no mesmo
   * `Promise.all` e lança se o primeiro falhar. Um 403 aqui derrubaria a tela de
   * Usuários, que não é restrita. */
  it('responde 200, não 403', async () => {
    const h = createAdminConfigHandlers(depsBase());
    const { res: r, status } = res();

    await h.getBaseConfig(req(ADMIN_SBT), r);

    expect(status).toHaveBeenCalledWith(200);
  });

  /* O YAML original mora dentro de `config`. Sem filtrar essa chave, `ssoProviders`
   * sairia pelo segundo nível mesmo sem nenhum override de banco. */
  it('nada de SSO, branding ou modelo vaza por nenhum dos dois níveis', async () => {
    const h = createAdminConfigHandlers(depsBase());
    const { res: r, json } = res();

    await h.getBaseConfig(req(ADMIN_SBT), r);

    const corpo = JSON.stringify(json.mock.calls[0][0]);
    expect(corpo).not.toContain('idp-interno.exemplo');
    expect(corpo).not.toContain('Microsoft');
    expect(corpo).not.toContain('v3:iv:cifrado');
    expect(corpo).not.toContain('Plataforma');
  });

  it('reporta as seções escondidas, menos a política', async () => {
    const h = createAdminConfigHandlers(depsBase());
    const { res: r, json } = res();

    await h.getBaseConfig(req(ADMIN_SBT), r);

    const { restrictedSections } = json.mock.calls[0][0];
    expect(restrictedSections).toContain('ssoProviders');
    expect(restrictedSections).toContain('branding');
    expect(restrictedSections).toContain('modelSpecs');
    expect(restrictedSections).not.toContain('adminPanel');
  });

  it('admin global recebe tudo, menos a política', async () => {
    const h = createAdminConfigHandlers(depsBase());
    const { res: r, json } = res();

    await h.getBaseConfig(req(GLOBAL_RAIZ), r);

    const chaves = Object.keys(json.mock.calls[0][0].config);
    expect(chaves).toContain('config');
    expect(chaves).toContain('ssoProviders');
    expect(chaves).not.toContain('adminPanel');
  });

  /* Política ilegível restringe. Um erro de leitura não pode virar liberação
   * silenciosa da config global para todas as empresas. */
  it('política ilegível restringe', async () => {
    const h = createAdminConfigHandlers(
      depsBase({ getAreaRestrictions: jest.fn().mockRejectedValue(new Error('mongo fora')) }),
    );
    const { res: r, json } = res();

    await h.getBaseConfig(req(ADMIN_SBT), r);

    expect(Object.keys(json.mock.calls[0][0].config)).toEqual(['costTracking']);
  });

  /* Dependência ausente é outra coisa: feature não implantada neste ambiente. Não
   * restringe, senão um deploy parcial derruba o painel inteiro. */
  it('sem a dependência da política, não filtra nada', async () => {
    const deps = createDeps({ getAppConfig: jest.fn().mockResolvedValue(appConfigVivo) });
    const h = createAdminConfigHandlers(deps);
    const { res: r, json } = res();

    await h.getBaseConfig(req(ADMIN_SBT), r);

    expect(Object.keys(json.mock.calls[0][0].config)).toContain('ssoProviders');
  });
});

/**
 * Consequência do filtro em `getConfig`, achada no mesmo security-review.
 *
 * A tela de Usuários NÃO é área restrita e precisa do nome do provedor de identidade
 * para dizer de onde cada pessoa veio. Ela lia esse nome de dentro de
 * `ssoProviders`, que o filtro passou a remover — o resultado era exibir o id cru.
 *
 * O catálogo vem como campo PRÓPRIO, com allowlist de dois campos, em vez de abrir
 * uma brecha dentro de `ssoProviders`: seção meio-filtrada é armadilha, porque o
 * próximo campo acrescentado ali vaza em silêncio.
 */
describe('catálogo de provedores para rotulagem', () => {
  const TUDO_RESTRITO = {
    configuration: true,
    sso: true,
    branding: true,
    models_display: true,
  } as const;

  function depsComSso(openIdProviders: unknown) {
    return createDeps({
      findConfigByPrincipal: jest.fn().mockResolvedValue({
        _id: 'c-tnb',
        priority: 10,
        overrides: { ssoProviders: { openIdProviders } },
      }),
      getAreaRestrictions: jest.fn().mockResolvedValue({ ...TUDO_RESTRITO }),
    });
  }

  it('devolve id e nome quando a seção foi escondida', async () => {
    const h = createAdminConfigHandlers(
      depsComSso([{ id: 'azure', name: 'Microsoft Entra', clientSecret: 'v3:iv:cifrado' }]),
    );
    const { res: r, json } = res();

    await h.getConfig(req(ADMIN_SBT), r);

    expect(json.mock.calls[0][0].config.identityProviderCatalog).toEqual([
      { id: 'azure', name: 'Microsoft Entra' },
    ]);
  });

  /* A allowlist é o ponto do desenho: se ela virar um spread, o segredo acompanha. */
  it('não carrega nenhum campo além de id e nome', async () => {
    const h = createAdminConfigHandlers(
      depsComSso([
        {
          id: 'azure',
          name: 'Microsoft Entra',
          clientSecret: 'v3:iv:cifrado',
          issuer: 'https://idp-interno.exemplo/',
        },
      ]),
    );
    const { res: r, json } = res();

    await h.getConfig(req(ADMIN_SBT), r);

    const corpo = JSON.stringify(json.mock.calls[0][0]);
    expect(corpo).not.toContain('v3:iv:cifrado');
    expect(corpo).not.toContain('idp-interno.exemplo');
  });

  /* `overrides` é campo Mixed gravado caminho por caminho: quando o pai não existe,
   * o Mongo cria OBJETO indexado onde o tipo promete array. Já derrubou a tela de
   * Usuários em produção. */
  it('lê objeto indexado na ordem do índice', async () => {
    const h = createAdminConfigHandlers(
      depsComSso({ 1: { id: 'b', name: 'Beta' }, 0: { id: 'a', name: 'Alfa' } }),
    );
    const { res: r, json } = res();

    await h.getConfig(req(ADMIN_SBT), r);

    expect(json.mock.calls[0][0].config.identityProviderCatalog).toEqual([
      { id: 'a', name: 'Alfa' },
      { id: 'b', name: 'Beta' },
    ]);
  });

  /* Sem seção escondida o campo não vem: quem recebe `ssoProviders` inteiro deriva o
   * rótulo de lá, e um segundo lugar com o mesmo dado é só mais uma coisa para
   * divergir. */
  it('admin global não recebe o campo', async () => {
    const h = createAdminConfigHandlers(depsComSso([{ id: 'azure', name: 'Microsoft Entra' }]));
    const { res: r, json } = res();

    await h.getConfig(req(GLOBAL_RAIZ), r);

    expect(json.mock.calls[0][0].config).not.toHaveProperty('identityProviderCatalog');
  });

  /**
   * Os dois casos abaixo existem porque o de cima passava pelo motivo errado.
   *
   * Com nada escondido, `filtrarSecoesRestritas` retorna antes de chegar na guarda —
   * então remover a guarda não ficava vermelho. O que a guarda de fato governa é o
   * ator que tem ALGUMA seção escondida, mas não `ssoProviders`.
   */
  function depsComPolitica(
    restricoes: Record<string, boolean>,
    overrides: Record<string, unknown>,
  ) {
    return createDeps({
      findConfigByPrincipal: jest.fn().mockResolvedValue({ _id: 'c-tnb', priority: 10, overrides }),
      getAreaRestrictions: jest.fn().mockResolvedValue(restricoes),
    });
  }

  it('admin de empresa com SSO liberado não recebe o campo, mesmo com outra área restrita', async () => {
    const h = createAdminConfigHandlers(
      depsComPolitica(
        { configuration: true, sso: false, branding: true, models_display: true },
        {
          branding: { title: 'TNB' },
          ssoProviders: { openIdProviders: [{ id: 'azure', name: 'Entra' }] },
        },
      ),
    );
    const { res: r, json } = res();

    await h.getConfig(req(ADMIN_SBT), r);

    const devolvido = json.mock.calls[0][0].config;
    expect(devolvido.restrictedSections).toContain('branding');
    expect(devolvido.overrides).toHaveProperty('ssoProviders');
    expect(devolvido).not.toHaveProperty('identityProviderCatalog');
  });

  /* O caso real do admin global: `adminPanel` sai da resposta para todo mundo, então
   * `escondidas` nunca está vazio no documento `__base__` — a guarda é o que impede o
   * campo redundante de aparecer. */
  it('admin global com adminPanel omitido continua sem receber o campo', async () => {
    const h = createAdminConfigHandlers(
      depsComPolitica(
        { configuration: true, sso: true, branding: true, models_display: true },
        {
          adminPanel: { tenantAdminRestrictions: { sso: true } },
          ssoProviders: { openIdProviders: [{ id: 'azure', name: 'Entra' }] },
        },
      ),
    );
    const { res: r, json } = res();

    await h.getConfig(req(GLOBAL_RAIZ), r);

    const devolvido = json.mock.calls[0][0].config;
    expect(Object.keys(devolvido.overrides)).not.toContain('adminPanel');
    expect(devolvido.overrides).toHaveProperty('ssoProviders');
    expect(devolvido).not.toHaveProperty('identityProviderCatalog');
  });
});

/**
 * Achado 4: a restrição protegia confidencialidade e escrita direta, não integridade.
 *
 * As operações de DOCUMENTO — PUT full-replace, apagar o documento, desativar o
 * documento — atingem seções que não aparecem no corpo da requisição. Elas eram
 * barradas apenas por `configuration`. Com `configuration` LIBERADA e `sso` restrita,
 * o admin de empresa não lê nem edita `ssoProviders`, mas apagava a seção inteira
 * mandando um PUT só com o que ele pode.
 *
 * Não é o estado de hoje — hoje as quatro áreas estão restritas, e aí `configuration`
 * já barra tudo. A lacuna aparece no primeiro momento em que o dono liberar
 * Configuração e mantiver SSO ou Personalização restritas, que é exatamente o que a
 * política por área permite escolher.
 */
describe('operações de documento não destroem seção restrita', () => {
  /* O estado que abre a lacuna: Configuração liberada, o resto restrito. */
  const CONFIG_LIBERADA = {
    configuration: false,
    sso: true,
    branding: true,
    models_display: true,
  } as const;

  const docComSso = {
    _id: 'c-tnb',
    priority: 10,
    overrides: {
      costTracking: { currency: 'BRL' },
      ssoProviders: { openIdProviders: [{ id: 'entra-tnb', clientSecret: 'v3:iv:cifrado' }] },
    },
  };

  function deps() {
    return createDeps({
      findConfigByPrincipal: jest.fn().mockResolvedValue(docComSso),
      getAreaRestrictions: jest.fn().mockResolvedValue({ ...CONFIG_LIBERADA }),
    });
  }

  function reqCorpo(user: Record<string, unknown>, body: Record<string, unknown>) {
    return {
      user,
      params: { principalType: 'role', principalId: '__base__' },
      query: {},
      body,
    } as never;
  }

  it('PUT sem ssoProviders é barrado: o full-replace apagaria a seção restrita', async () => {
    const d = deps();
    const h = createAdminConfigHandlers(d);
    const { res: r, json } = res();

    await h.upsertConfigOverrides(
      reqCorpo(ADMIN_SBT, { overrides: { costTracking: { currency: 'USD' } } }),
      r,
    );

    expect(json.mock.calls[0][0]).toMatchObject({ code: 'AREA_RESTRICTED', area: 'sso' });
    expect(d.upsertConfig).not.toHaveBeenCalled();
  });

  it('apagar o documento é barrado quando ele contém seção restrita', async () => {
    const d = deps();
    const h = createAdminConfigHandlers(d);
    const { res: r, json } = res();

    await h.deleteConfigOverrides(reqCorpo(ADMIN_SBT, {}), r);

    expect(json.mock.calls[0][0]).toMatchObject({ code: 'AREA_RESTRICTED', area: 'sso' });
    expect(d.deleteConfig).not.toHaveBeenCalled();
  });

  it('desativar o documento é barrado pelo mesmo motivo', async () => {
    const d = deps();
    const h = createAdminConfigHandlers(d);
    const { res: r, json } = res();

    await h.toggleConfig(reqCorpo(ADMIN_SBT, { isActive: false }), r);

    expect(json.mock.calls[0][0]).toMatchObject({ code: 'AREA_RESTRICTED', area: 'sso' });
    expect(d.toggleConfigActive).not.toHaveBeenCalled();
  });

  /* Sem seção restrita no documento, a operação de documento continua liberada: o
   * gate não pode virar um "não" universal. */
  it('documento só com seção permitida continua podendo ser apagado', async () => {
    const d = createDeps({
      findConfigByPrincipal: jest
        .fn()
        .mockResolvedValue({ _id: 'c-tnb', priority: 10, overrides: { costTracking: {} } }),
      getAreaRestrictions: jest.fn().mockResolvedValue({ ...CONFIG_LIBERADA }),
    });
    const h = createAdminConfigHandlers(d);
    const { res: r } = res();

    await h.deleteConfigOverrides(reqCorpo(ADMIN_SBT, {}), r);

    expect(d.deleteConfig).toHaveBeenCalled();
  });

  it('admin global apaga o documento com seção restrita', async () => {
    const d = deps();
    const h = createAdminConfigHandlers(d);
    const { res: r } = res();

    await h.deleteConfigOverrides(reqCorpo(GLOBAL_RAIZ, {}), r);

    expect(d.deleteConfig).toHaveBeenCalled();
  });

  /* Não saber o que está no documento é motivo para barrar, não para prosseguir. */
  it('leitura do documento falhando barra a operação', async () => {
    const d = createDeps({
      findConfigByPrincipal: jest.fn().mockRejectedValue(new Error('mongo fora')),
      getAreaRestrictions: jest.fn().mockResolvedValue({
        configuration: true,
        sso: true,
        branding: true,
        models_display: true,
      }),
    });
    const h = createAdminConfigHandlers(d);
    const { res: r, json } = res();

    await h.deleteConfigOverrides(reqCorpo(ADMIN_SBT, {}), r);

    expect(json.mock.calls[0][0]).toMatchObject({ code: 'AREA_RESTRICTED' });
    expect(d.deleteConfig).not.toHaveBeenCalled();
  });
});

/**
 * Achado 5: a listagem lia a política uma vez por documento.
 *
 * `filtrarSecoesRestritas` resolvia a política internamente, e `listConfigs` chamava o
 * filtro para cada documento. A política é deliberadamente SEM cache, então eram N
 * consultas ao banco para responder o que precisa de uma. Amplificação de custo num
 * endpoint de admin.
 */
describe('listConfigs lê a política uma vez', () => {
  it('três documentos, uma leitura de política', async () => {
    const getAreaRestrictions = jest.fn().mockResolvedValue({
      configuration: true,
      sso: true,
      branding: true,
      models_display: true,
    });
    const d = createDeps({
      listAllConfigs: jest.fn().mockResolvedValue([
        { _id: 'a', overrides: { costTracking: {} } },
        { _id: 'b', overrides: { branding: {} } },
        { _id: 'c', overrides: { ssoProviders: {} } },
      ]),
      getAreaRestrictions,
    });
    const h = createAdminConfigHandlers(d);
    const { res: r, json } = res();

    await h.listConfigs(req(ADMIN_SBT), r);

    expect(getAreaRestrictions).toHaveBeenCalledTimes(1);
    expect(json.mock.calls[0][0].configs).toHaveLength(3);
  });
});

/**
 * Tombstone (v0.8.7 do upstream) com as nossas travas. O handler do upstream não
 * tinha alvo explícito nem política de áreas: suprimir no documento do ator um
 * caminho herdado do global seria um jeito de contornar área restrita.
 */
describe('tombstoneConfigField', () => {
  function tombReq(
    user: Record<string, unknown>,
    fieldPath: string,
    query: Record<string, unknown> = {},
  ) {
    return {
      user,
      params: { principalType: 'role', principalId: '__base__' },
      query,
      body: { fieldPath },
    } as never;
  }

  const todasRestritas = () =>
    jest.fn().mockResolvedValue({
      configuration: true,
      sso: true,
      branding: true,
      models_display: true,
    });

  it('admin global raiz grava o tombstone no documento GLOBAL', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r, status } = res();

    await h.tombstoneConfigField(tombReq(GLOBAL_RAIZ, 'mcpServers.github'), r);

    expect(status).toHaveBeenCalledWith(200);
    expect((deps.tombstoneConfigField as jest.Mock).mock.calls[0][6]).toEqual({ tenantId: null });
  });

  it('admin global com ?tenantId= grava na empresa pedida', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.tombstoneConfigField(
      tombReq(GLOBAL_RAIZ, 'mcpServers.github', { tenantId: 'tenante' }),
      r,
    );

    expect((deps.tombstoneConfigField as jest.Mock).mock.calls[0][6]).toEqual({
      tenantId: 'tenante',
    });
  });

  it('admin de empresa grava na PRÓPRIA empresa', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.tombstoneConfigField(tombReq(ADMIN_SBT, 'mcpServers.github'), r);

    expect((deps.tombstoneConfigField as jest.Mock).mock.calls[0][6]).toEqual({ tenantId: 'tnb' });
  });

  it('admin de empresa com ?tenantId= recebe 403 e nada é gravado', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r, status } = res();

    await h.tombstoneConfigField(
      tombReq(ADMIN_SBT, 'mcpServers.github', { tenantId: 'tenante' }),
      r,
    );

    expect(status).toHaveBeenCalledWith(403);
    expect(deps.tombstoneConfigField).not.toHaveBeenCalled();
  });

  it('área restrita: admin de empresa recebe 403 e nada é gravado', async () => {
    const deps = createDeps({ getAreaRestrictions: todasRestritas() });
    const h = createAdminConfigHandlers(deps);
    const { res: r, status } = res();

    await h.tombstoneConfigField(tombReq(ADMIN_SBT, 'branding.footerText'), r);

    expect(status).toHaveBeenCalledWith(403);
    expect(deps.tombstoneConfigField).not.toHaveBeenCalled();
  });

  it('área restrita não vale para o admin global', async () => {
    const deps = createDeps({ getAreaRestrictions: todasRestritas() });
    const h = createAdminConfigHandlers(deps);
    const { res: r, status } = res();

    await h.tombstoneConfigField(tombReq(GLOBAL_RAIZ, 'branding.footerText'), r);

    expect(status).toHaveBeenCalledWith(200);
    expect(deps.tombstoneConfigField).toHaveBeenCalledTimes(1);
  });
});

/**
 * Leitura por seção (upstream #14472) somada à política de áreas: a capability diz se o
 * ator sabe ler a seção, a área diz se ele tem alçada sobre ela — as duas filtram.
 */
describe('capability de leitura por seção + áreas', () => {
  const docComSso = {
    _id: 'c-tnb',
    priority: 10,
    overrides: {
      costTracking: { currency: 'BRL' },
      ssoProviders: {
        openIdProviders: [{ id: 'azure', name: 'Microsoft Entra', clientSecret: 'v3:iv:cifrado' }],
      },
    },
  };

  function depsSoCustos(overrides: Partial<AdminConfigDeps> = {}) {
    return createDeps({
      findConfigByPrincipal: jest.fn().mockResolvedValue(docComSso),
      getReadableConfigSections: jest
        .fn()
        .mockResolvedValue({ broad: false, sections: new Set(['costTracking']) }),
      ...overrides,
    });
  }

  it('sem read:configs:ssoProviders a seção sai, mas o rótulo do provedor continua', async () => {
    const h = createAdminConfigHandlers(depsSoCustos());
    const { res: r, json } = res();

    await h.getConfig(req(GLOBAL_RAIZ), r);

    const devolvido = json.mock.calls[0][0].config;
    expect(Object.keys(devolvido.overrides)).toEqual(['costTracking']);
    expect(devolvido.identityProviderCatalog).toEqual([{ id: 'azure', name: 'Microsoft Entra' }]);
    expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('v3:iv:cifrado');
  });

  it('a área continua valendo sobre o que a capability deixa ler', async () => {
    const h = createAdminConfigHandlers(
      depsSoCustos({
        getReadableConfigSections: jest.fn().mockResolvedValue({
          broad: true,
          sections: new Set(['costTracking', 'ssoProviders']),
        }),
        getAreaRestrictions: jest.fn().mockResolvedValue({
          configuration: true,
          sso: true,
          branding: true,
          models_display: true,
        }),
      }),
    );
    const { res: r, json } = res();

    await h.getConfig(req(ADMIN_SBT), r);

    const devolvido = json.mock.calls[0][0].config;
    expect(Object.keys(devolvido.overrides)).toEqual(['costTracking']);
    expect(devolvido.restrictedSections).toContain('ssoProviders');
  });

  it('nenhuma capability de leitura: 403 antes de ler o documento', async () => {
    const deps = depsSoCustos({ hasAnyConfigReadAccess: jest.fn().mockResolvedValue(false) });
    const h = createAdminConfigHandlers(deps);
    const { res: r, status } = res();

    await h.getConfig(req(GLOBAL_RAIZ), r);

    expect(status).toHaveBeenCalledWith(403);
    expect(deps.findConfigByPrincipal).not.toHaveBeenCalled();
  });
});

/**
 * As respostas de escrita também passam pelas duas redações. Antes da v0.8.8 o
 * `toggleConfig` e o DELETE de campo devolviam o documento cru, com o `clientSecret`
 * cifrado dentro.
 */
describe('respostas de escrita não devolvem segredo', () => {
  const docComSegredos = {
    _id: 'c1',
    isActive: false,
    overrides: {
      ssoProviders: { openId: { clientId: 'id', clientSecret: 'v3:iv:cifrado' } },
      ocr: { apiKey: 'v3:iv:ocr', apiKeyPreview: 'sk-123...cdef' },
    },
  };

  it('toggleConfig', async () => {
    const deps = createDeps({ toggleConfigActive: jest.fn().mockResolvedValue(docComSegredos) });
    const h = createAdminConfigHandlers(deps);
    const { res: r, json } = res();

    await h.toggleConfig(
      {
        user: GLOBAL_RAIZ,
        params: { principalType: 'role', principalId: '__base__' },
        query: {},
        body: { isActive: false },
      } as never,
      r,
    );

    const corpo = JSON.stringify(json.mock.calls[0][0]);
    expect(corpo).not.toContain('v3:iv:');
    expect(json.mock.calls[0][0].config.overrides.ssoProviders.openId.clientSecret).toBe('');
    expect(json.mock.calls[0][0].config.overrides.ocr.apiKeyPreview).toBe('sk-123...cdef');
  });

  it('DELETE de campo', async () => {
    const deps = createDeps({ unsetConfigField: jest.fn().mockResolvedValue(docComSegredos) });
    const h = createAdminConfigHandlers(deps);
    const { res: r, json } = res();

    await h.deleteConfigField(
      {
        user: GLOBAL_RAIZ,
        params: { principalType: 'role', principalId: '__base__' },
        query: { fieldPath: 'ssoProviders.openId.issuer' },
        body: {},
      } as never,
      r,
    );

    expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('v3:iv:');
  });
});
