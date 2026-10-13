import { EModelEndpoint, Providers } from '../schemas';
import { isModelDocumentCapable, isNativeBedrockDocumentModel } from '../file-config';

/**
 * Estes testes existem por causa de um erro real de produção: um modelo servido pelo mesmo
 * endpoint que os modelos capazes recebeu um PDF no caminho nativo e o provider respondeu
 * `400 "This model doesn't support documents."`.
 *
 * A propriedade sob teste é sempre a mesma: **capacidade é por modelo, nunca por
 * endpoint**, e o default de quem não sabe é OCR.
 */
describe('isNativeBedrockDocumentModel', () => {
  it('aceita Claude, incluindo 3.x e prefixo de inference profile cross-region', () => {
    expect(isNativeBedrockDocumentModel('anthropic.claude-sonnet-4-6-20260101-v1:0')).toBe(true);
    expect(isNativeBedrockDocumentModel('us.anthropic.claude-sonnet-4-6-20260101-v1:0')).toBe(true);
    /** Claude 3.5 aceita documento; a regex de limite de tamanho do repo não o cobre. */
    expect(isNativeBedrockDocumentModel('anthropic.claude-3-5-sonnet-20241022-v2:0')).toBe(true);
  });

  it('aceita Nova mas NÃO o resto da família Amazon', () => {
    expect(isNativeBedrockDocumentModel('amazon.nova-pro-v1:0')).toBe(true);
    expect(isNativeBedrockDocumentModel('us.amazon.nova-lite-v1:0')).toBe(true);
    /** Titan é sub-família `amazon` e não aceita documento — por isso não basta olhar a sub-família. */
    expect(isNativeBedrockDocumentModel('amazon.titan-text-express-v1')).toBe(false);
  });

  it('rejeita as demais sub-famílias do Bedrock, mapeadas ou não', () => {
    expect(isNativeBedrockDocumentModel('openai.gpt-oss-120b-1:0')).toBe(false);
    expect(isNativeBedrockDocumentModel('meta.llama3-70b-instruct-v1:0')).toBe(false);
    /** Sub-famílias que o enum do repo não mapeia, mas que o Bedrock já serve hoje. */
    expect(isNativeBedrockDocumentModel('qwen.qwen3-32b-v1:0')).toBe(false);
    expect(isNativeBedrockDocumentModel('writer.palmyra-x5-v1:0')).toBe(false);
  });

  it('trata ausência de modelo como não capaz', () => {
    expect(isNativeBedrockDocumentModel(undefined)).toBe(false);
    expect(isNativeBedrockDocumentModel(null)).toBe(false);
    expect(isNativeBedrockDocumentModel('')).toBe(false);
  });
});

