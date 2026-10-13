import { decideSections, resolveRestrictions, RESERVED_SECTION } from './areaRestrictions';

/**
 * As operações de DOCUMENTO (PUT full-replace, DELETE, toggle) somam as seções JÁ
 * GRAVADAS ao gate — ver `secoesArmazenadas`/`denyIfDocumentRestricted` em
 * `config.ts`. Isso é correto para integridade, mas coloca a seção RESERVADA
 * dentro do lote assim que ela existe no documento.
 *
 * E ela passa a existir no documento global no primeiro toque em qualquer switch
 * de área: `panelPolicy.ts` grava `adminPanel.tenantAdminRestrictions` ali.
 *
 * Este arquivo fixa o comportamento nessa fronteira. Sem ele, a interação entre
 * "reservada para todos" e "somar o que já está gravado" fica sem cobertura.
 */
describe('seção reservada que JÁ ESTÁ gravada no documento', () => {
  const restrictions = resolveRestrictions(undefined);

  it('barra o lote quando a reservada entra por estar gravada, mesmo para o admin global', () => {
    /* Reproduz o lote real de um PUT na tela de Configuração, no documento global
     * que já tem uma política de áreas gravada. */
    const lote = ['configuration', 'interface', RESERVED_SECTION];

    const decision = decideSections(lote, { isGlobal: true, restrictions });

    expect(decision.allowed).toBe(false);
    expect(decision.reserved).toBe(true);
  });

  it('sem a reservada no lote, o admin global passa', () => {
    const decision = decideSections(['configuration', 'interface'], {
      isGlobal: true,
      restrictions,
    });

    expect(decision.allowed).toBe(true);
  });
});

describe('balance é reservado: o interruptor de orçamento não se grava pelo painel', () => {
  const restrictions = resolveRestrictions(undefined);

  /**
   * `getBalanceConfig` é `{...env, ...appConfig.balance}`: o banco vence a env
   * var. Com `balanceSchema.enabled` em `default(false)`, um save que arraste a
   * seção desliga todo o enforcement de gasto e `CHECK_BALANCE=true` deixa de
   * ter efeito — sem erro e sem sintoma até a fatura chegar.
   */
  it('barra a escrita em balance para o admin global', () => {
    const decision = decideSections(['balance'], { isGlobal: true, restrictions });

    expect(decision.allowed).toBe(false);
    expect(decision.reserved).toBe(true);
    expect(decision.reservedSection).toBe('balance');
  });

  it('barra a escrita em balance para o admin de empresa', () => {
    const decision = decideSections(['balance'], { isGlobal: false, restrictions });

    expect(decision.allowed).toBe(false);
    expect(decision.reserved).toBe(true);
  });

  it('barra o lote inteiro quando balance vem junto de seções legítimas', () => {
    /* É esta a forma do defeito: o ator quer salvar `interface` e a seção
     * `balance` vai de carona com o default do schema. */
    const decision = decideSections(['interface', 'balance'], { isGlobal: true, restrictions });

    expect(decision.allowed).toBe(false);
    expect(decision.reservedSection).toBe('balance');
  });

  it('identifica qual reservada barrou, para a mensagem não mentir', () => {
    expect(
      decideSections([RESERVED_SECTION], { isGlobal: true, restrictions }).reservedSection,
    ).toBe(RESERVED_SECTION);
    expect(decideSections(['balance'], { isGlobal: true, restrictions }).reservedSection).toBe(
      'balance',
    );
  });

  it('não barra seções vizinhas de nome parecido', () => {
    /* `balanceX`/`costTracking` não são `balance`: a reserva é por chave exata de
     * seção de topo, não por prefixo. */
    expect(decideSections(['costTracking'], { isGlobal: false, restrictions }).allowed).toBe(true);
    expect(decideSections(['balanceX'], { isGlobal: true, restrictions }).allowed).toBe(true);
  });
});

describe('a checagem de reservada não confunde herança do prototype', () => {
  const restrictions = resolveRestrictions(undefined);

  /**
   * `'constructor' in {}` é `true`. Com `in` no lugar de `Object.hasOwn`, nomes
   * herdados do `Object.prototype` seriam classificados como reservados e o
   * motivo do 400 interpolaria uma função. Falha fechado (nega mais), mas está
   * errado, e a mensagem vazaria detalhe de implementação.
   */
  it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf'])(
    'não trata "%s" como seção reservada',
    (nome) => {
      const decision = decideSections([nome], { isGlobal: true, restrictions });

      expect(decision.reserved).toBeUndefined();
      expect(decision.allowed).toBe(true);
    },
  );

  it('para o admin de empresa esses nomes caem no catch-all, não em reservada', () => {
    const decision = decideSections(['constructor'], { isGlobal: false, restrictions });

    expect(decision.reserved).toBeUndefined();
    expect(decision.area).toBe('configuration');
  });
});
