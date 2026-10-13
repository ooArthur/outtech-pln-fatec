/**
 * Resposta limitada pelo saldo restante (D13).
 *
 * A pré-checagem só conhece o prompt: o tamanho da resposta só existe depois
 * dela. Sem limite, quem tinha 10 centavos podia receber uma resposta de 12 — o
 * saldo ia a zero e o excesso ficava de graça. Aqui, antes de chamar o modelo:
 *
 *   restante = saldo − custo do prompt
 *   teto     = restante ÷ preço por token de saída
 *
 * e o modelo recebe `max_tokens` = teto. Ele não consegue escrever além do que
 * o saldo paga. Quem tem saldo para a resposta mais longa do modelo não muda nada.
 *
 * Cada envio é julgado pelo custo DELE: numa conversa longa o histórico entra no
 * prompt de cada envio, então ela pode ser barrada enquanto um chat novo, menor,
 * ainda cabe no mesmo saldo.
 */
import { EModelEndpoint } from 'librechat-data-provider';
import { findMatchingPattern, maxOutputTokensMap } from '~/utils/tokens';

/** Resposta mínima que ainda serve: abaixo disso, bloquear é melhor que cortar em 20 palavras. */
export const MIN_USEFUL_OUTPUT_TOKENS = 1000;

/**
 * Maior `max_tokens` enviado quando o máximo do modelo não é conhecido. Todo
 * modelo de chat da geração atual aceita ao menos isto; acima do máximo real o
 * provedor recusaria com 400. Por isso, sem o máximo, o teto nunca passa daqui
 * — mesmo que o saldo pague mais.
 */
export const SAFE_MAX_OUTPUT_TOKENS = 16384;

/**
 * Sem o máximo do modelo, a partir de quantos tokens pagos não há o que limitar:
 * nenhum modelo atual escreve mais que isto numa resposta. Abaixo, NÃO mandar
 * limite deixaria o modelo escrever até o padrão do provedor, que pode passar
 * do saldo.
 */
export const UNKNOWN_MODEL_OUTPUT_BOUND = 131072;

/** A API da Anthropic exige `budget_tokens` de ao menos 1024 (e menor que `max_tokens`). */
const MIN_THINKING_BUDGET_TOKENS = 1024;

