const { resolvePresenceScope } = require('./presence');
const { resolveTenantScope } = require('~/server/utils/tenantScope');

/**
 * Equivalência entre `resolvePresenceScope` e `resolveTenantScope`.
 *
 * Diferente do resto do plano de débitos, aqui a duplicação é de **lógica de
 * autorização**: as duas funções decidiam a fronteira de empresa com o mesmo código
 * copiado. Colapsar uma na outra só é aceitável se for provadamente neutro, então esta spec
 * existe antes da troca e compara as duas semânticas caso a caso.
 *
 * `LEGACY_PRESENCE_SCOPE` é a implementação anterior de `resolvePresenceScope`, copiada
 * verbatim. Ciclo de vida: é prova de migração. No dia em que a fronteira de empresa mudar
 * de propósito, esta referência para de valer e deve ser removida junto com o bloco de
 * equivalência — a partir dali "igual ao que era" deixa de ser a propriedade desejada.
 */
function LEGACY_PRESENCE_SCOPE(req) {
  const actorTenant = req.user?.tenantId;
  if (actorTenant) {
    return { tenantId: actorTenant, aggregate: false };
  }
  const q = req.query?.tenantId;
  const requested = typeof q === 'string' ? q.trim() : '';
  const { isValidTenantId } = require('@librechat/data-schemas');
  if (requested && isValidTenantId(requested)) {
    return { tenantId: requested, aggregate: false };
  }
  return { tenantId: null, aggregate: true };
}

/**
 * Matriz de requests que cobre cada ramo da fronteira: ator preso, ator global, filtro
 * válido, inválido, vazio, repetido (array) e ausente.
 */
const CASES = [
  ['ator preso, sem filtro', { user: { tenantId: 'tnb' }, query: {} }],
  [
    'ator preso ignora filtro de outra empresa',
    { user: { tenantId: 'tnb' }, query: { tenantId: 'tna' } },
  ],
  ['ator preso ignora filtro inválido', { user: { tenantId: 'tnb' }, query: { tenantId: 'TNA!' } }],
  [
    'ator preso ignora filtro repetido',
    { user: { tenantId: 'tnb' }, query: { tenantId: ['a', 'b'] } },
  ],
  ['global sem filtro', { user: {}, query: {} }],
  ['global com filtro válido', { user: {}, query: { tenantId: 'tna' } }],
  ['global com filtro válido e espaços', { user: {}, query: { tenantId: '  tna  ' } }],
  ['global com filtro em maiúsculas', { user: {}, query: { tenantId: 'TNA' } }],
  ['global com caractere proibido', { user: {}, query: { tenantId: 'tna/../tnb' } }],
  ['global com filtro longo demais', { user: {}, query: { tenantId: 'g'.repeat(65) } }],
  ['global com filtro só de espaços', { user: {}, query: { tenantId: '   ' } }],
  ['global com filtro repetido (array)', { user: {}, query: { tenantId: ['a', 'b'] } }],
  ['global com filtro numérico', { user: {}, query: { tenantId: 42 } }],
  ['sem ator', { query: {} }],
  [
    'tenantId do ator vazio cai para global',
    { user: { tenantId: '' }, query: { tenantId: 'tna' } },
  ],
];

describe('resolvePresenceScope — equivalência com a semântica anterior', () => {
  it.each(CASES)('%s', (_name, req) => {
    expect(resolvePresenceScope(req)).toEqual(LEGACY_PRESENCE_SCOPE(req));
  });

  /* A varredura acima só tem valor se realmente exercitar os dois lados da fronteira: sem
   * isto, uma matriz que por acidente só tivesse casos agregados passaria vazia. */
  it('a matriz cobre escopo preso e escopo agregado', () => {
    const results = CASES.map(([, req]) => LEGACY_PRESENCE_SCOPE(req));

    expect(results.some((r) => r.aggregate === true)).toBe(true);
    expect(results.some((r) => r.aggregate === false)).toBe(true);
  });
});

describe('resolvePresenceScope — coerência com resolveTenantScope', () => {
  /**
   * A propriedade que o wrapper passa a garantir por construção: a empresa escolhida pela
   * presença é **sempre** a mesma que analytics e budget escolheriam para o mesmo request.
   * Uma divergência aqui significaria fronteira de empresa diferente entre as abas.
   */
  it.each(CASES)('%s escolhe a mesma empresa que analytics/budget', (_name, req) => {
    const scope = resolvePresenceScope(req);
    const shared = resolveTenantScope(req);

    expect(scope.tenantId).toBe(shared ?? null);
    expect(scope.aggregate).toBe(shared === undefined);
  });

  /* `aggregate` é o único sinal exclusivo da presença: ele existe porque só essa rota
   * devolve o consolidado por empresa quando ninguém filtrou. */
  it('só libera o consolidado quando não há empresa resolvida', () => {
    expect(resolvePresenceScope({ user: {}, query: {} })).toEqual({
      tenantId: null,
      aggregate: true,
    });
    expect(resolvePresenceScope({ user: { tenantId: 'tnb' }, query: {} })).toEqual({
      tenantId: 'tnb',
      aggregate: false,
    });
  });

  /* Nenhum caso da matriz omite `query`, porque essa forma nunca chega de um request
   * Express real. Mas o helper é exportado e chamado direto, e a versão anterior de
   * `resolvePresenceScope` tolerava a ausência com `?.` — o wrapper não pode ser menos
   * defensivo do que aquilo que substituiu. Degradar para "sem filtro" não amplia acesso:
   * ator preso já retornou antes, e para ator sem empresa "sem query" sempre significou
   * todas as empresas. */
  it('tolera um request sem `query`, como a implementação anterior', () => {
    expect(resolvePresenceScope({ user: {} })).toEqual({ tenantId: null, aggregate: true });
    expect(resolvePresenceScope({ user: { tenantId: 'tnb' } })).toEqual({
      tenantId: 'tnb',
      aggregate: false,
    });
    expect(resolveTenantScope({ user: {} })).toBeUndefined();
  });

  /* Regressão de fronteira, escrita como afirmação de segurança e não como detalhe de
   * implementação: nenhum request de ator preso pode terminar em consolidado ou em outra
   * empresa, por mais malformado que seja o filtro. */
  it('nunca deixa um ator preso escapar da própria empresa', () => {
    const pinned = [
      { tenantId: 'tna' },
      { tenantId: 'TNA' },
      { tenantId: ['tna', 'tnb'] },
      { tenantId: '' },
      {},
    ];

    for (const query of pinned) {
      expect(resolvePresenceScope({ user: { tenantId: 'tnb' }, query })).toEqual({
        tenantId: 'tnb',
        aggregate: false,
      });
    }
  });
});
