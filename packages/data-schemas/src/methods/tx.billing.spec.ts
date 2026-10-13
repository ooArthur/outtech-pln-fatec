import type { BillingRate } from './tx';
import { findMatchingPattern } from './test-helpers';
import { createTxMethods, defaultRate } from './tx';

/**
 * Preço de cobrança vindo da LiteLLM (`resolveBillingRate`).
 *
 * Por que existe: a tabela fixa deste pacote casa modelo por substring, então um
 * modelo novo herda o preço de uma chave genérica sem erro nenhum — foi assim que
 * `claude-opus-5` saiu ~10× barato. Com o resolvedor, o preço sai da mesma fonte
 * que a LiteLLM usa para calcular o custo real.
 */
describe('resolveBillingRate — preço da LiteLLM na cobrança', () => {
  const billing: Record<string, BillingRate> = {
    'tnb-claude-opus-6': { prompt: 7, completion: 35, read: 0.7, write: 8.75 },
    /* Valores DIFERENTES da tabela (`gemini-3.1` = 2/12, >200k 4/18) de propósito:
     * se o teste passasse com a tabela, não provaria que a faixa veio da LiteLLM. */
    'holding-gemini-3.1-pro-preview': {
      prompt: 2.5,
      completion: 15,
      premium: { threshold: 200_000, prompt: 5, completion: 22.5 },
    },
  };
  const onUnpricedModel = jest.fn();
  const { getMultiplier, getCacheMultiplier, getPriceSource } = createTxMethods(
    {} as typeof import('mongoose'),
    {
      findMatchingPattern,
      matchModelName: () => undefined,
      onUnpricedModel,
      resolveBillingRate: (model) => billing[model],
    },
  );

  beforeEach(() => onUnpricedModel.mockClear());

  it('usa o preço da LiteLLM para modelo que a tabela só conhece pela chave genérica', () => {
    /* Sem resolvedor, `tnb-claude-opus-6` casaria `claude-` (0,80/2,40). */
    expect(getMultiplier({ model: 'tnb-claude-opus-6', tokenType: 'prompt' })).toBe(7);
    expect(getMultiplier({ model: 'tnb-claude-opus-6', tokenType: 'completion' })).toBe(35);
  });

  it('usa o cache da LiteLLM', () => {
    expect(getCacheMultiplier({ model: 'tnb-claude-opus-6', cacheType: 'read' })).toBe(0.7);
    expect(getCacheMultiplier({ model: 'tnb-claude-opus-6', cacheType: 'write' })).toBe(8.75);
  });

  it('aplica a faixa acima do limite de entrada', () => {
    const model = 'holding-gemini-3.1-pro-preview';
    expect(getMultiplier({ model, tokenType: 'prompt', inputTokenCount: 150_000 })).toBe(2.5);
    expect(getMultiplier({ model, tokenType: 'prompt', inputTokenCount: 250_000 })).toBe(5);
    expect(getMultiplier({ model, tokenType: 'completion', inputTokenCount: 250_000 })).toBe(22.5);
  });

  it('cai na tabela quando a LiteLLM não conhece o modelo', () => {
    /* `claude-opus-5` tem chave exata na tabela desde a fase 1. */
    expect(getMultiplier({ model: 'tnb-claude-opus-5', tokenType: 'prompt' })).toBe(5);
  });

  it('mapa do endpoint sem o modelo NÃO vira taxa padrão silenciosa', () => {
    /* Antes: `endpointTokenConfig` presente e modelo ausente ⇒ 6/6 sem aviso. */
    const endpointTokenConfig = { 'outro-modelo': { prompt: 1, completion: 1 } };
    expect(
      getMultiplier({ model: 'tnb-claude-opus-6', tokenType: 'prompt', endpointTokenConfig }),
    ).toBe(7);
    expect(
      getMultiplier({ model: 'tnb-claude-opus-5', tokenType: 'prompt', endpointTokenConfig }),
    ).toBe(5);
  });

  it('mapa do endpoint COM o modelo continua vencendo', () => {
    const endpointTokenConfig = { 'tnb-claude-opus-6': { prompt: 1, completion: 2 } };
    expect(
      getMultiplier({ model: 'tnb-claude-opus-6', tokenType: 'prompt', endpointTokenConfig }),
    ).toBe(1);
  });

  describe('getPriceSource — de onde sairia o preço', () => {
    it.each([
      ['tnb-claude-opus-6', 'billing'],
      ['holding-gemini-3.1-pro-preview', 'billing'],
      ['tnb-claude-opus-5', 'table-exact'],
      ['tenante-gpt-5.6-luna', 'table-exact'],
      /* A Sol tem o nome oficial `gpt-5.6` na tabela; o apelido do catálogo conta
       * como o próprio modelo. */
      ['holding-gpt-5.6-sol', 'table-exact'],
      ['claude-haiku-4-5', 'table-exact'],
      /* O modo de falha do `claude-opus-5`: casa só a chave genérica. */
      ['tnb-claude-sonnet-6', 'table-generic'],
      /* `gemini-3.5-flash` ganhou chave exata no upstream (v0.8.6), e a 3.6/3.7/3.8
       * na v0.8.8; um sufixo sem chave própria continua caindo na genérica. */
      ['tenantf-gemini-3.5-flash', 'table-exact'],
      ['tenantf-gemini-3.7-flash', 'table-exact'],
      ['tenantf-gemini-3.9-flash', 'table-generic'],
      ['tnb-nano-banana-pro', 'none'],
    ])('%s → %s', (model, expected) => {
      expect(getPriceSource(model)).toBe(expected);
    });
  });
});

