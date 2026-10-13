import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, PrincipalModel } from 'librechat-data-provider';
import type { IConfig } from '~/types';
import { tenantStorage } from '~/config/tenantContext';
import { createConfigModel } from '~/models/config';
import { createConfigMethods } from './config';

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof createConfigMethods>;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  /**
   * Registra pelo createConfigModel, e não pelo schema cru: é ele que aplica o
   * plugin de isolamento por tenant. Sem o plugin, o filtro `this.where({ tenantId })`
   * não existe no teste e a regressão de configuração global não reproduz.
   */
  createConfigModel(mongoose);
  /* Índices antes dos testes: os caminhos de E11000 do `upsertConfig` dependem do
   * índice único `{ principalType, principalId, tenantId }`. */
  await mongoose.models.Config.init();
  methods = createConfigMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await mongoose.models.Config.deleteMany({});
});

describe('upsertConfig tombstone preservation', () => {
  it('creates a new config document', async () => {
    const result = await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { interface: { modelSelect: false } },
      10,
    );

    expect(result).toBeTruthy();
    expect(result!.principalType).toBe(PrincipalType.ROLE);
    expect(result!.principalId).toBe('admin');
    expect(result!.priority).toBe(10);
    expect(result!.isActive).toBe(true);
    expect(result!.configVersion).toBe(1);
  });

  it('is idempotent — second upsert updates the same doc', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { interface: { modelSelect: false } },
      10,
    );

    await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { interface: { modelSelect: true } },
      10,
    );

    const count = await mongoose.models.Config.countDocuments({});
    expect(count).toBe(1);
  });

  it('increments configVersion on each upsert', async () => {
    const first = await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { interface: { modelSelect: true } },
      10,
    );

    const second = await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { interface: { modelSelect: false } },
      10,
    );

    expect(first!.configVersion).toBe(1);
    expect(second!.configVersion).toBe(2);
  });

  it('normalizes ObjectId principalId to string', async () => {
    const oid = new Types.ObjectId();
    await methods.upsertConfig(PrincipalType.USER, oid, PrincipalModel.USER, { cache: true }, 100);

    const found = await methods.findConfigByPrincipal(PrincipalType.USER, oid.toString());
    expect(found).toBeTruthy();
    expect(found!.principalId).toBe(oid.toString());
  });
});

describe('findConfigByPrincipal', () => {
  it('finds an active config', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { cache: true },
      10,
    );

    const result = await methods.findConfigByPrincipal(PrincipalType.ROLE, 'admin');
    expect(result).toBeTruthy();
    expect(result!.principalType).toBe(PrincipalType.ROLE);
  });

  it('returns null when no config exists', async () => {
    const result = await methods.findConfigByPrincipal(PrincipalType.ROLE, 'nonexistent');
    expect(result).toBeNull();
  });

  it('does not find inactive configs', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { cache: true },
      10,
    );
    await methods.toggleConfigActive(PrincipalType.ROLE, 'admin', false);

    const result = await methods.findConfigByPrincipal(PrincipalType.ROLE, 'admin');
    expect(result).toBeNull();
  });
});

describe('listAllConfigs', () => {
  it('returns all configs when no filter', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, 'a', PrincipalModel.ROLE, {}, 10);
    await methods.upsertConfig(PrincipalType.ROLE, 'b', PrincipalModel.ROLE, {}, 20);
    await methods.toggleConfigActive(PrincipalType.ROLE, 'b', false);

    const all = await methods.listAllConfigs();
    expect(all).toHaveLength(2);
  });

  it('filters by isActive when specified', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, 'a', PrincipalModel.ROLE, {}, 10);
    await methods.upsertConfig(PrincipalType.ROLE, 'b', PrincipalModel.ROLE, {}, 20);
    await methods.toggleConfigActive(PrincipalType.ROLE, 'b', false);

    const active = await methods.listAllConfigs({ isActive: true });
    expect(active).toHaveLength(1);
    expect(active[0].principalId).toBe('a');

    const inactive = await methods.listAllConfigs({ isActive: false });
    expect(inactive).toHaveLength(1);
    expect(inactive[0].principalId).toBe('b');
  });

  it('returns configs sorted by priority ascending', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, 'high', PrincipalModel.ROLE, {}, 100);
    await methods.upsertConfig(PrincipalType.ROLE, 'low', PrincipalModel.ROLE, {}, 0);
    await methods.upsertConfig(PrincipalType.ROLE, 'mid', PrincipalModel.ROLE, {}, 50);

    const configs = await methods.listAllConfigs();
    expect(configs.map((c) => c.principalId)).toEqual(['low', 'mid', 'high']);
  });
});

