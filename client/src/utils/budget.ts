import type { TCostDisplay, TBudgetState } from 'librechat-data-provider';

/**
 * Formatação de dinheiro e de data de renovação para as superfícies de
 * orçamento do chat.
 *
 * Toda a contabilidade é feita em USD — é a moeda em que o provedor cobra e a
 * única em que o teto pode ser guardado sem mudar sozinho com o câmbio. A
 * moeda que a pessoa lê é a configurada no deploy, e a conversão acontece
 * AQUI, na exibição, com a taxa que o servidor resolveu.
 */

/** Fallback seguro: sem configuração, exibe em USD (a moeda de origem). */
export const DEFAULT_COST_DISPLAY: TCostDisplay = { currency: 'USD', usdRate: 1 };

/**
 * Converte um valor em USD para a moeda de exibição e formata.
 *
 * A regra que este código existe para não quebrar de novo: uma moeda
 * estrangeira SEM taxa válida não vira "taxa 1". Um valor de US$ 25 exibido
 * como "R$ 25,00" é um número errado, não um arredondamento — já aconteceu em
 * tela irmã deste produto e só foi pego por um teste que checava o símbolo.
 * Quando a taxa é inválida, o valor volta a ser exibido em USD, que é o número
 * verdadeiro.
 */
export function formatUsdAmount(
  usd: number,
  display?: TCostDisplay | null,
  locale = 'pt-BR',
): string {
  let currency = display?.currency?.toUpperCase() ?? DEFAULT_COST_DISPLAY.currency;
  let rate = display?.usdRate;

  const rateIsUsable = typeof rate === 'number' && Number.isFinite(rate) && rate > 0;
  if (currency !== 'USD' && !rateIsUsable) {
    currency = 'USD';
    rate = 1;
  } else if (!rateIsUsable) {
    rate = 1;
  }

  const amount = usd * (rate as number);
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    /* Código de moeda que o Intl não conhece: melhor mostrar o número com o
     * código ao lado do que estourar a renderização de uma mensagem de erro. */
    return `${currency} ${amount.toFixed(2)}`;
  }
}

/**
 * Data de renovação por extenso, no FUSO DA POLÍTICA.
 *
 * O instante vem do servidor; o dia que ele representa depende do fuso. Um
 * usuário em Lisboa lendo o instante com o fuso do próprio navegador veria
 * "31 de agosto" para uma renovação que, na política brasileira, é 1º de
 * setembro. Por isso o `timeZone` entra explicitamente no formatador.
 *
 * Em pt-BR o dia 1 sai como "1º" — a renovação é sempre no primeiro dia do
 * mês, e "1 de setembro" lido em voz alta soa errado em português.
 */
export function formatRenewalDate(
  renewsAt?: string | null,
  timezone?: string | null,
  locale = 'pt-BR',
): string | null {
  if (!renewsAt) {
    return null;
  }
  const date = new Date(renewsAt);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'long',
    ...(timezone ? { timeZone: timezone } : {}),
  };
  try {
    const formatted = new Intl.DateTimeFormat(locale, options).format(date);
    if (locale.startsWith('pt')) {
      return formatted.replace(/^1 /, '1º ');
    }
    return formatted;
  } catch {
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long' }).format(date);
  }
}

/**
 * Percentual consumido do teto. `null` quando a pergunta não faz sentido:
 * sem orçamento (ilimitado) ou com teto zero — dividir por zero produziria
 * "Infinity%" ou "NaN%", e nenhum dos dois é uma frase que alguém deva ler.
 */
export function budgetUsagePct(budget?: TBudgetState | null): number | null {
  if (!budget?.budgetMode) {
    return null;
  }
  const { limitUsd, usedUsd } = budget;
  if (limitUsd === null || limitUsd === undefined || limitUsd <= 0) {
    return null;
  }
  if (typeof usedUsd !== 'number' || !Number.isFinite(usedUsd)) {
    return null;
  }
  return Math.round((usedUsd / limitUsd) * 100);
}

/**
 * Percentual consumido, formatado para leitura humana e **arredondado com
 * honestidade**.
 *
 * Duas regras, nas duas direções, porque as duas mentiras são possíveis:
 *
 * - quem está em 99,6% NÃO pode ler "100%". `Math.round` faria exatamente
 *   isso, e a pessoa concluiria que gastou tudo quando ainda tem saldo. Por
 *   isso o valor abaixo de 100 é TRUNCADO a uma casa decimal, nunca
 *   arredondado para cima: 99,96% vira "99,9", jamais "100";
 * - quem está em 100% (ou acima, quando o teto foi reduzido depois do gasto)
 *   NÃO pode ler "99%". Por isso o retorno é fixado em "100" a partir de 100 —
 *   é o único ponto em que o número é grudado, e ele é grudado no valor
 *   verdadeiro, não num literal decorativo.
 *
 * Devolve `null` quando não existe percentual a dizer: sem teto (ilimitado) ou
 * com teto zero. `0 / 0` não é 100% em aritmética nenhuma, e "você usou
 * NaN%"/"Infinity%" já apareceram neste produto.
 *
 * O número sai com o separador decimal do idioma ("99,6" em pt-BR, "99.6" em
 * en) e sem casas decimais quando é inteiro ("82", não "82,0").
 */
export function formatUsagePct(
  usedUsd?: number | null,
  limitUsd?: number | null,
  locale = 'pt-BR',
): string | null {
  if (limitUsd === null || limitUsd === undefined || limitUsd <= 0) {
    return null;
  }
  if (typeof usedUsd !== 'number' || !Number.isFinite(usedUsd)) {
    return null;
  }
  const raw = (usedUsd / limitUsd) * 100;
  if (!Number.isFinite(raw)) {
    return null;
  }
  if (raw >= 100) {
    return '100';
  }
  const truncated = Math.max(0, Math.floor(raw * 10) / 10);
  if (Number.isInteger(truncated)) {
    return String(truncated);
  }
  try {
    return truncated.toLocaleString(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
  } catch {
    return truncated.toFixed(1);
  }
}