describe('sem resolvedor, o comportamento é o de antes', () => {
  const { getMultiplier, getPriceSource } = createTxMethods({} as typeof import('mongoose'), {
    findMatchingPattern,
    matchModelName: () => undefined,
  });

  it('modelo genérico continua na chave genérica (é o que o bloqueio pega)', () => {
    expect(getMultiplier({ model: 'tnb-claude-opus-6', tokenType: 'prompt' })).toBe(0.8);
    expect(getPriceSource('tnb-claude-opus-6')).toBe('table-generic');
  });

  it('modelo sem chave continua na taxa padrão', () => {
    expect(getMultiplier({ model: 'tnb-nano-banana-pro', tokenType: 'prompt' })).toBe(defaultRate);
  });

  it('resolvedor que devolve preço inválido é ignorado', () => {
    const broken = createTxMethods({} as typeof import('mongoose'), {
      findMatchingPattern,
      matchModelName: () => undefined,
      resolveBillingRate: () => ({ prompt: Number.NaN, completion: 10 }),
    });
    expect(broken.getMultiplier({ model: 'tnb-claude-opus-5', tokenType: 'prompt' })).toBe(5);
    expect(broken.getPriceSource('tnb-claude-opus-5')).toBe('table-exact');
  });
});

/**
 * Transição (`preferExactTablePrice`): até a Fase 0 conferir o preço da LiteLLM
 * contra a fatura, o preço conferido da tabela vence para os modelos que ela
 * conhece pela chave EXATA. Modelo novo continua cobrado pela LiteLLM — é o que
 * dispensa deploy para cadastrar modelo.
 */
describe('preferExactTablePrice — tabela conferida primeiro, LiteLLM para o resto', () => {
  /* Nativo da LiteLLM na tarifa regional, 10% acima da fatura (5/25). */
  const billing: Record<string, BillingRate> = {
    'tnb-claude-opus-5': { prompt: 5.5, completion: 27.5, read: 0.55, write: 6.875 },
    'tnb-claude-opus-6': { prompt: 7, completion: 35 },
  };
  let preferTable = true;
  const { getMultiplier, getCacheMultiplier, getPriceSource } = createTxMethods(
    {} as typeof import('mongoose'),
    {
      findMatchingPattern,
      matchModelName: () => undefined,
      resolveBillingRate: (model) => billing[model],
      preferExactTablePrice: () => preferTable,
    },
  );

  beforeEach(() => {
    preferTable = true;
  });

  it('chave exata na tabela: cobra o preço conferido na fatura', () => {
    expect(getMultiplier({ model: 'tnb-claude-opus-5', tokenType: 'prompt' })).toBe(5);
    expect(getMultiplier({ model: 'tnb-claude-opus-5', tokenType: 'completion' })).toBe(25);
    expect(getCacheMultiplier({ model: 'tnb-claude-opus-5', cacheType: 'read' })).toBe(0.5);
    expect(getPriceSource('tnb-claude-opus-5')).toBe('table-exact');
  });

  it('modelo que a tabela só casa pela chave genérica: cobra a LiteLLM', () => {
    expect(getMultiplier({ model: 'tnb-claude-opus-6', tokenType: 'prompt' })).toBe(7);
    expect(getPriceSource('tnb-claude-opus-6')).toBe('billing');
  });

  it('desligada a transição, a LiteLLM vence também a chave exata', () => {
    preferTable = false;

    expect(getMultiplier({ model: 'tnb-claude-opus-5', tokenType: 'prompt' })).toBe(5.5);
    expect(getPriceSource('tnb-claude-opus-5')).toBe('billing');
  });
});
