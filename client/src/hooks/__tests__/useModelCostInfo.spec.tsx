import { renderHook } from '@testing-library/react';
import type { TModelPricingConfig } from 'librechat-data-provider';
import useModelCostInfo, { resolveTier } from '~/hooks/useModelCostInfo';

jest.mock('~/data-provider', () => ({
  useGetModelPricingQuery: jest.fn(),
}));

import { useGetModelPricingQuery } from '~/data-provider';

const mockedPricing = useGetModelPricingQuery as unknown as jest.Mock;

const withPricing = (data: TModelPricingConfig | undefined) =>
  mockedPricing.mockReturnValue({ data });

const render = (endpoint?: string | null, model?: string | null, skip?: boolean) =>
  renderHook(() => useModelCostInfo({ endpoint, model, skip })).result.current;

/** Catálogo com mediana de custo comparável = 10 (5, 10, 40 → mediana 10). */
const catalog: TModelPricingConfig = {
  AcmeAI: {
    barato: { inputCostPer1MUsd: 2, outputCostPer1MUsd: 3 },
    medio: { inputCostPer1MUsd: 4, outputCostPer1MUsd: 6 },
    caro: { inputCostPer1MUsd: 10, outputCostPer1MUsd: 30 },
  },
};

beforeEach(() => {
  mockedPricing.mockReset();
});

describe('resolveTier', () => {
  const costs = [5, 10, 40];

  it('classifica pela posição no catálogo, não por valor absoluto', () => {
    expect(resolveTier(40, costs)).toBe('high');
    expect(resolveTier(10, costs)).toBe('medium');
    expect(resolveTier(5, costs)).toBe('low');
  });

  it('corta em terços: terço mais barato verde, terço mais caro vermelho', () => {
    const seis = [1, 2, 3, 4, 5, 6];
    expect([1, 2].map((c) => resolveTier(c, seis))).toEqual(['low', 'low']);
    expect([3, 4].map((c) => resolveTier(c, seis))).toEqual(['medium', 'medium']);
    expect([5, 6].map((c) => resolveTier(c, seis))).toEqual(['high', 'high']);
  });

  /**
   * REGRESSÃO relatada em produção: Opus aparecia como custo médio.
   *
   * Números medidos na LiteLLM em 2026-09-13, catálogo de uma empresa: Opus a 33,00 por
   * 1M (entrada + saída), gpt-5.5 a 35,00, sonnet-4-6 a 19,80, gpt-5.4 a 17,50,
   * gemini-3.1-pro a 14,00.
   *
   * No catálogo completo (16 precificados, mediana 14) a regra da mediana acertava. Ela
   * errava no recorte que o usuário recebe de fato, quando as `modelSpecs` da empresa
   * expõem só os modelos de cima: com `17,5 · 19,8 · 33` a mediana é 19,8, o limiar de
   * `2 ×` vira 39,6 e o Opus — o mais caro da lista — é rotulado `medium`.
   */
  it('o mais caro do catálogo recortado é vermelho, não médio', () => {
    const recorteQueOUsuarioVe = [17.5, 19.8, 33];

    expect(resolveTier(33, recorteQueOUsuarioVe)).toBe('high');
    expect(resolveTier(19.8, recorteQueOUsuarioVe)).toBe('medium');
    expect(resolveTier(17.5, recorteQueOUsuarioVe)).toBe('low');
  });

  /**
   * A mesma falha com o bloco de Opus inteiro no recorte, que é o caso real: quatro
   * variantes no mesmo preço. Mediana 19,8, limiar 39,6, Opus 33 → `medium` na regra
   * antiga.
   */
  it('o bloco mais caro é vermelho mesmo quando o topo do catálogo é povoado', () => {
    const topoPovoado = [13.2, 17.5, 19.8, 33, 33];

    expect(resolveTier(33, topoPovoado)).toBe('high');
    expect(resolveTier(19.8, topoPovoado)).toBe('medium');
    expect(resolveTier(13.2, topoPovoado)).toBe('low');
  });

  /**
   * Empate no topo é a regra, não a exceção: as variantes de Opus de uma empresa custam o
   * mesmo. Contar só os estritamente menores colocaria as quatro na posição da primeira.
   */
  it('empate não rebaixa o bloco para a posição do primeiro', () => {
    const empatado = [1, 2, 3, 4, 9, 9, 9];

    expect(resolveTier(9, empatado)).toBe('high');
  });

  /**
   * Com dois modelos, um seria sempre o vermelho — afirmação vazia. Melhor não classificar.
   */
  it('não classifica sem amostra suficiente', () => {
    expect(resolveTier(40, [5, 40])).toBeNull();
    expect(resolveTier(40, [40])).toBeNull();
    expect(resolveTier(40, [])).toBeNull();
  });

  it('não classifica quando o catálogo tem custo zero', () => {
    expect(resolveTier(0, [0, 0, 0])).toBeNull();
  });

  /**
   * Catálogo homogêneo: pintar o topo de vermelho por 4% de diferença sugeriria uma
   * distância de custo que não existe.
   */
  it('não classifica quando a diferença entre o mais caro e o mais barato é pequena', () => {
    expect(resolveTier(1.04, [1, 1.02, 1.04])).toBeNull();
    /** 1,5× é a fronteira: a partir dela a posição volta a significar algo. */
    expect(resolveTier(1.5, [1, 1.2, 1.5])).toBe('high');
  });

  it('a mesma cifra muda de faixa se o catálogo for outro', () => {
    /** 40 é caro entre modelos baratos, e barato entre modelos caríssimos. */
    expect(resolveTier(40, [5, 10, 40])).toBe('high');
    expect(resolveTier(40, [40, 100, 400])).toBe('low');
  });
});