describe('getApplicableConfigs', () => {
  it('always includes the __base__ config', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      '__base__',
      PrincipalModel.ROLE,
      { cache: true },
      0,
    );

    const configs = await methods.getApplicableConfigs([]);
    expect(configs).toHaveLength(1);
    expect(configs[0].principalId).toBe('__base__');
  });

  it('returns base + matching principals', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      '__base__',
      PrincipalModel.ROLE,
      { cache: true },
      0,
    );
    await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { version: '2' },
      10,
    );
    await methods.upsertConfig(
      PrincipalType.ROLE,
      'user',
      PrincipalModel.ROLE,
      { version: '3' },
      10,
    );

    const configs = await methods.getApplicableConfigs([
      { principalType: PrincipalType.ROLE, principalId: 'admin' },
    ]);

    expect(configs).toHaveLength(2);
    expect(configs.map((c) => c.principalId).sort()).toEqual(['__base__', 'admin']);
  });

  it('returns sorted by priority', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, '__base__', PrincipalModel.ROLE, {}, 0);
    await methods.upsertConfig(PrincipalType.ROLE, 'admin', PrincipalModel.ROLE, {}, 10);

    const configs = await methods.getApplicableConfigs([
      { principalType: PrincipalType.ROLE, principalId: 'admin' },
    ]);

    expect(configs[0].principalId).toBe('__base__');
    expect(configs[1].principalId).toBe('admin');
  });

  it('skips principals with undefined principalId', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, '__base__', PrincipalModel.ROLE, {}, 0);

    const configs = await methods.getApplicableConfigs([
      { principalType: PrincipalType.GROUP, principalId: undefined },
    ]);

    expect(configs).toHaveLength(1);
  });
});

/**
 * O documento de configuração global (`role/__base__`, sem tenantId) carrega o que
 * vale para a instalação inteira — no Acme, o branding. O plugin de isolamento
 * filtra por `tenantId` com igualdade estrita, então um usuário com empresa deixava
 * de enxergar esse documento e perdia TODOS os overrides, inclusive a marca.
 *
 * Semântica correta: global como base, documento da empresa por cima.
 */
describe('getApplicableConfigs com contexto de tenant', () => {
  it('enxerga o documento global além do documento da empresa', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      '__base__',
      PrincipalModel.ROLE,
      { branding: { title: 'Acme' } } as never,
      0,
    );
    await tenantStorage.run({ tenantId: 'tnb' }, () =>
      methods.upsertConfig(
        PrincipalType.ROLE,
        '__base__',
        PrincipalModel.ROLE,
        { modelSpecs: { list: [] } } as never,
        0,
      ),
    );

    const configs = await tenantStorage.run({ tenantId: 'tnb' }, () =>
      methods.getApplicableConfigs([]),
    );

    expect(configs).toHaveLength(2);
    const chaves = configs.map((c) => Object.keys(c.overrides ?? {})[0]);
    expect(chaves).toContain('branding');
    expect(chaves).toContain('modelSpecs');
  });

  it('coloca o documento da empresa DEPOIS do global, para ele vencer na mesclagem', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      '__base__',
      PrincipalModel.ROLE,
      { branding: { title: 'Acme' } } as never,
      0,
    );
    await tenantStorage.run({ tenantId: 'tnb' }, () =>
      methods.upsertConfig(
        PrincipalType.ROLE,
        '__base__',
        PrincipalModel.ROLE,
        { branding: { title: 'TNB' } } as never,
        0,
      ),
    );

    const configs = await tenantStorage.run({ tenantId: 'tnb' }, () =>
      methods.getApplicableConfigs([]),
    );

    expect(configs).toHaveLength(2);
    /* Documento global. Desde a correção da escrita (2026-09-21) ele nasce com
     * `tenantId: null` EXPLÍCITO, não com o campo ausente: a escrita sem empresa
     * no contexto passou a carregar `{ tenantId: null }` no filtro do upsert, e a
     * igualdade do filtro vai para o documento inserido. A leitura casa os dois
     * formatos (`{ tenantId: null }` pega null e ausente), então documentos
     * antigos sem o campo continuam sendo encontrados. */
    expect(configs[0].tenantId).toBeNull();
    expect(configs[configs.length - 1].tenantId).toBe('tnb');
  });

  it('não enxerga o documento de OUTRA empresa', async () => {
    await tenantStorage.run({ tenantId: 'tnb' }, () =>
      methods.upsertConfig(
        PrincipalType.ROLE,
        '__base__',
        PrincipalModel.ROLE,
        { modelSpecs: { list: [] } } as never,
        0,
      ),
    );

    const configs = await tenantStorage.run({ tenantId: 'tenante' }, () =>
      methods.getApplicableConfigs([]),
    );

    expect(configs.every((c) => c.tenantId !== 'tnb')).toBe(true);
  });

  it('sem contexto de tenant, devolve só o global (comportamento inalterado)', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      '__base__',
      PrincipalModel.ROLE,
      { branding: { title: 'Acme' } } as never,
      0,
    );
    await tenantStorage.run({ tenantId: 'tnb' }, () =>
      methods.upsertConfig(
        PrincipalType.ROLE,
        '__base__',
        PrincipalModel.ROLE,
        { modelSpecs: { list: [] } } as never,
        0,
      ),
    );

    const configs = await methods.getApplicableConfigs([]);

    expect(configs).toHaveLength(1);
    /* Documento global. Desde a correção da escrita (2026-09-21) ele nasce com
     * `tenantId: null` EXPLÍCITO, não com o campo ausente: a escrita sem empresa
     * no contexto passou a carregar `{ tenantId: null }` no filtro do upsert, e a
     * igualdade do filtro vai para o documento inserido. A leitura casa os dois
     * formatos (`{ tenantId: null }` pega null e ausente), então documentos
     * antigos sem o campo continuam sendo encontrados. */
    expect(configs[0].tenantId).toBeNull();
  });
});