describe('isModelDocumentCapable', () => {
  describe('declaração do catálogo tem precedência', () => {
    it('confia no `true` do catálogo mesmo em endpoint proxy opaco', () => {
      expect(
        isModelDocumentCapable({
          endpoint: 'AiHub',
          endpointType: EModelEndpoint.custom,
          model: 'holding-claude-sonnet-5',
          declaredSupport: true,
        }),
      ).toBe(true);
    });

    it('confia no `false` do catálogo mesmo quando o resto indicaria capacidade', () => {
      expect(
        isModelDocumentCapable({
          endpoint: EModelEndpoint.anthropic,
          model: 'claude-sonnet-5',
          declaredSupport: false,
        }),
      ).toBe(false);
    });
  });

  describe('endpoint proxy sem declaração', () => {
    /**
     * O caso que produziu o erro em produção. Os modelos chegam como alias com prefixo de
     * empresa, então o nome não revela a família e afirmar capacidade é justamente o bug.
     */
    it('não afirma capacidade para alias de proxy — cai pro OCR', () => {
      expect(
        isModelDocumentCapable({
          endpoint: 'AiHub',
          endpointType: EModelEndpoint.custom,
          model: 'holding-gpt-5.6-sol',
        }),
      ).toBe(false);
    });

    it('vale também para alias de modelo que por trás É capaz — sem dado, não afirma', () => {
      expect(
        isModelDocumentCapable({
          endpoint: 'AiHub',
          endpointType: EModelEndpoint.custom,
          model: 'holding-claude-sonnet-5',
        }),
      ).toBe(false);
    });
  });

  describe('endpoint bedrock direto', () => {
    it('decide pelo ID nativo do modelo, não pelo endpoint', () => {
      const base = { endpoint: EModelEndpoint.bedrock, endpointType: EModelEndpoint.bedrock };
      expect(
        isModelDocumentCapable({ ...base, model: 'anthropic.claude-sonnet-4-6-20260101-v1:0' }),
      ).toBe(true);
      expect(isModelDocumentCapable({ ...base, model: 'openai.gpt-oss-120b-1:0' })).toBe(false);
      expect(isModelDocumentCapable({ ...base, model: 'amazon.titan-text-express-v1' })).toBe(
        false,
      );
    });

    it('sem modelo, não afirma capacidade', () => {
      expect(isModelDocumentCapable({ endpoint: EModelEndpoint.bedrock })).toBe(false);
    });
  });

  describe('Azure OpenAI', () => {
    it('só é capaz com a Responses API ligada', () => {
      expect(
        isModelDocumentCapable({
          endpoint: EModelEndpoint.azureOpenAI,
          model: 'gpt-5.6',
          useResponsesApi: true,
        }),
      ).toBe(true);
      expect(
        isModelDocumentCapable({
          endpoint: EModelEndpoint.azureOpenAI,
          model: 'gpt-5.6',
          useResponsesApi: false,
        }),
      ).toBe(false);
      expect(
        isModelDocumentCapable({ endpoint: EModelEndpoint.azureOpenAI, model: 'gpt-5.6' }),
      ).toBe(false);
    });
  });

  describe('endpoints de provider direto', () => {
    /** Aqui o endpoint identifica a família, então continua valendo a lista existente. */
    it('mantém capacidade para providers diretos', () => {
      expect(isModelDocumentCapable({ endpoint: EModelEndpoint.anthropic })).toBe(true);
      expect(isModelDocumentCapable({ endpoint: EModelEndpoint.openAI })).toBe(true);
      expect(isModelDocumentCapable({ endpoint: EModelEndpoint.google })).toBe(true);
      expect(isModelDocumentCapable({ provider: Providers.OPENROUTER })).toBe(true);
    });

    it('nega provider desconhecido', () => {
      expect(isModelDocumentCapable({ endpoint: 'algum-provider-novo' })).toBe(false);
      expect(isModelDocumentCapable({})).toBe(false);
    });
  });
});

describe('isModelDocumentCapable — provider concreto atrás de endpoint custom', () => {
  /**
   * Um provider direto servido por um endpoint `custom` continua sendo família
   * identificada. O que torna o `custom` ambíguo é ele não revelar a família — não o rótulo
   * "custom" em si. Confundir os dois casos rebaixaria para OCR modelos que hoje funcionam
   * no caminho nativo.
   */
  it('confia no provider quando ele é um provider direto conhecido', () => {
    expect(
      isModelDocumentCapable({
        endpoint: 'Moonshot',
        endpointType: EModelEndpoint.custom,
        provider: Providers.MOONSHOT,
        model: 'kimi-k2.5',
      }),
    ).toBe(true);
  });

  it('não confia quando o provider é apenas o nome do endpoint proxy', () => {
    expect(
      isModelDocumentCapable({
        endpoint: 'AiHub',
        endpointType: EModelEndpoint.custom,
        provider: 'AiHub',
        model: 'holding-claude-sonnet-5',
      }),
    ).toBe(false);
  });

  it('declaração negativa do catálogo vence o provider conhecido', () => {
    expect(
      isModelDocumentCapable({
        endpoint: 'Moonshot',
        endpointType: EModelEndpoint.custom,
        provider: Providers.MOONSHOT,
        model: 'kimi-k2.5',
        declaredSupport: false,
      }),
    ).toBe(false);
  });
});

describe('isModelDocumentCapable — caixa do nome do provider', () => {
  /**
   * O provider chega com caixa inconsistente do backend. Antes isso era mascarado: o gate
   * por endpoint `custom` liberava tudo, então errar a caixa não tinha efeito visível. Com o
   * gate correto, comparação sensível a caixa passaria a rebaixar para OCR modelos que hoje
   * funcionam no caminho nativo.
   */
  it.each([['Moonshot'], ['moonshot'], ['MOONSHOT']])(
    'reconhece o provider independentemente da caixa (%s)',
    (providerName) => {
      expect(
        isModelDocumentCapable({
          endpoint: EModelEndpoint.agents,
          endpointType: EModelEndpoint.custom,
          provider: providerName,
        }),
      ).toBe(true);
    },
  );

  it('reconhece provider com caixa mista já existente no enum', () => {
    expect(isModelDocumentCapable({ provider: 'OpenAI' })).toBe(true);
    expect(isModelDocumentCapable({ provider: 'openAI' })).toBe(true);
  });
});
