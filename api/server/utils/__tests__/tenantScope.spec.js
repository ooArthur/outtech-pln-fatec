/**
 * `resolveTenantScope` — quem enxerga qual empresa.
 *
 * Função compartilhada por 6 rotas de leitura do painel (analytics ×4, budget
 * `GET /usage`, presence, conversations, users). Não tinha suíte própria: cada
 * rota testava o próprio comportamento, e a REGRA vivia sem teste direto. Um
 * ajuste aqui se propaga silenciosamente para todas.
 *
 * Critério de aceite: vermelho se um ator preso a uma empresa voltar a alcançar
 * outra por query param, e vermelho se o admin global com `crossTenantRead`
 * voltar a ser pinado na própria empresa.
 */

const { resolveTenantScope } = require('../tenantScope');

/** Só o que a função lê — não vale montar um Express inteiro para isto. */
const req = (user, query = {}) => ({ user, query });

describe('resolveTenantScope', () => {
  describe('ator sem empresa (admin global clássico)', () => {
    it('sem query devolve undefined, que significa "todas as empresas"', () => {
      expect(resolveTenantScope(req({ id: 'a' }))).toBeUndefined();
    });

    it('escolhe a empresa pedida quando o slug é válido', () => {
      expect(resolveTenantScope(req({ id: 'a' }, { tenantId: 'empresa-b' }))).toBe('empresa-b');
    });

    it('slug inválido degrada para "todas as empresas", não para erro', () => {
      // Quem quer 400 põe validação na frente — ver `validateTenantIdQuery`.
      expect(resolveTenantScope(req({ id: 'a' }, { tenantId: 'NAO VALE' }))).toBeUndefined();
    });

    it('array degrada para "todas as empresas"', () => {
      expect(
        resolveTenantScope(req({ id: 'a' }, { tenantId: ['empresa-a', 'empresa-b'] })),
      ).toBeUndefined();
    });
  });

  describe('ator preso a uma empresa (admin de empresa)', () => {
    it('devolve a própria empresa sem query', () => {
      expect(resolveTenantScope(req({ tenantId: 'empresa-a' }))).toBe('empresa-a');
    });

    it('SEGURANÇA: ignora ?tenantId= de outra empresa', () => {
      expect(resolveTenantScope(req({ tenantId: 'empresa-a' }, { tenantId: 'empresa-b' }))).toBe(
        'empresa-a',
      );
    });

    it('ignora a query mesmo quando o slug é inválido', () => {
      expect(resolveTenantScope(req({ tenantId: 'empresa-a' }, { tenantId: 'NAO VALE' }))).toBe(
        'empresa-a',
      );
    });

    it('crossTenantRead: false explícito continua pinado', () => {
      expect(resolveTenantScope(req({ tenantId: 'empresa-a', crossTenantRead: false }))).toBe(
        'empresa-a',
      );
    });
  });

  describe('admin global com crossTenantRead (tenantId próprio + leitura ampla)', () => {
    /* Shape documentado no schema (`packages/data-schemas/src/schema/user.ts`):
     * lê todas as empresas, escreve só na própria. A função pinava esse ator pelo
     * `tenantId` dele e apagava metade do contrato — perda silenciosa de visão,
     * com a tela mostrando uma contagem menor e plausível. */
    const globalAdmin = { tenantId: 'empresa-a', crossTenantRead: true };

    it('sem query vê TODAS as empresas, não só a própria', () => {
      expect(resolveTenantScope(req(globalAdmin))).toBeUndefined();
    });

    it('pode escolher outra empresa por query', () => {
      expect(resolveTenantScope(req(globalAdmin, { tenantId: 'empresa-b' }))).toBe('empresa-b');
    });

    it('pode escolher a própria empresa por query', () => {
      expect(resolveTenantScope(req(globalAdmin, { tenantId: 'empresa-a' }))).toBe('empresa-a');
    });

    it('slug inválido volta a "todas as empresas"', () => {
      expect(resolveTenantScope(req(globalAdmin, { tenantId: 'NAO VALE' }))).toBeUndefined();
    });

    it('só a flag, sem tenantId, segue sendo admin global comum', () => {
      expect(resolveTenantScope(req({ crossTenantRead: true }))).toBeUndefined();
    });
  });

  describe('degradação', () => {
    it('request sem query não estoura', () => {
      expect(resolveTenantScope({ user: { tenantId: 'empresa-a' } })).toBe('empresa-a');
      expect(resolveTenantScope({ user: { id: 'a' } })).toBeUndefined();
    });

    it('request sem user não estoura', () => {
      expect(resolveTenantScope({ query: { tenantId: 'empresa-b' } })).toBe('empresa-b');
      expect(resolveTenantScope({})).toBeUndefined();
    });
  });
});
