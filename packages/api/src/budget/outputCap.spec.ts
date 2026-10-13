import {
  SAFE_MAX_OUTPUT_TOKENS,
  UNKNOWN_MODEL_OUTPUT_BOUND,
  capOutputOptions,
  isLengthStop,
  isOutputCapEnabled,
  planOutputTokenCap,
  resolveOutputTokenCap,
  tableMaxOutputTokens,
  withOutputTokenCap,
} from './outputCap';

/** Créditos: 1 crédito = US$ 0,000001. Opus: US$ 25/1M de saída = 25 créditos por token. */
const OPUS_OUTPUT = 25;

describe('resolveOutputTokenCap (D13)', () => {
  it('10 centavos, prompt de 2 centavos, Opus: a resposta cabe em 3.200 tokens', () => {
    const cap = resolveOutputTokenCap({
      balance: 100_000,
      promptCost: 20_000,
      completionRate: OPUS_OUTPUT,
      modelMaxOutput: 64_000,
    });

    expect(cap).toBe(3200);
    /* O que o teto deixa escrever nunca passa do saldo. */
    expect(20_000 + (cap as number) * OPUS_OUTPUT).toBeLessThanOrEqual(100_000);
  });

  it('com máximo do modelo conhecido: quem paga a resposta mais longa não é limitado', () => {
    expect(
      resolveOutputTokenCap({
        balance: 10_000_000,
        promptCost: 20_000,
        completionRate: OPUS_OUTPUT,
        modelMaxOutput: 64_000,
      }),
    ).toBeUndefined();
  });

  it('sem o máximo do modelo, o teto nunca passa do valor seguro — mesmo que o saldo pague mais', () => {
    /* US$ 1: paga 39.200 tokens. Sem limite, o modelo escreveria até o padrão do
     * provedor; com o saldo inteiro como limite, arriscaria 400. */
    expect(
      resolveOutputTokenCap({
        balance: 1_000_000,
        promptCost: 20_000,
        completionRate: OPUS_OUTPUT,
      }),
    ).toBe(SAFE_MAX_OUTPUT_TOKENS);
  });

  it('sem o máximo do modelo, a partir do limite superior não há o que limitar', () => {
    const balance = 20_000 + UNKNOWN_MODEL_OUTPUT_BOUND * OPUS_OUTPUT;

    expect(
      resolveOutputTokenCap({ balance, promptCost: 20_000, completionRate: OPUS_OUTPUT }),
    ).toBeUndefined();
    expect(
      resolveOutputTokenCap({
        balance: balance - OPUS_OUTPUT,
        promptCost: 20_000,
        completionRate: OPUS_OUTPUT,
      }),
    ).toBe(SAFE_MAX_OUTPUT_TOKENS);
  });

  it('sem preço de saída, não calcula teto', () => {
    expect(
      resolveOutputTokenCap({ balance: 100_000, promptCost: 20_000, completionRate: 0 }),
    ).toBeUndefined();
    expect(
      resolveOutputTokenCap({ balance: Number.NaN, promptCost: 1, completionRate: 1 }),
    ).toBeUndefined();
  });

  it('nunca devolve teto menor que 1', () => {
    expect(
      resolveOutputTokenCap({
        balance: 10,
        promptCost: 100,
        completionRate: 1,
        modelMaxOutput: 10,
      }),
    ).toBe(1);
  });
});

describe('planOutputTokenCap — quem limita a resposta', () => {
  it('teto abaixo do máximo conhecido do modelo: é o saldo que limita', () => {
    expect(
      planOutputTokenCap({
        balance: 100_000,
        promptCost: 20_000,
        completionRate: OPUS_OUTPUT,
        modelMaxOutput: 64_000,
      }),
    ).toEqual({ maxTokens: 3200, budgetBound: true });
  });

  it('sem o máximo do modelo, o valor seguro NÃO é corte pelo saldo', () => {
    /* O saldo pagaria 39.200 tokens: quem limita é o valor seguro. */
    expect(
      planOutputTokenCap({ balance: 1_000_000, promptCost: 20_000, completionRate: OPUS_OUTPUT }),
    ).toEqual({ maxTokens: SAFE_MAX_OUTPUT_TOKENS, budgetBound: false });
    /* Abaixo do valor seguro, é o saldo. */
    expect(
      planOutputTokenCap({ balance: 100_000, promptCost: 20_000, completionRate: OPUS_OUTPUT }),
    ).toEqual({ maxTokens: 3200, budgetBound: true });
  });

  it('quando não há o que limitar, também não há corte pelo saldo', () => {
    expect(
      planOutputTokenCap({
        balance: 10_000_000,
        promptCost: 20_000,
        completionRate: OPUS_OUTPUT,
        modelMaxOutput: 64_000,
      }),
    ).toEqual({ budgetBound: false });
    expect(planOutputTokenCap({ balance: 1, promptCost: 0, completionRate: 0 })).toEqual({
      budgetBound: false,
    });
  });
});