/** `BUDGET_OUTPUT_CAP=off` desliga o limite de resposta e a reserva mínima (interruptor). */
export function isOutputCapEnabled(
  value: string | undefined = process.env.BUDGET_OUTPUT_CAP,
): boolean {
  return value?.trim().toLowerCase() !== 'off';
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Máximos de saída que a tabela do código conhece, de todos os provedores.
 * Consultada por `findMatchingPattern`, que — ao contrário de
 * `getModelMaxOutputTokens` — não cai no `system_default`: modelo fora da tabela
 * fica sem máximo, em vez de receber um chute que ele poderia recusar.
 */
const TABLE_MAX_OUTPUTS: Record<string, number> = Object.fromEntries(
  [maxOutputTokensMap[EModelEndpoint.anthropic], maxOutputTokensMap[EModelEndpoint.openAI]]
    .flatMap((map) => Object.entries(map))
    .filter(([key, value]) => key !== 'system_default' && positive(value) !== undefined),
);

/**
 * Máximo de saída do modelo pela tabela do código, quando ela o conhece — a
 * segunda fonte, depois do catálogo da LiteLLM (`resolveModelMaxOutput`).
 */
export function tableMaxOutputTokens(model?: string | null): number | undefined {
  if (typeof model !== 'string' || !model.trim()) {
    return undefined;
  }
  const key = findMatchingPattern(model, TABLE_MAX_OUTPUTS);
  return key ? TABLE_MAX_OUTPUTS[key] : undefined;
}

/**
 * Teto de tokens de resposta que o saldo paga, ou `undefined` quando não há o
 * que limitar (o saldo paga a resposta mais longa que o modelo pode escrever,
 * ou falta preço de saída para calcular).
 */
export function resolveOutputTokenCap(params: OutputTokenCapParams): number | undefined {
  return planOutputTokenCap(params).maxTokens;
}

export interface OutputTokenCapParams {
  /** Saldo, em créditos. */
  balance: number;
  /** Custo do prompt deste envio, em créditos. */
  promptCost: number;
  /** Créditos por token de saída. */
  completionRate: number;
  /** Máximo de saída do modelo (catálogo da LiteLLM ou tabela), quando conhecido. */
  modelMaxOutput?: number;
}

export interface OutputTokenCapPlan {
  /** `max_tokens` a enviar; ausente = não há o que limitar. */
  maxTokens?: number;
  /**
   * O teto é o que o SALDO paga — não o valor seguro usado quando o máximo do
   * modelo é desconhecido. Só então um corte por tamanho pode ser atribuído ao
   * saldo no aviso do chat.
   */
  budgetBound: boolean;
}

/** Mesmo cálculo de `resolveOutputTokenCap`, dizendo também QUEM limita. */
export function planOutputTokenCap({
  balance,
  promptCost,
  completionRate,
  modelMaxOutput,
}: OutputTokenCapParams): OutputTokenCapPlan {
  if (!(completionRate > 0) || !Number.isFinite(balance) || !Number.isFinite(promptCost)) {
    return { budgetBound: false };
  }
  const affordable = Math.max(1, Math.floor((balance - promptCost) / completionRate));
  const knownMax = positive(modelMaxOutput);
  if (knownMax !== undefined) {
    return affordable >= knownMax
      ? { budgetBound: false }
      : { maxTokens: affordable, budgetBound: true };
  }
  if (affordable >= UNKNOWN_MODEL_OUTPUT_BOUND) {
    return { budgetBound: false };
  }
  return affordable <= SAFE_MAX_OUTPUT_TOKENS
    ? { maxTokens: affordable, budgetBound: true }
    : { maxTokens: SAFE_MAX_OUTPUT_TOKENS, budgetBound: false };
}

/**
 * Mesmo teste do `getOpenAIConfig`: nesses modelos o limite de saída vai em
 * `modelKwargs.max_completion_tokens` (ou `max_output_tokens`, na Responses API),
 * não em `maxTokens` — a API recusa `max_tokens` para eles.
 */
const MODEL_KWARGS_LIMIT = /\bgpt-[5-9](?:\.\d+)?\b/i;
const MODEL_KWARGS_LIMIT_KEYS = ['max_completion_tokens', 'max_output_tokens'] as const;

type Options = Record<string, unknown>;

function isRecord(value: unknown): value is Options {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Um único parâmetro de limite (provedores nativos). */
function capSingleKey(options: Options, key: string, cap: number): boolean {
  const current = positive(options[key]);
  if (current !== undefined && current <= cap) {
    return false;
  }
  options[key] = cap;
  return true;
}

/** OpenAI e compatíveis (inclusive endpoints custom, como a LiteLLM). */
function capOpenAICompatible(options: Options, cap: number): boolean {
  /* Cópia: `modelKwargs` pode ser o MESMO objeto das `model_parameters` do
   * agente — mutá-lo vazaria o teto para fora deste envio. */
  const kwargs = isRecord(options.modelKwargs) ? { ...options.modelKwargs } : undefined;
  const limits: Array<[Options, string]> = [];
  if (positive(options.maxTokens) !== undefined) {
    limits.push([options, 'maxTokens']);
  }
  for (const key of MODEL_KWARGS_LIMIT_KEYS) {
    if (kwargs && positive(kwargs[key]) !== undefined) {
      limits.push([kwargs, key]);
    }
  }
  const lowest = limits.reduce<number | undefined>((min, [target, key]) => {
    const value = target[key] as number;
    return min === undefined ? value : Math.min(min, value);
  }, undefined);
  if (lowest !== undefined && lowest <= cap) {
    return false;
  }

  if (limits.length > 0) {
    for (const [target, key] of limits) {
      target[key] = cap;
    }
  } else if (MODEL_KWARGS_LIMIT.test(String(options.model ?? ''))) {
    const target = kwargs ?? {};
    target[options.useResponsesApi === true ? 'max_output_tokens' : 'max_completion_tokens'] = cap;
    options.modelKwargs = target;
    return true;
  } else {
    options.maxTokens = cap;
  }
  if (kwargs) {
    options.modelKwargs = kwargs;
  }
  return true;
}

/**
 * Raciocínio estendido com orçamento fixo (`thinking.budget_tokens`) tem que
 * caber abaixo do limite de saída, senão a requisição é recusada (400). Mesma
 * regra do `configureReasoning` da Anthropic: 90% do limite. Abaixo do mínimo da
 * API, o raciocínio estendido é desligado — a resposta cabe no saldo sem ele.
 */
function fitThinking(thinking: unknown, cap: number): unknown {
  if (!isRecord(thinking) || thinking.type !== 'enabled') {
    return thinking;
  }
  const budget = positive(thinking.budget_tokens);
  if (budget === undefined || budget < cap) {
    return thinking;
  }
  const fitted = Math.floor(cap * 0.9);
  return fitted >= MIN_THINKING_BUDGET_TOKENS
    ? { ...thinking, budget_tokens: fitted }
    : { type: 'disabled' };
}

/** Onde cada cliente guarda o `thinking`: no topo (Anthropic) ou em kwargs repassados à API. */
const NESTED_THINKING_KEYS = ['modelKwargs', 'additionalModelRequestFields', 'invocationKwargs'];

/** Ajusta todo `thinking` das opções ao novo limite, copiando o que for aninhado. */
function fitThinkingBudgets(options: Options, cap: number): void {
  if (options.thinking !== undefined) {
    options.thinking = fitThinking(options.thinking, cap);
  }
  for (const key of NESTED_THINKING_KEYS) {
    const nested = options[key];
    if (!isRecord(nested) || nested.thinking === undefined) {
      continue;
    }
    const fitted = fitThinking(nested.thinking, cap);
    if (fitted !== nested.thinking) {
      options[key] = { ...nested, thinking: fitted };
    }
  }
}

/**
 * Aplica o teto nas opções do modelo SEM aumentar um limite que já seja menor
 * (vindo da spec do modelo, por exemplo). Muta `options`, nunca um objeto
 * aninhado dele. O raciocínio estendido é ajustado para caber no novo limite.
 *
 * Devolve `true` quando o teto do saldo passou a ser o limite que vale — só
 * então um corte por tamanho pode ser atribuído ao saldo.
 */
export function capOutputOptions(options: Options, cap: number, provider?: string): boolean {
  if (!(cap > 0)) {
    return false;
  }
  let binding: boolean;
  if (provider === 'google' || provider === 'vertexai') {
    binding = capSingleKey(options, 'maxOutputTokens', cap);
  } else if (provider === 'anthropic' || provider === 'bedrock') {
    binding = capSingleKey(options, 'maxTokens', cap);
  } else {
    binding = capOpenAICompatible(options, cap);
  }
  if (binding) {
    fitThinkingBudgets(options, cap);
  }
  return binding;
}

interface CappableAgent {
  provider?: string;
  model_parameters?: Record<string, unknown>;
}

/**
 * Agente com o teto nas `model_parameters`, numa CÓPIA — o objeto do agente
 * pode ser reaproveitado, e o teto é só deste envio. Sem efeito (`binding:
 * false`), devolve o próprio agente.
 */
export function withOutputTokenCap<T extends CappableAgent>(
  agent: T,
  cap: number,
): { agent: T; binding: boolean } {
  const modelParameters = { ...(agent.model_parameters ?? {}) };
  const binding = capOutputOptions(modelParameters, cap, agent.provider);
  if (!binding) {
    return { agent, binding };
  }
  return { agent: { ...agent, model_parameters: modelParameters }, binding };
}

/**
 * A resposta parou no limite de tokens? Cada provedor diz de um jeito:
 * OpenAI/LiteLLM `finish_reason: length`, Anthropic `stop_reason: max_tokens`,
 * Google `finishReason: MAX_TOKENS`.
 */
export function isLengthStop(responseMetadata: unknown): boolean {
  if (!responseMetadata || typeof responseMetadata !== 'object') {
    return false;
  }
  const meta = responseMetadata as Record<string, unknown>;
  const reasons = [meta.finish_reason, meta.stop_reason, meta.finishReason].map((value) =>
    typeof value === 'string' ? value.toLowerCase() : '',
  );
  return reasons.some((reason) => reason === 'length' || reason === 'max_tokens');
}