describe('patchConfigFields', () => {
  it('atomically sets specific fields via $set', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { interface: { modelSelect: true, parameters: true } },
      10,
    );

    const result = await methods.patchConfigFields(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { 'interface.modelSelect': false },
      10,
    );

    const overrides = result!.overrides as Record<string, unknown>;
    const iface = overrides.interface as Record<string, unknown>;
    expect(iface.modelSelect).toBe(false);
    expect(iface.parameters).toBe(true);
  });

  it('creates a config if none exists (upsert)', async () => {
    const result = await methods.patchConfigFields(
      PrincipalType.ROLE,
      'newrole',
      PrincipalModel.ROLE,
      { 'interface.modelSelect': false },
      10,
    );

    expect(result).toBeTruthy();
    expect(result!.principalId).toBe('newrole');
  });

  it('clears tombstones for patched paths and their ancestors', async () => {
    await methods.tombstoneConfigField(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      'mcpServers.github',
      10,
    );

    const result = await methods.patchConfigFields(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { 'mcpServers.github.url': 'https://scoped.example.com' },
      10,
    );

    expect(result!.tombstones).not.toContain('mcpServers.github');
  });

  it('does not clear a whole-section tombstone when patching a nested path', async () => {
    await methods.tombstoneConfigField(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      'mcpServers',
      10,
    );

    const result = await methods.patchConfigFields(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { 'mcpServers.github.url': 'https://scoped.example.com' },
      10,
    );

    expect(result!.tombstones).toContain('mcpServers');
  });
});

describe('tombstoneConfigField', () => {
  it('adds a tombstone and removes the overridden subtree', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      {
        mcpServers: {
          github: {
            type: 'streamable-http',
            url: 'https://github.example.com',
          },
          slack: {
            type: 'streamable-http',
            url: 'https://slack.example.com',
          },
        },
      },
      10,
    );

    const result = await methods.tombstoneConfigField(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      'mcpServers.github',
      10,
    );
    const overrides = result!.overrides as Record<string, unknown>;
    const mcpServers = overrides.mcpServers as Record<string, unknown>;

    expect(result!.tombstones).toContain('mcpServers.github');
    expect(mcpServers.github).toBeUndefined();
    expect(mcpServers.slack).toEqual({
      type: 'streamable-http',
      url: 'https://slack.example.com',
    });
  });

  it('creates a config if none exists', async () => {
    const result = await methods.tombstoneConfigField(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      'mcpServers.github',
      10,
    );

    expect(result).toBeTruthy();
    expect(result!.tombstones).toContain('mcpServers.github');
  });

  it('preserves inactive configs when adding a tombstone', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, 'admin', PrincipalModel.ROLE, {}, 10);
    await methods.toggleConfigActive(PrincipalType.ROLE, 'admin', false);

    const result = await methods.tombstoneConfigField(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      'mcpServers.github',
      10,
    );

    expect(result!.isActive).toBe(false);
    expect(result!.tombstones).toContain('mcpServers.github');
  });
});

describe('upsertConfig', () => {
  it('preserves tombstones when replacing overrides', async () => {
    await methods.tombstoneConfigField(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      'mcpServers.github',
      10,
    );

    const result = await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { interface: { modelSelect: false } },
      10,
    );

    expect(result!.tombstones).toContain('mcpServers.github');
  });
});

