import { formatUsdAmount, formatRenewalDate, budgetUsagePct, formatUsagePct } from '../budget';

/**
 * O bug que estes testes existem para impedir: uma tela irmã deste produto
 * exibiu "R$ 25,00" para um valor de US$ 25 aplicando taxa 1 implícita, e só
 * foi pego por um teste que renderizava o SÍMBOLO da moeda. Por isso as
 * asserções abaixo checam o símbolo e o número juntos.
 */
describe('formatUsdAmount', () => {
  /** O Intl separa símbolo e número com espaço não-separável (U+00A0). */
  const norm = (s: string) => s.replace(/\u00A0/g, ' ');

  it('exibe em USD quando não há configuração de moeda', () => {
    expect(norm(formatUsdAmount(25))).toBe('US$ 25,00');
  });

  it('converte pela taxa configurada ao exibir em outra moeda', () => {
    const out = norm(formatUsdAmount(25, { currency: 'BRL', usdRate: 5.18 }));
    expect(out).toContain('R$');
    expect(out).toContain('129,50');
    /* A armadilha: taxa 1 produziria "R$ 25,00" — mesmo símbolo, número
     * errado. Um teste que só checasse o símbolo passaria. */
    expect(out).not.toContain('25,00');
  });

  it('degrada para USD quando a moeda não é USD e a taxa é inválida', () => {
    expect(norm(formatUsdAmount(25, { currency: 'BRL', usdRate: 0 }))).toBe('US$ 25,00');
    expect(norm(formatUsdAmount(25, { currency: 'BRL', usdRate: NaN as unknown as number }))).toBe(
      'US$ 25,00',
    );
    expect(
      norm(
        formatUsdAmount(25, { currency: 'BRL' } as unknown as {
          currency: string;
          usdRate: number;
        }),
      ),
    ).toBe('US$ 25,00');
  });

  it('formata zero sem esconder o símbolo da moeda', () => {
    expect(norm(formatUsdAmount(0))).toBe('US$ 0,00');
    expect(norm(formatUsdAmount(0, { currency: 'BRL', usdRate: 5.18 }))).toBe('R$ 0,00');
  });

  it('respeita o locale pedido', () => {
    expect(norm(formatUsdAmount(25, { currency: 'USD', usdRate: 1 }, 'en-US'))).toBe('$25.00');
  });
});

describe('formatRenewalDate', () => {
  it('usa o fuso da política, não o do navegador', () => {
    /* Renovação real: 1º de setembro, 00:00 em São Paulo = 03:00 UTC.
     * Lido com o fuso da política, é "1º de setembro". Lido com o fuso de
     * quem está no Havaí (UTC-10), o MESMO instante é 31 de agosto — é esse
     * o erro de um dia que se evita passando o `timeZone` explicitamente. */
    const instant = '2026-09-01T03:00:00.000Z';
    expect(formatRenewalDate(instant, 'America/Sao_Paulo')).toBe('1º de setembro');
    expect(formatRenewalDate(instant, 'Pacific/Honolulu')).toBe('31 de agosto');
  });

  it('escreve o dia 1 como "1º" em português', () => {
    expect(formatRenewalDate('2026-09-01T03:00:00.000Z', 'America/Sao_Paulo')).toMatch(/^1º /);
    expect(formatRenewalDate('2026-09-01T03:00:00.000Z', 'America/Sao_Paulo', 'en-US')).toBe(
      'September 1',
    );
  });

  it('devolve null para data ausente ou inválida', () => {
    expect(formatRenewalDate(null, 'UTC')).toBeNull();
    expect(formatRenewalDate(undefined, 'UTC')).toBeNull();
    expect(formatRenewalDate('não é data', 'UTC')).toBeNull();
  });
});

describe('budgetUsagePct', () => {
  it('calcula o percentual do teto consumido', () => {
    expect(budgetUsagePct({ budgetMode: true, limitUsd: 25, usedUsd: 20.5 })).toBe(82);
  });

  /** Sem orçamento não existe percentual: `null` é ilimitado, não 0. */
  it('devolve null quando não há teto (ilimitado)', () => {
    expect(budgetUsagePct({ budgetMode: false, limitUsd: null, usedUsd: null })).toBeNull();
    expect(budgetUsagePct(null)).toBeNull();
    expect(budgetUsagePct(undefined)).toBeNull();
  });

  /** Teto zero: dividir por zero daria Infinity% ou NaN%. */
  it('devolve null quando o teto é zero', () => {
    expect(budgetUsagePct({ budgetMode: true, limitUsd: 0, usedUsd: 0 })).toBeNull();
  });
});

/**
 * O percentual é o campo que mais fácil vira mentira. Este produto já exibiu
 * `0%`, `Infinity%` e `R$ 25,00` para US$ 25 no mesmo dia.
 */
describe('formatUsagePct', () => {
  it('mede o percentual a partir do gasto real', () => {
    expect(formatUsagePct(20.5, 25)).toBe('82');
    expect(formatUsagePct(12.5, 25)).toBe('50');
    expect(formatUsagePct(24.75, 25)).toBe('99');
  });

  it('crava "100" quando o teto foi de fato consumido', () => {
    expect(formatUsagePct(25, 25)).toBe('100');
  });

  /* Teto reduzido depois do gasto: acima de 100 continua sendo 100, não 112. */
  it('não passa de 100 quando o gasto excede o teto', () => {
    expect(formatUsagePct(28, 25)).toBe('100');
  });

  /**
   * A regra nas DUAS direções. `Math.round` transformaria 99,6 em 100 e diria
   * a alguém que ainda tem saldo que ele gastou tudo.
   */
  it('nunca arredonda para cima até 100 quem ainda não chegou lá', () => {
    expect(formatUsagePct(24.9, 25)).toBe('99,6');
    expect(formatUsagePct(24.99, 25)).toBe('99,9');
    expect(formatUsagePct(24.999, 25)).toBe('99,9');
    expect(formatUsagePct(24.9, 25)).not.toBe('100');
    expect(formatUsagePct(24.999, 25)).not.toBe('100');
  });

  it('quem está em 100% não lê 99%', () => {
    expect(formatUsagePct(25, 25)).not.toBe('99');
    expect(formatUsagePct(25, 25)).not.toBe('99,9');
  });

  it('usa o separador decimal do idioma e omite decimal inteiro', () => {
    expect(formatUsagePct(24.9, 25, 'en-US')).toBe('99.6');
    expect(formatUsagePct(20.5, 25, 'en-US')).toBe('82');
  });

  /**
   * `0 / 0` não é 100% em aritmética nenhuma. Nem NaN, nem Infinity, nem 100:
   * simplesmente não há percentual a dizer.
   */
  it('devolve null com teto zero, em vez de NaN%', () => {
    expect(formatUsagePct(0, 0)).toBeNull();
    expect(formatUsagePct(5, 0)).toBeNull();
  });

  it('devolve null sem teto (ilimitado) e sem gasto conhecido', () => {
    expect(formatUsagePct(10, null)).toBeNull();
    expect(formatUsagePct(10, undefined)).toBeNull();
    expect(formatUsagePct(undefined, 25)).toBeNull();
    expect(formatUsagePct(null, 25)).toBeNull();
    expect(formatUsagePct(NaN, 25)).toBeNull();
  });
});