describe('capOutputOptions', () => {
  it('OpenAI/LiteLLM: põe `maxTokens` e diz que o teto do saldo é o que vale', () => {
    const options: Record<string, unknown> = { model: 'tnb-claude-opus-5' };

    expect(capOutputOptions(options, 3200, 'openAI')).toBe(true);
    expect(options.maxTokens).toBe(3200);
  });

  it('não aumenta um limite menor que já existia — e aí o corte não é do saldo', () => {
    const options: Record<string, unknown> = { model: 'x', maxTokens: 1000 };

    expect(capOutputOptions(options, 3200, 'openAI')).toBe(false);
    expect(options.maxTokens).toBe(1000);
  });

  it('baixa um limite maior que já existia', () => {
    const options: Record<string, unknown> = { model: 'x', maxTokens: 8000 };

    expect(capOutputOptions(options, 3200, 'openAI')).toBe(true);
    expect(options.maxTokens).toBe(3200);
  });

  it('GPT-5+: o limite vai em `modelKwargs.max_completion_tokens`, como no getOpenAIConfig', () => {
    const shared = { verbosity: 'low' };
    const options: Record<string, unknown> = { model: 'tnb-gpt-5.6-sol', modelKwargs: shared };

    expect(capOutputOptions(options, 3200, 'openAI')).toBe(true);
    expect(options.maxTokens).toBeUndefined();
    expect(options.modelKwargs).toEqual({ verbosity: 'low', max_completion_tokens: 3200 });
    /* `modelKwargs` pode ser o objeto do agente: nunca é mutado. */
    expect(shared).toEqual({ verbosity: 'low' });
  });

  it('GPT-5+ na Responses API: `max_output_tokens`', () => {
    const options: Record<string, unknown> = { model: 'gpt-5.6-terra', useResponsesApi: true };

    capOutputOptions(options, 3200, 'openAI');

    expect(options.modelKwargs).toEqual({ max_output_tokens: 3200 });
  });

  it('GPT-5+ com limite menor já em `modelKwargs`: mantém', () => {
    const options: Record<string, unknown> = {
      model: 'tnb-gpt-5.6-luna',
      modelKwargs: { max_completion_tokens: 500 },
    };

    expect(capOutputOptions(options, 3200, 'openAI')).toBe(false);
    expect(options.modelKwargs).toEqual({ max_completion_tokens: 500 });
  });

  it('Google/Vertex: `maxOutputTokens`; Anthropic/Bedrock nativos: `maxTokens`', () => {
    const google: Record<string, unknown> = {};
    const vertex: Record<string, unknown> = {};
    const bedrock: Record<string, unknown> = { model: 'gpt-5.6-sol' };

    capOutputOptions(google, 700, 'google');
    capOutputOptions(vertex, 700, 'vertexai');
    capOutputOptions(bedrock, 700, 'bedrock');

    expect(google).toEqual({ maxOutputTokens: 700 });
    expect(vertex).toEqual({ maxOutputTokens: 700 });
    expect(bedrock).toEqual({ model: 'gpt-5.6-sol', maxTokens: 700 });
  });

  it('teto inválido não mexe em nada', () => {
    const options: Record<string, unknown> = { model: 'x' };

    expect(capOutputOptions(options, 0, 'openAI')).toBe(false);
    expect(options).toEqual({ model: 'x' });
  });
});