describe('unsetConfigField', () => {
  it('removes a field from overrides via $unset', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { interface: { modelSelect: false, parameters: false } },
      10,
    );

    const result = await methods.unsetConfigField(
      PrincipalType.ROLE,
      'admin',
      'interface.modelSelect',
    );
    const overrides = result!.overrides as Record<string, unknown>;
    const iface = overrides.interface as Record<string, unknown>;
    expect(iface.modelSelect).toBeUndefined();
    expect(iface.parameters).toBe(false);
  });

  it('returns null for non-existent config', async () => {
    const result = await methods.unsetConfigField(PrincipalType.ROLE, 'ghost', 'a.b');
    expect(result).toBeNull();
  });

  it('clears tombstones for the reset path and descendants', async () => {
    await methods.tombstoneConfigField(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      'mcpServers.github',
      10,
    );

    const result = await methods.unsetConfigField(PrincipalType.ROLE, 'admin', 'mcpServers.github');

    expect(result!.tombstones).not.toContain('mcpServers.github');
  });
});

describe('deleteConfig', () => {
  it('deletes and returns the config', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, 'admin', PrincipalModel.ROLE, {}, 10);
    const deleted = await methods.deleteConfig(PrincipalType.ROLE, 'admin');
    expect(deleted).toBeTruthy();

    const found = await methods.findConfigByPrincipal(PrincipalType.ROLE, 'admin');
    expect(found).toBeNull();
  });

  it('returns null when deleting non-existent config', async () => {
    const result = await methods.deleteConfig(PrincipalType.ROLE, 'ghost');
    expect(result).toBeNull();
  });
});

describe('toggleConfigActive', () => {
  it('deactivates an active config', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, 'admin', PrincipalModel.ROLE, {}, 10);

    const result = await methods.toggleConfigActive(PrincipalType.ROLE, 'admin', false);
    expect(result!.isActive).toBe(false);
  });

  it('reactivates an inactive config', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, 'admin', PrincipalModel.ROLE, {}, 10);
    await methods.toggleConfigActive(PrincipalType.ROLE, 'admin', false);

    const result = await methods.toggleConfigActive(PrincipalType.ROLE, 'admin', true);
    expect(result!.isActive).toBe(true);
  });
});

/**
 * ESCRITA de Config sem empresa no contexto — o bug crítico de 2026-09-14.
 *
 * `Config` é registrado SEM `allowGlobal`, e o plugin de isolamento não injeta
 * filtro nenhum quando não há empresa no contexto. Cada empresa tem seu próprio
 * documento com o MESMO `principalType`/`principalId`, então a escrita de um admin
 * verdadeiramente global casava com o PRIMEIRO documento que o Mongo encontrasse —
 * qualquer empresa, não determinístico. Em produção, salvar a aba Exibição como
 * admin global sobrescreveu o Config da Tenante em vez de criar o global.
 *
 * Critério de aceite: todo teste deste bloco tem que ficar VERMELHO se o recorte
 * `tenantId: null` sair de qualquer uma das cinco funções de escrita.
 */