describe('useModelCostInfo', () => {
  it('devolve preço e faixa do modelo ativo', () => {
    withPricing(catalog);

    expect(render('AcmeAI', 'caro')).toEqual({
      endpoint: 'AcmeAI',
      modelId: 'caro',
      tier: 'high',
      inputCostPer1MUsd: 10,
      outputCostPer1MUsd: 30,
      usageGuidance: undefined,
    });
  });

  it('compara contra o catálogo inteiro, somando os endpoints', () => {
    withPricing({
      A: { barato: { inputCostPer1MUsd: 5 } },
      B: { medio: { inputCostPer1MUsd: 10 }, caro: { inputCostPer1MUsd: 40 } },
    });

    expect(render('B', 'caro')?.tier).toBe('high');
    expect(render('A', 'barato')?.tier).toBe('low');
  });

  it('devolve preço sem faixa quando não há base para calibrar', () => {
    withPricing({ AcmeAI: { unico: { inputCostPer1MUsd: 999 } } });

    expect(render('AcmeAI', 'unico')).toMatchObject({
      tier: null,
      inputCostPer1MUsd: 999,
    });
  });

  it('aceita modelo com só um dos dois preços cadastrados', () => {
    withPricing({
      AcmeAI: {
        'so-entrada': { inputCostPer1MUsd: 40 },
        b: { inputCostPer1MUsd: 5 },
        c: { inputCostPer1MUsd: 10 },
      },
    });

    expect(render('AcmeAI', 'so-entrada')).toMatchObject({
      tier: 'high',
      inputCostPer1MUsd: 40,
      outputCostPer1MUsd: undefined,
    });
  });

  it('repassa a orientação cadastrada à mão', () => {
    withPricing({
      AcmeAI: {
        ...catalog.AcmeAI,
        caro: { ...catalog.AcmeAI.caro, usageGuidance: 'Análise longa.' },
      },
    });

    expect(render('AcmeAI', 'caro')?.usageGuidance).toBe('Análise longa.');
  });

  it('casa endpoint e modelo sem olhar caixa', () => {
    withPricing(catalog);

    expect(render('acmeai', 'CARO')?.tier).toBe('high');
  });

  it('devolve null quando o modelo não tem dado, é o caso comum', () => {
    withPricing(catalog);

    expect(render('AcmeAI', 'sem-preco')).toBeNull();
  });

  it('devolve null sem dado, sem modelo ativo, ou em agent/assistant', () => {
    withPricing(undefined);
    expect(render('AcmeAI', 'caro')).toBeNull();

    withPricing(catalog);
    expect(render(undefined, 'caro')).toBeNull();
    expect(render('AcmeAI', undefined)).toBeNull();
    expect(render('AcmeAI', 'caro', true)).toBeNull();
  });

  it('não atribui preço de um endpoint a outro', () => {
    withPricing({ A: { modelo: { inputCostPer1MUsd: 5 } } });

    expect(render('B', 'modelo')).toBeNull();
  });
});