describe('capOutputOptions — raciocínio estendido', () => {
  it('orçamento de raciocínio acima do novo limite cai para 90% dele', () => {
    const thinking = { type: 'enabled', budget_tokens: 10_000 };
    const options: Record<string, unknown> = { maxTokens: 64_000, thinking };

    capOutputOptions(options, 3200, 'anthropic');

    expect(options).toEqual({
      maxTokens: 3200,
      thinking: { type: 'enabled', budget_tokens: 2880 },
    });
    /* O objeto original não é mutado. */
    expect(thinking.budget_tokens).toBe(10_000);
  });

  it('abaixo do mínimo da API (1024), o raciocínio estendido é desligado', () => {
    const options: Record<string, unknown> = {
      maxTokens: 64_000,
      thinking: { type: 'enabled', budget_tokens: 2000 },
    };

    capOutputOptions(options, 1100, 'anthropic');

    expect(options.thinking).toEqual({ type: 'disabled' });
  });

  it('orçamento que já cabe fica como está', () => {
    const thinking = { type: 'enabled', budget_tokens: 1024 };
    const options: Record<string, unknown> = { maxTokens: 64_000, thinking };

    capOutputOptions(options, 3200, 'anthropic');

    expect(options.thinking).toBe(thinking);
  });

  it('também ajusta o `thinking` repassado em kwargs (Bedrock, LiteLLM)', () => {
    const bedrock: Record<string, unknown> = {
      maxTokens: 64_000,
      additionalModelRequestFields: { thinking: { type: 'enabled', budget_tokens: 8000 }, x: 1 },
    };
    const litellm: Record<string, unknown> = {
      model: 'tnb-claude-opus-5',
      modelKwargs: { thinking: { type: 'enabled', budget_tokens: 8000 } },
    };

    capOutputOptions(bedrock, 2000, 'bedrock');
    capOutputOptions(litellm, 2000, 'openAI');

    expect(bedrock.additionalModelRequestFields).toEqual({
      thinking: { type: 'enabled', budget_tokens: 1800 },
      x: 1,
    });
    expect(litellm).toEqual({
      model: 'tnb-claude-opus-5',
      maxTokens: 2000,
      modelKwargs: { thinking: { type: 'enabled', budget_tokens: 1800 } },
    });
  });

  it('sem efeito no limite, o raciocínio não é tocado', () => {
    const thinking = { type: 'enabled', budget_tokens: 400 };
    const options: Record<string, unknown> = { maxTokens: 500, thinking };

    capOutputOptions(options, 3200, 'anthropic');

    expect(options).toEqual({ maxTokens: 500, thinking });
  });
});

describe('tableMaxOutputTokens', () => {
  it('conhece o máximo de saída dos modelos da tabela, pelo nome do deployment', () => {
    expect(tableMaxOutputTokens('tnb-claude-haiku-4-5')).toBe(64_000);
    expect(tableMaxOutputTokens('tenante-gpt-5.6-sol')).toBe(128_000);
    expect(tableMaxOutputTokens('claude-3-haiku-20240307')).toBe(4096);
  });

  it('modelo que a tabela não conhece fica sem máximo — nunca o chute `system_default`', () => {
    expect(tableMaxOutputTokens('tnb-gemini-3.1-pro-preview')).toBeUndefined();
    expect(tableMaxOutputTokens('modelo-novo')).toBeUndefined();
    expect(tableMaxOutputTokens('')).toBeUndefined();
    expect(tableMaxOutputTokens(undefined)).toBeUndefined();
  });
});

describe('withOutputTokenCap', () => {
  it('devolve uma CÓPIA do agente com o teto; o original fica intacto', () => {
    const agent = {
      id: 'a',
      provider: 'openAI',
      model_parameters: { model: 'tnb-claude-haiku-4-5' },
    };

    const { agent: capped, binding } = withOutputTokenCap(agent, 1500);

    expect(binding).toBe(true);
    expect(capped).not.toBe(agent);
    expect(capped.model_parameters).toEqual({ model: 'tnb-claude-haiku-4-5', maxTokens: 1500 });
    expect(agent.model_parameters).toEqual({ model: 'tnb-claude-haiku-4-5' });
  });

  it('sem efeito, devolve o próprio agente', () => {
    const agent = { id: 'a', provider: 'openAI', model_parameters: { model: 'x', maxTokens: 100 } };

    const result = withOutputTokenCap(agent, 1500);

    expect(result).toEqual({ agent, binding: false });
    expect(result.agent).toBe(agent);
  });
});

describe('isLengthStop', () => {
  it('reconhece o corte por tamanho de cada provedor', () => {
    expect(isLengthStop({ finish_reason: 'length' })).toBe(true);
    expect(isLengthStop({ stop_reason: 'max_tokens' })).toBe(true);
    expect(isLengthStop({ finishReason: 'MAX_TOKENS' })).toBe(true);
  });

  it('parada normal, ferramenta ou metadado ausente não é corte', () => {
    expect(isLengthStop({ finish_reason: 'stop' })).toBe(false);
    expect(isLengthStop({ finish_reason: 'tool_calls' })).toBe(false);
    expect(isLengthStop(undefined)).toBe(false);
    expect(isLengthStop('length')).toBe(false);
  });
});

describe('isOutputCapEnabled (BUDGET_OUTPUT_CAP)', () => {
  it('ligado por padrão; só `off` desliga', () => {
    expect(isOutputCapEnabled(undefined)).toBe(true);
    expect(isOutputCapEnabled(' OFF ')).toBe(false);
    expect(isOutputCapEnabled('false')).toBe(true);
  });
});