describe('escrita de Config sem empresa no contexto (admin global)', () => {
  const PRINCIPAL = { type: PrincipalType.ROLE, id: '__base__' };

  /** Dois documentos de empresas diferentes para o MESMO principal. */
  async function seedDuasEmpresas() {
    await tenantStorage.run({ tenantId: 'tenante' }, () =>
      methods.upsertConfig(
        PRINCIPAL.type,
        PRINCIPAL.id,
        PrincipalModel.ROLE,
        { branding: { title: 'Tenante' } } as never,
        0,
      ),
    );
    await tenantStorage.run({ tenantId: 'tnb' }, () =>
      methods.upsertConfig(
        PRINCIPAL.type,
        PRINCIPAL.id,
        PrincipalModel.ROLE,
        { branding: { title: 'TNB' } } as never,
        0,
      ),
    );
  }

  /** Lê direto da coleção, sem os métodos, para ver os documentos como estão. */
  const docsDoPrincipal = () =>
    mongoose.connection
      .collection('configs')
      .find({ principalType: PRINCIPAL.type, principalId: PRINCIPAL.id })
      .toArray();

  const tituloPorEmpresa = async () => {
    const docs = await docsDoPrincipal();
    return Object.fromEntries(
      docs.map((d) => [d.tenantId ?? '__global__', d.overrides?.branding?.title]),
    );
  };

  it('upsertConfig cria um TERCEIRO documento global, sem tocar nos das empresas', async () => {
    await seedDuasEmpresas();

    await methods.upsertConfig(
      PRINCIPAL.type,
      PRINCIPAL.id,
      PrincipalModel.ROLE,
      { branding: { title: 'Global' } } as never,
      0,
    );

    const docs = await docsDoPrincipal();
    expect(docs).toHaveLength(3);
    expect(await tituloPorEmpresa()).toEqual({
      tenante: 'Tenante',
      tnb: 'TNB',
      __global__: 'Global',
    });
  });

  it('grava tenantId NULL no documento global, não ausente nem string', async () => {
    await methods.upsertConfig(
      PRINCIPAL.type,
      PRINCIPAL.id,
      PrincipalModel.ROLE,
      { branding: { title: 'Global' } } as never,
      0,
    );

    const [doc] = await docsDoPrincipal();
    // `getApplicableConfigs` busca os globais por `{ tenantId: null }`, que casa
    // null E ausente — mas um `'undefined'` string quebraria a leitura em silêncio.
    expect(doc).toHaveProperty('tenantId');
    expect(doc.tenantId).toBeNull();
  });

  it('upsertConfig ATUALIZA o global existente em vez de criar outro', async () => {
    await seedDuasEmpresas();
    await methods.upsertConfig(
      PRINCIPAL.type,
      PRINCIPAL.id,
      PrincipalModel.ROLE,
      { branding: { title: 'Global v1' } } as never,
      0,
    );

    await methods.upsertConfig(
      PRINCIPAL.type,
      PRINCIPAL.id,
      PrincipalModel.ROLE,
      { branding: { title: 'Global v2' } } as never,
      0,
    );

    expect(await docsDoPrincipal()).toHaveLength(3);
    expect((await tituloPorEmpresa()).__global__).toBe('Global v2');
  });

  it('patchConfigFields atinge só o documento global', async () => {
    await seedDuasEmpresas();

    await methods.patchConfigFields(
      PRINCIPAL.type,
      PRINCIPAL.id,
      PrincipalModel.ROLE,
      { 'branding.title': 'Global' },
      0,
    );

    const docs = await docsDoPrincipal();
    expect(docs).toHaveLength(3);
    expect(await tituloPorEmpresa()).toEqual({
      tenante: 'Tenante',
      tnb: 'TNB',
      __global__: 'Global',
    });
  });

  it('unsetConfigField remove o campo só do documento global', async () => {
    await seedDuasEmpresas();
    await methods.upsertConfig(
      PRINCIPAL.type,
      PRINCIPAL.id,
      PrincipalModel.ROLE,
      { branding: { title: 'Global' } } as never,
      0,
    );

    await methods.unsetConfigField(PRINCIPAL.type, PRINCIPAL.id, 'branding.title');

    const titulos = await tituloPorEmpresa();
    expect(titulos.__global__).toBeUndefined();
    // As empresas não podem perder o próprio título.
    expect(titulos.tenante).toBe('Tenante');
    expect(titulos.tnb).toBe('TNB');
  });

  it('deleteConfig apaga só o documento global', async () => {
    await seedDuasEmpresas();
    await methods.upsertConfig(
      PRINCIPAL.type,
      PRINCIPAL.id,
      PrincipalModel.ROLE,
      { branding: { title: 'Global' } } as never,
      0,
    );

    await methods.deleteConfig(PRINCIPAL.type, PRINCIPAL.id);

    const docs = await docsDoPrincipal();
    expect(docs).toHaveLength(2);
    expect(docs.map((d) => d.tenantId).sort()).toEqual(['tenante', 'tnb']);
  });

  it('toggleConfigActive desativa só o documento global', async () => {
    await seedDuasEmpresas();
    await methods.upsertConfig(
      PRINCIPAL.type,
      PRINCIPAL.id,
      PrincipalModel.ROLE,
      { branding: { title: 'Global' } } as never,
      0,
    );

    await methods.toggleConfigActive(PRINCIPAL.type, PRINCIPAL.id, false);

    const docs = await docsDoPrincipal();
    const ativoPorEmpresa = Object.fromEntries(
      docs.map((d) => [d.tenantId ?? '__global__', d.isActive]),
    );
    expect(ativoPorEmpresa.__global__).toBe(false);
    expect(ativoPorEmpresa.tenante).toBe(true);
    expect(ativoPorEmpresa.tnb).toBe(true);
  });

  /* ── Regressão: o ator PRESO a uma empresa não pode mudar de comportamento ── */

  it('REGRESSÃO: ator preso a uma empresa escreve só no próprio documento', async () => {
    await seedDuasEmpresas();
    await methods.upsertConfig(
      PRINCIPAL.type,
      PRINCIPAL.id,
      PrincipalModel.ROLE,
      { branding: { title: 'Global' } } as never,
      0,
    );

    await tenantStorage.run({ tenantId: 'tnb' }, () =>
      methods.upsertConfig(
        PRINCIPAL.type,
        PRINCIPAL.id,
        PrincipalModel.ROLE,
        { branding: { title: 'TNB v2' } } as never,
        0,
      ),
    );

    expect(await tituloPorEmpresa()).toEqual({
      tenante: 'Tenante',
      tnb: 'TNB v2',
      __global__: 'Global',
    });
  });

  it('REGRESSÃO: ator preso a uma empresa NÃO apaga o documento global', async () => {
    await methods.upsertConfig(
      PRINCIPAL.type,
      PRINCIPAL.id,
      PrincipalModel.ROLE,
      { branding: { title: 'Global' } } as never,
      0,
    );
    await tenantStorage.run({ tenantId: 'tnb' }, () =>
      methods.upsertConfig(
        PRINCIPAL.type,
        PRINCIPAL.id,
        PrincipalModel.ROLE,
        { branding: { title: 'TNB' } } as never,
        0,
      ),
    );

    await tenantStorage.run({ tenantId: 'tnb' }, () =>
      methods.deleteConfig(PRINCIPAL.type, PRINCIPAL.id),
    );

    const docs = await docsDoPrincipal();
    expect(docs).toHaveLength(1);
    expect(docs[0].tenantId).toBeNull();
  });

  it('a escrita global fica visível para a leitura global', async () => {
    await seedDuasEmpresas();
    await methods.upsertConfig(
      PRINCIPAL.type,
      PRINCIPAL.id,
      PrincipalModel.ROLE,
      { branding: { title: 'Global' } } as never,
      0,
    );

    // Fecha o ciclo: escreveu global, e `getApplicableConfigs` sem empresa lê só
    // esse documento — é o contrato que a tela de Exibição depende.
    const configs = await methods.getApplicableConfigs([]);

    expect(configs).toHaveLength(1);
    expect((configs[0].overrides as { branding?: { title?: string } }).branding?.title).toBe(
      'Global',
    );
  });
});

