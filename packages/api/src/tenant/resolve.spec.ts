import type { TenantResolveConfig } from './resolve';
import {
  getKnownTenantIds,
  resolveTenant,
  parseTenantGroupMap,
  isSingleTenantMode,
} from './resolve';

/**
 * O mapa REAL de produção (Acme). Os nomes são os grupos que existem no
 * Entra e os valores são os `tenantId` que existem no banco
 * (`db.users.distinct('tenantId')` → `[null, tna, tenantf, tenante, tnb, tnc]`).
 *
 * Note que dois grupos NÃO batem com o nome: `All_Users_Holding` é a empresa
 * `tna` e `All_User_Tnc` é `tnc`. É por isso que o degrau de grupo é um
 * mapa explícito e não um padrão que deriva o slug do nome.
 */
const PROD_GROUP_MAP = JSON.stringify({
  All_Users_SBT: 'tnb',
  All_Users_Tenantf: 'tenantf',
  All_Users_Tenante: 'tenante',
  All_Users_Holding: 'tna',
  All_User_Tnc: 'tnc',
});

const config: TenantResolveConfig = {
  domainMap: { 'tnb.com.br': 'tnb', 'tna.com.br': 'tna' },
  groupMap: parseTenantGroupMap(PROD_GROUP_MAP),
};

describe('resolveTenant', () => {
  it('o tenantId já gravado vence tudo', () => {
    const result = resolveTenant(
      { currentTenantId: 'tenante', email: 'a@tnb.com.br', groupNames: ['All_Users_Tenantf'] },
      config,
    );
    expect(result).toEqual({ tenantId: 'tenante', source: 'existing' });
  });

  it('cai para o domínio quando não há tenantId', () => {
    const result = resolveTenant({ email: 'a@TNB.com.br' }, config);
    expect(result).toEqual({ tenantId: 'tnb', source: 'domain' });
  });

  it('cai para o grupo quando o domínio não está no mapa', () => {
    const result = resolveTenant(
      { email: 'a@terceirizada.com', groupNames: ['All_Users_Tenantf'] },
      config,
    );
    expect(result).toEqual({ tenantId: 'tenantf', source: 'group' });
  });

  /* Os dois grupos cujo nome NÃO é o slug da empresa. Derivar do nome criaria
   * as empresas fantasma `holding` e `tnc_group` ao lado das reais `tna` e
   * `tnc`, partindo cada empresa em duas identidades — com números plausíveis
   * na tela, que é o que torna o erro perigoso. */
  it('mapeia All_Users_Holding para tna, não para holding', () => {
    const result = resolveTenant(
      { email: 'a@terceirizada.com', groupNames: ['All_Users_Holding'] },
      config,
    );
    expect(result).toEqual({ tenantId: 'tna', source: 'group' });
  });

  it('mapeia All_User_Tnc para tnc, não para tnc_group', () => {
    const result = resolveTenant(
      { email: 'a@terceirizada.com', groupNames: ['All_User_Tnc'] },
      config,
    );
    expect(result).toEqual({ tenantId: 'tnc', source: 'group' });
  });

  it('resolve os três grupos cujo nome coincide com o slug', () => {
    const cases: Array<[string, string]> = [
      ['All_Users_SBT', 'tnb'],
      ['All_Users_Tenantf', 'tenantf'],
      ['All_Users_Tenante', 'tenante'],
    ];
    for (const [groupName, tenantId] of cases) {
      expect(resolveTenant({ groupNames: [groupName] }, config)).toEqual({
        tenantId,
        source: 'group',
      });
    }
  });

  /* Grupo fora do mapa é grupo nenhum. Nunca um slug derivado do nome: um
   * grupo novo aparecendo no Entra tem que virar uma linha de configuração,
   * não uma empresa nova na tela. */
  it('não inventa empresa para grupo fora do mapa', () => {
    expect(resolveTenant({ groupNames: ['acme-gruposs-piloto'] }, config)).toEqual({
      tenantId: null,
      source: 'none',
    });
    expect(resolveTenant({ groupNames: ['All_Users_Novidade'] }, config)).toEqual({
      tenantId: null,
      source: 'none',
    });
    expect(resolveTenant({ groupNames: ['Time_Produto'] }, config)).toEqual({
      tenantId: null,
      source: 'none',
    });
  });

  /* Dois grupos de empresa é ambíguo: atribuir custo à empresa errada é pior
   * que não atribuir. */
  it('não resolve quando a pessoa está em dois grupos de empresa', () => {
    const result = resolveTenant(
      { email: 'a@terceirizada.com', groupNames: ['All_Users_SBT', 'All_Users_Holding'] },
      config,
    );
    expect(result).toEqual({ tenantId: null, source: 'none' });
  });

  /* Dois grupos que apontam para a MESMA empresa não são ambiguidade. */
  it('resolve quando os dois grupos apontam para a mesma empresa', () => {
    const twoNames: TenantResolveConfig = {
      domainMap: {},
      groupMap: parseTenantGroupMap('{"All_Users_Holding":"tna","Acme":"tna"}'),
    };
    expect(resolveTenant({ groupNames: ['All_Users_Holding', 'Acme'] }, twoNames)).toEqual({
      tenantId: 'tna',
      source: 'group',
    });
  });

  it('devolve none quando não há nada', () => {
    expect(resolveTenant({}, config)).toEqual({ tenantId: null, source: 'none' });
  });

  it('trata string vazia de tenantId como ausente', () => {
    expect(resolveTenant({ currentTenantId: '', email: 'a@tna.com.br' }, config)).toEqual({
      tenantId: 'tna',
      source: 'domain',
    });
  });
});

