import { useTranslation } from 'react-i18next';
import type { TCostDisplay } from 'librechat-data-provider';
import type { ErrorPayload, ErrorRendererProps, JsonValue } from './parts';
import type { LocalizeFunction } from '~/common';
import {
  ErrorBody,
  ErrorDetails,
  formatCredits,
  formatNumber,
  readNumber,
  readString,
} from './parts';
import { formatUsdAmount, formatUsagePct } from '~/utils/budget';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';

type GenerationRow = {
  model: string;
  promptTokens: string;
  completionTokens: string;
};

function readGeneration(generation: JsonValue): GenerationRow | null {
  if (typeof generation !== 'object' || generation === null || Array.isArray(generation)) {
    return null;
  }

  const model = readString(generation, 'model');
  const promptTokens = readNumber(generation, 'promptTokens');
  const completionTokens = readNumber(generation, 'completionTokens');

  if (model == null && promptTokens == null && completionTokens == null) {
    return null;
  }

  const availableTokens = [
    promptTokens != null ? formatNumber(promptTokens) : null,
    completionTokens != null ? formatNumber(completionTokens) : null,
  ].filter((token): token is string => token != null);

  return {
    model: model ?? availableTokens.join(', '),
    promptTokens: promptTokens != null ? formatNumber(promptTokens) : '—',
    completionTokens: completionTokens != null ? formatNumber(completionTokens) : '—',
  };
}

/** Exibição dos valores em dinheiro: moeda/taxa resolvidas no servidor e idioma da tela. */
type BudgetDisplay = {
  costDisplay?: TCostDisplay | null;
  locale: string;
};

/**
 * AI Hub — mensagem do bloqueio pelo orçamento (payload do `checkBalance`).
 *
 * Devolve `null` quando o payload não traz nenhum marcador nosso: aí vale a mensagem nativa do
 * Balance do upstream, exatamente como antes. É o marcador `budgetMode` — e só ele — que escolhe o
 * modo orçamento; os campos monetários sozinhos não bastam.
 *
 * - `runStopped`: a trava interrompeu um agente NO MEIO da execução (as etapas já feitas
 *   consumiram o saldo); não é "você atingiu o limite" no envio, e a resposta pode ter saído
 *   incompleta.
 * - `blockReason: 'conversation_too_long'`: o saldo não paga o histórico desta conversa, mas ainda
 *   paga um chat novo — a mensagem orienta a abrir um.
 * - teto = 0 → "sua conta ainda não tem orçamento liberado": a pessoa NÃO gastou nada, e dizer que
 *   "atingiu o limite de US$ 0,00" é absurdo e acusatório. Sem percentual nem valor.
 * - teto > 0 → percentual MEDIDO (`usedUsd`), nunca presumido: o bloqueio acontece quando o saldo
 *   não cobre o custo estimado da mensagem, então alguém em 97% chega aqui igual. Sem `usedUsd`
 *   (backend anterior ao campo), a variante que não afirma percentual nenhum.
 */
function budgetSummary(
  json: ErrorPayload,
  localize: LocalizeFunction,
  display: BudgetDisplay,
): string | null {
  if (json.runStopped === true) {
    return localize('com_error_budget_run_stopped');
  }
  if (readString(json, 'blockReason') === 'conversation_too_long') {
    return localize('com_error_budget_conversation_too_long');
  }
  if (json.budgetMode !== true) {
    return null;
  }
  const limitUsd = readNumber(json, 'periodLimitUsd');
  if (limitUsd == null) {
    return null;
  }
  if (limitUsd === 0) {
    return localize('com_error_budget_not_allocated');
  }

  const amount = formatUsdAmount(limitUsd, display.costDisplay, display.locale);
  const pct = formatUsagePct(readNumber(json, 'usedUsd'), limitUsd, display.locale);
  if (pct === null) {
    return localize('com_error_budget_limit_reached_legacy', { 0: amount });
  }
  return localize('com_error_budget_limit_reached', { 0: pct, 1: amount });
}

export default function BalanceError({ json }: ErrorRendererProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { data: startupConfig } = useGetStartupConfig();
  const balance = readNumber(json, 'balance');
  const tokenCost = readNumber(json, 'tokenCost');
  const promptTokens = readNumber(json, 'promptTokens');
  const generations = Array.isArray(json.generations)
    ? json.generations.map(readGeneration).filter((row): row is GenerationRow => row != null)
    : [];

  /**
   * Moeda e taxa vêm resolvidas do servidor (`/api/config`); o cliente não inventa taxa: sem esse
   * par, `formatUsdAmount` exibe em USD, a moeda em que o teto está gravado. No modo orçamento a
   * pessoa lê dinheiro, nunca créditos de token (por isso a linha do prompt some).
   */
  const budget = budgetSummary(json, localize, {
    costDisplay: startupConfig?.costTracking,
    locale: i18n.language || 'pt-BR',
  });

  const nativeSummary =
    tokenCost != null && balance != null
      ? localize('com_error_token_balance', {
          0: formatCredits(tokenCost),
          1: formatCredits(balance),
        })
      : localize('com_error_limit_reached');

  return (
    <ErrorBody>
      <p>{budget ?? nativeSummary}</p>
      {budget == null && promptTokens != null ? (
        <p className="text-text-secondary">
          {localize('com_error_token_balance_prompt', { 0: formatNumber(promptTokens) })}
        </p>
      ) : null}
      {generations.length > 0 ? (
        <ErrorDetails label={localize('com_error_token_balance_generations')}>
          <ul className="list-none space-y-0.5">
            {generations.map((generation, index) => (
              <li key={index}>
                {localize('com_error_token_balance_generation', {
                  0: generation.model,
                  1: generation.promptTokens,
                  2: generation.completionTokens,
                })}
              </li>
            ))}
          </ul>
        </ErrorDetails>
      ) : null}
    </ErrorBody>
  );
}