/**
 * Alvo EXPLÍCITO de escrita (B-D1).
 *
 * O alvo derivado do contexto ALS não consegue expressar "admin global gravando
 * no documento da empresa X", e para o admin global PROMOVIDO (que tem empresa no
 * contexto) derivava o alvo errado: gravava no documento da própria empresa
 * quando a intenção era o global.
 */
describe('escopo de escrita explícito', () => {
  const BASE = '__base__';

  async function semearDoisDocsDeEmpresa() {
    await tenantStorage.run({ tenantId: 'empresa-a' }, () =>
      methods.upsertConfig(
        PrincipalType.ROLE,
        BASE,
        PrincipalModel.ROLE,
        { interface: { modelSelect: false } },
        10,
      ),
    );
    await tenantStorage.run({ tenantId: 'empresa-b' }, () =>
      methods.upsertConfig(
        PrincipalType.ROLE,
        BASE,
        PrincipalModel.ROLE,
        { interface: { modelSelect: false } },
        10,
      ),
    );
  }

  it('alvo global explícito grava no doc global mesmo com empresa no contexto ALS', async () => {
    const resultado = await tenantStorage.run({ tenantId: 'empresa-a' }, () =>
      methods.upsertConfig(
        PrincipalType.ROLE,
        BASE,
        PrincipalModel.ROLE,
        { interface: { modelSelect: true } },
        10,
        undefined,
        undefined,
        { tenantId: null },
      ),
    );

    expect(resultado?.tenantId ?? null).toBeNull();
    const global = await mongoose.models.Config.findOne({
      principalType: PrincipalType.ROLE,
      principalId: BASE,
      tenantId: null,
    }).lean();
    expect(global).not.toBeNull();
  });

  /* A regressão que o #17 fechou, agora pelo caminho explícito: cada empresa tem
   * um documento com o MESMO par principalType+principalId, então uma escrita
   * global sem recorte casaria com o primeiro que o Mongo achasse. */
  it('REGRESSÃO: escrita global explícita não encosta em doc de empresa nenhuma', async () => {
    await semearDoisDocsDeEmpresa();

    await methods.upsertConfig(
      PrincipalType.ROLE,
      BASE,
      PrincipalModel.ROLE,
      { interface: { modelSelect: true } },
      10,
      undefined,
      undefined,
      { tenantId: null },
    );

    const docs = await mongoose.models.Config.find({
      principalType: PrincipalType.ROLE,
      principalId: BASE,
    }).lean<IConfig[]>();
    expect(docs).toHaveLength(3);
    for (const doc of docs) {
      const ehGlobal = doc.tenantId == null;
      expect(doc.overrides?.interface?.modelSelect).toBe(ehGlobal ? true : false);
    }
  });

  it('alvo de empresa explícito grava no doc daquela empresa, carimbado', async () => {
    const resultado = await methods.upsertConfig(
      PrincipalType.ROLE,
      BASE,
      PrincipalModel.ROLE,
      { interface: { modelSelect: true } },
      10,
      undefined,
      undefined,
      { tenantId: 'empresa-a' },
    );

    expect(resultado?.tenantId).toBe('empresa-a');
    const global = await mongoose.models.Config.findOne({
      principalType: PrincipalType.ROLE,
      principalId: BASE,
      tenantId: null,
    }).lean();
    expect(global).toBeNull();
  });

  it('alvo de empresa explícito não vaza para outra empresa', async () => {
    await semearDoisDocsDeEmpresa();

    await methods.patchConfigFields(
      PrincipalType.ROLE,
      BASE,
      PrincipalModel.ROLE,
      { 'interface.modelSelect': true },
      10,
      undefined,
      { tenantId: 'empresa-a' },
    );

    const a = await mongoose.models.Config.findOne({ tenantId: 'empresa-a' }).lean<IConfig>();
    const b = await mongoose.models.Config.findOne({ tenantId: 'empresa-b' }).lean<IConfig>();
    expect(a?.overrides?.interface?.modelSelect).toBe(true);
    expect(b?.overrides?.interface?.modelSelect).toBe(false);
  });

  it('deleteConfig com alvo de empresa apaga só o doc daquela empresa', async () => {
    await semearDoisDocsDeEmpresa();

    await methods.deleteConfig(PrincipalType.ROLE, BASE, undefined, undefined, {
      tenantId: 'empresa-a',
    });

    expect(await mongoose.models.Config.findOne({ tenantId: 'empresa-a' }).lean()).toBeNull();
    expect(await mongoose.models.Config.findOne({ tenantId: 'empresa-b' }).lean()).not.toBeNull();
  });

  /* Fallback: é o que mantém intactas as três cascatas de exclusão
   * (`groups.ts`, `roles.ts`, `users.ts`), que chamam `deleteConfig` sem alvo. */
  it('sem alvo explícito, o comportamento de hoje é preservado (cascatas)', async () => {
    await semearDoisDocsDeEmpresa();

    await tenantStorage.run({ tenantId: 'empresa-a' }, () =>
      methods.deleteConfig(PrincipalType.ROLE, BASE),
    );

    expect(await mongoose.models.Config.findOne({ tenantId: 'empresa-a' }).lean()).toBeNull();
    expect(await mongoose.models.Config.findOne({ tenantId: 'empresa-b' }).lean()).not.toBeNull();
  });

  it('cascata do admin global (sem empresa no ALS) cai só no doc global', async () => {
    await semearDoisDocsDeEmpresa();
    await methods.upsertConfig(
      PrincipalType.ROLE,
      BASE,
      PrincipalModel.ROLE,
      { interface: { modelSelect: true } },
      10,
      undefined,
      undefined,
      { tenantId: null },
    );

    await methods.deleteConfig(PrincipalType.ROLE, BASE);

    expect(
      await mongoose.models.Config.findOne({
        principalType: PrincipalType.ROLE,
        principalId: BASE,
        tenantId: null,
      }).lean(),
    ).toBeNull();
    expect(await mongoose.models.Config.findOne({ tenantId: 'empresa-a' }).lean()).not.toBeNull();
    expect(await mongoose.models.Config.findOne({ tenantId: 'empresa-b' }).lean()).not.toBeNull();
  });
});