describe('parseTenantGroupMap', () => {
  it('devolve mapa vazio para vazio', () => {
    expect(parseTenantGroupMap('')).toEqual({});
    expect(parseTenantGroupMap(undefined)).toEqual({});
  });

  it('devolve mapa vazio para JSON inválido em vez de estourar', () => {
    expect(parseTenantGroupMap('{invalido')).toEqual({});
  });

  it('devolve mapa vazio para JSON que não é objeto', () => {
    expect(parseTenantGroupMap('["All_Users_SBT"]')).toEqual({});
    expect(parseTenantGroupMap('"tnb"')).toEqual({});
    expect(parseTenantGroupMap('null')).toEqual({});
  });

  /* O slug de empresa é canônico em minúsculas (`TENANT_ID_PATTERN`) e o nome
   * do grupo é escrito por gente no Entra: a caixa da configuração não pode
   * decidir se a empresa é encontrada. */
  it('rebaixa a caixa de chaves e valores', () => {
    const map = parseTenantGroupMap('{"All_Users_Holding":"TNA"}');
    expect(map).toEqual({ all_users_holding: 'tna' });
    expect(
      resolveTenant({ groupNames: ['ALL_USERS_HOLDING'] }, { domainMap: {}, groupMap: map }),
    ).toEqual({ tenantId: 'tna', source: 'group' });
  });

  it('descarta entradas cujo valor não é empresa', () => {
    expect(parseTenantGroupMap('{"a":"","b":null,"c":42,"d":{},"e":" tnb "}')).toEqual({
      e: 'tnb',
    });
  });
});

describe('getKnownTenantIds', () => {
  it('returns an empty list when both env values are absent', () => {
    expect(getKnownTenantIds({})).toEqual([]);
  });

  it('ignores malformed maps', () => {
    expect(
      getKnownTenantIds({
        TENANT_DOMAIN_MAP: '{invalid',
        TENANT_GROUP_MAP: '["tenant-a"]',
      }),
    ).toEqual([]);
  });

  it('returns the normalized, deduplicated and sorted union of valid values', () => {
    expect(
      getKnownTenantIds({
        TENANT_DOMAIN_MAP: '{"A.example.com":" Tenant-B ","b.example.com":"TENANT-A","bad":null}',
        TENANT_GROUP_MAP: '{"Group A":"tenant-a","Group C":"Tenant-C","blank":"   ","number":42}',
      }),
    ).toEqual(['tenant-a', 'tenant-b', 'tenant-c']);
  });
});

describe('isSingleTenantMode', () => {
  it('fica desligado por padrão — deploy multiempresa não muda nada sem opt-in', () => {
    expect(isSingleTenantMode({})).toBe(false);
  });

  it('só liga com "true" explícito', () => {
    expect(isSingleTenantMode({ SINGLE_TENANT_MODE: 'true' })).toBe(true);
    expect(isSingleTenantMode({ SINGLE_TENANT_MODE: ' TRUE ' })).toBe(true);
    for (const value of ['false', '1', 'yes', 'on', '']) {
      expect(isSingleTenantMode({ SINGLE_TENANT_MODE: value })).toBe(false);
    }
  });

  it('recusa conviver com mapa de empresas (domínio ou grupo)', () => {
    expect(() =>
      isSingleTenantMode({
        SINGLE_TENANT_MODE: 'true',
        TENANT_DOMAIN_MAP: '{"a.example.com":"tenant-a"}',
      }),
    ).toThrow(/incompatible/);
    expect(() =>
      isSingleTenantMode({
        SINGLE_TENANT_MODE: 'true',
        TENANT_GROUP_MAP: '{"Group A":"tenant-a"}',
      }),
    ).toThrow(/incompatible/);
  });

  it('com a chave desligada, mapa de empresas não é problema', () => {
    expect(isSingleTenantMode({ TENANT_DOMAIN_MAP: '{"a.example.com":"tenant-a"}' })).toBe(false);
  });
});
