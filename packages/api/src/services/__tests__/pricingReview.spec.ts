import { reviewCatalogPricing } from '../pricingReview';

describe('reviewCatalogPricing (D12, catálogo)', () => {
  it('modelo de chat sem preço na LiteLLM: recomenda, com o preço manual como sugestão', () => {
    const findings = reviewCatalogPricing({
      'tnb-gpt-5.6-terra': { mode: 'chat', manual: { prompt: 2, completion: 12 } },
    });

    expect(findings).toEqual([
      expect.objectContaining({
        kind: 'no_litellm_price',
        model: 'tnb-gpt-5.6-terra',
        suggested: { prompt: 2, completion: 12, source: 'preço manual do app' },
      }),
    ]);
  });

  it('sem preço manual, sugere a chave exata da tabela do código', () => {
    const findings = reviewCatalogPricing(
      { 'tnb-claude-opus-5': {} },
      { suggestFromTable: () => ({ prompt: 5, completion: 25 }) },
    );

    expect(findings[0].suggested).toEqual({
      prompt: 5,
      completion: 25,
      source: 'tabela do código',
    });
  });

  it('não reclama de embedding, nem de imagem com preço por imagem', () => {
    expect(
      reviewCatalogPricing({
        'tnb-gpt-image-1': { mode: 'image_generation', perImage: 0.04 },
        'tnb-embed': { mode: 'embedding' },
      }),
    ).toEqual([]);
  });

  it('modelo de imagem sem preço nenhum: recomenda (a imagem sairia sem débito)', () => {
    expect(reviewCatalogPricing({ 'tnb-nano-banana-pro': { mode: 'image_generation' } })).toEqual([
      expect.objectContaining({ kind: 'no_litellm_price', model: 'tnb-nano-banana-pro' }),
    ]);
  });

  it('preço manual divergindo mais de 10% do da LiteLLM', () => {
    const findings = reviewCatalogPricing({
      'tnb-gpt-5.6-luna': {
        mode: 'chat',
        prompt: 0.2,
        completion: 1.2,
        manual: { prompt: 0.22, completion: 1.32 },
      },
      'tnb-claude-opus-5': {
        mode: 'chat',
        prompt: 5,
        completion: 25,
        manual: { prompt: 5.4, completion: 26 },
      },
    });

    expect(findings.map((f) => [f.kind, f.model])).toEqual([
      ['manual_vs_litellm', 'tnb-gpt-5.6-luna'],
    ]);
  });

  it('mesmo modelo com preço diferente entre empresas', () => {
    const findings = reviewCatalogPricing({
      'tnb-claude-opus-5': { mode: 'chat', prompt: 5, completion: 25 },
      'tenante-claude-opus-5': { mode: 'chat', prompt: 5.5, completion: 27.5 },
      'holding-claude-opus-5': { mode: 'chat', prompt: 5, completion: 25 },
      'tnb-claude-sonnet-5': { mode: 'chat', prompt: 2, completion: 10 },
      'tenante-claude-sonnet-5': { mode: 'chat', prompt: 2, completion: 10 },
    });

    expect(findings).toEqual([
      expect.objectContaining({ kind: 'price_differs_across_companies', model: 'claude-opus-5' }),
    ]);
    expect(findings[0].detail).toContain('tenante 5.5/27.5');
  });

  it('nome sem prefixo de empresa não é comparado com o prefixado', () => {
    /* `claude-opus-5` tem resto `opus-5`; `tnb-claude-opus-5`, `claude-opus-5`:
     * bases diferentes, nada a comparar. */
    expect(
      reviewCatalogPricing({
        'claude-opus-5': { mode: 'chat', prompt: 1, completion: 1 },
        'tnb-claude-opus-5': { mode: 'chat', prompt: 5, completion: 25 },
      }),
    ).toEqual([]);
  });
});