/**
 * Leitura com alvo explícito (Parte A).
 *
 * A política do painel mora no documento GLOBAL e é lida por atores de empresa.
 * Sem alvo explícito, o plugin de isolamento injeta o filtro da empresa e a
 * leitura devolve o doc DELA — que é exatamente o caminho por onde um admin de
 * empresa forjaria a própria liberação.
 */
describe('leitura com alvo explícito', () => {
  const BASE = '__base__';

  beforeEach(async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      BASE,
      PrincipalModel.ROLE,
      { interface: { modelSelect: true } },
      10,
      undefined,
      undefined,
      { tenantId: null },
    );
    await methods.upsertConfig(
      PrincipalType.ROLE,
      BASE,
      PrincipalModel.ROLE,
      { interface: { modelSelect: false } },
      10,
      undefined,
      undefined,
      { tenantId: 'empresa-a' },
    );
  });

  it('ANTI-BYPASS: ator de empresa lê o doc GLOBAL quando o alvo é explícito', async () => {
    const lido = await tenantStorage.run({ tenantId: 'empresa-a' }, () =>
      methods.findConfigByPrincipal(PrincipalType.ROLE, BASE, undefined, undefined, {
        tenantId: null,
      }),
    );

    expect(lido?.tenantId ?? null).toBeNull();
    expect(lido?.overrides?.interface?.modelSelect).toBe(true);
  });

  /* O contraste que dá sentido ao teste acima: sem alvo, o mesmo ator lê o doc da
   * própria empresa. É o comportamento correto para todo o resto, e o errado para
   * a política. */
  it('sem alvo explícito, o mesmo ator lê o doc da própria empresa', async () => {
    const lido = await tenantStorage.run({ tenantId: 'empresa-a' }, () =>
      methods.findConfigByPrincipal(PrincipalType.ROLE, BASE),
    );

    expect(lido?.tenantId).toBe('empresa-a');
    expect(lido?.overrides?.interface?.modelSelect).toBe(false);
  });

  it('alvo de empresa explícito lê aquela empresa, mesmo sem contexto ALS', async () => {
    const lido = await methods.findConfigByPrincipal(
      PrincipalType.ROLE,
      BASE,
      undefined,
      undefined,
      { tenantId: 'empresa-a' },
    );

    expect(lido?.tenantId).toBe('empresa-a');
  });

  it('alvo de empresa sem documento devolve null, não o global', async () => {
    const lido = await methods.findConfigByPrincipal(
      PrincipalType.ROLE,
      BASE,
      undefined,
      undefined,
      { tenantId: 'empresa-sem-doc' },
    );

    expect(lido).toBeNull();
  });
});

