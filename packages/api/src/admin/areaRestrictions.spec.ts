import {
  PANEL_AREAS,
  RESERVED_SECTION,
  decideSection,
  decideSections,
  hiddenSectionsFor,
  resolveRestrictions,
  verdictForFieldPath,
  verdictForSection,
} from './areaRestrictions';

const TUDO_RESTRITO = resolveRestrictions(undefined);
const TUDO_LIBERADO = resolveRestrictions({
  configuration: false,
  sso: false,
  branding: false,
  models_display: false,
});

const tenant = (restrictions = TUDO_RESTRITO) => ({ isGlobal: false, restrictions });
const global = (restrictions = TUDO_RESTRITO) => ({ isGlobal: true, restrictions });

describe('verdictForSection', () => {
  it('mapeia as seções com área dedicada', () => {
    expect(verdictForSection('ssoProviders')).toEqual({ kind: 'area', area: 'sso' });
    expect(verdictForSection('branding')).toEqual({ kind: 'area', area: 'branding' });
    expect(verdictForSection('modelSpecs')).toEqual({ kind: 'area', area: 'models_display' });
  });

  it('costTracking é sempre permitido: é dado da própria empresa', () => {
    expect(verdictForSection('costTracking')).toEqual({ kind: 'allowed' });
  });

  it('adminPanel é reservado', () => {
    expect(verdictForSection(RESERVED_SECTION)).toEqual({
      kind: 'reserved',
      section: RESERVED_SECTION,
    });
  });

  /* Fail-closed: seção nova de um upgrade de schema nasce restrita, não liberada
   * para todas as empresas. */
  it('seção desconhecida cai no catch-all configuration', () => {
    expect(verdictForSection('interface')).toEqual({ kind: 'area', area: 'configuration' });
    expect(verdictForSection('secaoQueAindaNaoExiste')).toEqual({
      kind: 'area',
      area: 'configuration',
    });
  });

  it('resolve a partir do caminho de campo', () => {
    expect(verdictForFieldPath('branding.title')).toEqual({ kind: 'area', area: 'branding' });
    expect(verdictForFieldPath('costTracking.currency')).toEqual({ kind: 'allowed' });
  });

  /* Caixa diferente não é a mesma seção: `Branding` não pode escapar do registro
   * de `branding` e cair no catch-all com outra decisão. Cai em configuration,
   * que também é restrito — o importante é NÃO virar permitido. */
  it('caixa diferente não vira permitido', () => {
    expect(decideSection('BRANDING', tenant()).allowed).toBe(false);
    expect(decideSection('CostTracking', tenant()).allowed).toBe(false);
  });
});

describe('resolveRestrictions', () => {
  it('ausente ⇒ tudo restrito', () => {
    for (const area of PANEL_AREAS) {
      expect(TUDO_RESTRITO[area]).toBe(true);
    }
  });

  it('só false explícito libera', () => {
    const r = resolveRestrictions({ sso: false, branding: true, configuration: null });
    expect(r.sso).toBe(false);
    expect(r.branding).toBe(true);
    expect(r.configuration).toBe(true);
    expect(r.models_display).toBe(true);
  });

  it('valor malformado ⇒ restrito', () => {
    for (const lixo of ['false', 0, [], 'nao', null, undefined]) {
      expect(resolveRestrictions({ sso: lixo }).sso).toBe(true);
    }
  });

  it('documento inteiro malformado ⇒ tudo restrito', () => {
    for (const lixo of [null, undefined, 'x', 42, []]) {
      const r = resolveRestrictions(lixo);
      for (const area of PANEL_AREAS) {
        expect(r[area]).toBe(true);
      }
    }
  });
});

describe('decideSection', () => {
  it('admin de empresa é barrado nas áreas restritas, com a área na resposta', () => {
    expect(decideSection('ssoProviders', tenant())).toEqual({ allowed: false, area: 'sso' });
    expect(decideSection('branding', tenant())).toEqual({ allowed: false, area: 'branding' });
    expect(decideSection('interface', tenant())).toEqual({
      allowed: false,
      area: 'configuration',
    });
  });

  it('admin de empresa passa quando a área está liberada', () => {
    expect(decideSection('ssoProviders', tenant(TUDO_LIBERADO)).allowed).toBe(true);
  });

  it('admin de empresa sempre passa em costTracking, mesmo com tudo restrito', () => {
    expect(decideSection('costTracking', tenant()).allowed).toBe(true);
  });

  it('admin global passa nas áreas restritas', () => {
    for (const secao of ['ssoProviders', 'branding', 'modelSpecs', 'interface']) {
      expect(decideSection(secao, global()).allowed).toBe(true);
    }
  });

  /* A política tem endpoint próprio, com validação estrita e auditoria. Ninguém
   * a grava pelo caminho genérico — nem o admin global. */
  it('adminPanel é barrado para TODOS, inclusive o admin global', () => {
    expect(decideSection(RESERVED_SECTION, tenant())).toEqual({
      allowed: false,
      reserved: true,
      reservedSection: RESERVED_SECTION,
    });
    expect(decideSection(RESERVED_SECTION, global())).toEqual({
      allowed: false,
      reserved: true,
      reservedSection: RESERVED_SECTION,
    });
  });
});

describe('decideSections', () => {
  it('nega o lote inteiro quando uma entrada é barrada', () => {
    expect(decideSections(['costTracking', 'ssoProviders'], tenant())).toEqual({
      allowed: false,
      area: 'sso',
    });
  });

  it('libera o lote quando todas passam', () => {
    expect(decideSections(['costTracking'], tenant()).allowed).toBe(true);
  });

  it('lote vazio é permitido', () => {
    expect(decideSections([], tenant()).allowed).toBe(true);
  });

  it('adminPanel escondido no meio de um lote válido derruba o lote', () => {
    expect(decideSections(['costTracking', RESERVED_SECTION], tenant())).toEqual({
      allowed: false,
      reserved: true,
      reservedSection: RESERVED_SECTION,
    });
  });
});

describe('hiddenSectionsFor', () => {
  it('lista o que a leitura do admin de empresa deve omitir', () => {
    expect(
      hiddenSectionsFor(['costTracking', 'branding', 'ssoProviders', 'interface'], tenant()),
    ).toEqual(['branding', 'ssoProviders', 'interface']);
  });

  it('para o admin global só a seção reservada é omitida', () => {
    expect(hiddenSectionsFor(['costTracking', 'branding', RESERVED_SECTION], global())).toEqual([
      RESERVED_SECTION,
    ]);
  });
});