describe('expectEmpty atomic guard', () => {
  it('deleteConfig with expectEmpty matches and deletes an empty doc', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, 'admin', PrincipalModel.ROLE, {}, 10);

    const result = await methods.deleteConfig(PrincipalType.ROLE, 'admin', undefined, {
      expectEmpty: true,
    });
    expect(result).toBeTruthy();

    const remaining = await mongoose.models.Config.countDocuments({});
    expect(remaining).toBe(0);
  });

  it('deleteConfig with expectEmpty returns null when overrides is non-empty (doc preserved)', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { interface: { modelSelect: false } },
      10,
    );

    const result = await methods.deleteConfig(PrincipalType.ROLE, 'admin', undefined, {
      expectEmpty: true,
    });
    expect(result).toBeNull();

    const remaining = await mongoose.models.Config.countDocuments({});
    expect(remaining).toBe(1);
  });

  it('deleteConfig with expectEmpty returns null when tombstones is non-empty (doc preserved)', async () => {
    await mongoose.models.Config.create({
      principalType: PrincipalType.ROLE,
      principalId: 'admin',
      principalModel: PrincipalModel.ROLE,
      overrides: {},
      tombstones: ['endpoints.openai.apiKey'],
      priority: 10,
      isActive: true,
      configVersion: 1,
    });

    const result = await methods.deleteConfig(PrincipalType.ROLE, 'admin', undefined, {
      expectEmpty: true,
    });
    expect(result).toBeNull();

    const remaining = await mongoose.models.Config.countDocuments({});
    expect(remaining).toBe(1);
  });

  it('toggleConfigActive with expectEmpty matches and toggles an empty doc', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, 'admin', PrincipalModel.ROLE, {}, 10);

    const result = await methods.toggleConfigActive(PrincipalType.ROLE, 'admin', false, undefined, {
      expectEmpty: true,
    });
    expect(result).toBeTruthy();
    expect(result!.isActive).toBe(false);
  });

  it('toggleConfigActive with expectEmpty returns null on non-empty doc (isActive preserved)', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { interface: { modelSelect: false } },
      10,
    );

    const result = await methods.toggleConfigActive(PrincipalType.ROLE, 'admin', false, undefined, {
      expectEmpty: true,
    });
    expect(result).toBeNull();

    const doc = await methods.findConfigByPrincipal(PrincipalType.ROLE, 'admin');
    expect(doc!.isActive).toBe(true);
  });

  it('upsertConfig with expectEmpty inserts when no doc exists', async () => {
    const result = await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      {},
      10,
      undefined,
      { expectEmpty: true },
    );
    expect(result).toBeTruthy();
    expect(result!.principalId).toBe('admin');
  });

  it('upsertConfig with expectEmpty updates an empty existing doc', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, 'admin', PrincipalModel.ROLE, {}, 5);

    const result = await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      {},
      99,
      undefined,
      { expectEmpty: true },
    );
    expect(result).toBeTruthy();
    expect(result!.priority).toBe(99);
  });

  it('upsertConfig with preservePriority inserts with the requested priority', async () => {
    const result = await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      {},
      10,
      undefined,
      { expectEmpty: true, preservePriority: true },
    );

    expect(result).toBeTruthy();
    expect(result!.priority).toBe(10);
  });

  it('upsertConfig with preservePriority keeps an empty existing doc priority', async () => {
    await methods.upsertConfig(PrincipalType.ROLE, 'admin', PrincipalModel.ROLE, {}, 5);

    const result = await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      {},
      99,
      undefined,
      { expectEmpty: true, preservePriority: true },
    );

    expect(result).toBeTruthy();
    expect(result!.priority).toBe(5);
    expect(result!.configVersion).toBe(2);
  });

  it('upsertConfig with expectEmpty returns null when existing doc has non-empty overrides', async () => {
    await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      { interface: { modelSelect: false } },
      10,
    );

    const result = await methods.upsertConfig(
      PrincipalType.ROLE,
      'admin',
      PrincipalModel.ROLE,
      {},
      99,
      undefined,
      { expectEmpty: true },
    );
    expect(result).toBeNull();

    const doc = await methods.findConfigByPrincipal(PrincipalType.ROLE, 'admin');
    expect(doc!.priority).toBe(10);
    expect(Object.keys(doc!.overrides ?? {}).length).toBeGreaterThan(0);
  });
});
