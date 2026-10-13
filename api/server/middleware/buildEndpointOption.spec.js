/**
 * Wrap parseCompactConvo: the REAL function runs, but jest can observe
 * calls and return values. Must be declared before require('./buildEndpointOption')
 * so the destructured reference in the middleware captures the wrapper.
 */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    parseCompactConvo: jest.fn((...args) => actual.parseCompactConvo(...args)),
  };
});

jest.mock('@librechat/data-schemas', () => {
  const actual = jest.requireActual('@librechat/data-schemas');
  return {
    ...actual,
    logger: {
      error: jest.fn(),
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
    },
  };
});

const { EModelEndpoint, parseCompactConvo } = require('librechat-data-provider');
const { logger } = require('@librechat/data-schemas');

const mockBuildOptions = jest.fn((_endpoint, parsedBody) => ({
  ...parsedBody,
  endpoint: _endpoint,
}));
const mockAgentBuildOptions = jest.fn((_req, endpoint, parsedBody) => ({
  ...parsedBody,
  endpoint,
}));

jest.mock('~/server/services/Endpoints/azureAssistants', () => ({
  buildOptions: mockBuildOptions,
}));
jest.mock('~/server/services/Endpoints/assistants', () => ({
  buildOptions: mockBuildOptions,
}));
jest.mock('~/server/services/Endpoints/agents', () => ({
  buildOptions: mockAgentBuildOptions,
}));

jest.mock('~/models', () => ({
  updateFilesUsage: jest.fn(),
}));
const { updateFilesUsage } = require('~/models');

const mockGetEndpointsConfig = jest.fn();
jest.mock('~/server/services/Config', () => ({
  getEndpointsConfig: (...args) => mockGetEndpointsConfig(...args),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  handleError: jest.fn(),
}));

const buildEndpointOption = require('./buildEndpointOption');

const createReq = (body, config = {}) => ({
  body,
  config,
  baseUrl: '/api/chat',
});

const createRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

describe('buildEndpointOption - defaultParamsEndpoint parsing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should pass defaultParamsEndpoint to parseCompactConvo and preserve maxOutputTokens', async () => {
    mockGetEndpointsConfig.mockResolvedValue({
      AnthropicClaude: {
        type: EModelEndpoint.custom,
        customParams: {
          defaultParamsEndpoint: EModelEndpoint.anthropic,
        },
      },
    });

    const req = createReq(
      {
        endpoint: 'AnthropicClaude',
        endpointType: EModelEndpoint.custom,
        model: 'anthropic/claude-opus-4.5',
        temperature: 0.7,
        maxOutputTokens: 8192,
        topP: 0.9,
        maxContextTokens: 50000,
      },
      { modelSpecs: null },
    );

    await buildEndpointOption(req, createRes(), jest.fn());

    expect(parseCompactConvo).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultParamsEndpoint: EModelEndpoint.anthropic,
      }),
    );

    const parsedResult = parseCompactConvo.mock.results[0].value;
    expect(parsedResult.maxOutputTokens).toBe(8192);
    expect(parsedResult.topP).toBe(0.9);
    expect(parsedResult.temperature).toBe(0.7);
    expect(parsedResult.maxContextTokens).toBe(50000);
  });

  it('should strip maxOutputTokens when no defaultParamsEndpoint is configured', async () => {
    mockGetEndpointsConfig.mockResolvedValue({
      MyOpenRouter: {
        type: EModelEndpoint.custom,
      },
    });

    const req = createReq(
      {
        endpoint: 'MyOpenRouter',
        endpointType: EModelEndpoint.custom,
        model: 'gpt-4o',
        temperature: 0.7,
        maxOutputTokens: 8192,
        max_tokens: 4096,
      },
      { modelSpecs: null },
    );

    await buildEndpointOption(req, createRes(), jest.fn());

    expect(parseCompactConvo).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultParamsEndpoint: undefined,
      }),
    );

    const parsedResult = parseCompactConvo.mock.results[0].value;
    expect(parsedResult.maxOutputTokens).toBeUndefined();
    expect(parsedResult.max_tokens).toBe(4096);
    expect(parsedResult.temperature).toBe(0.7);
  });

  it('should strip bedrock region from custom endpoint without defaultParamsEndpoint', async () => {
    mockGetEndpointsConfig.mockResolvedValue({
      MyEndpoint: {
        type: EModelEndpoint.custom,
      },
    });

    const req = createReq(
      {
        endpoint: 'MyEndpoint',
        endpointType: EModelEndpoint.custom,
        model: 'gpt-4o',
        temperature: 0.7,
        region: 'us-east-1',
      },
      { modelSpecs: null },
    );

    await buildEndpointOption(req, createRes(), jest.fn());

    const parsedResult = parseCompactConvo.mock.results[0].value;
    expect(parsedResult.region).toBeUndefined();
    expect(parsedResult.temperature).toBe(0.7);
  });

  it('should pass defaultParamsEndpoint when re-parsing enforced model spec', async () => {
    mockGetEndpointsConfig.mockResolvedValue({
      AnthropicClaude: {
        type: EModelEndpoint.custom,
        customParams: {
          defaultParamsEndpoint: EModelEndpoint.anthropic,
        },
      },
    });

    const modelSpec = {
      name: 'claude-opus-4.5',
      preset: {
        endpoint: 'AnthropicClaude',
        endpointType: EModelEndpoint.custom,
        model: 'anthropic/claude-opus-4.5',
        temperature: 0.7,
        maxOutputTokens: 8192,
        maxContextTokens: 50000,
      },
    };

    const req = createReq(
      {
        endpoint: 'AnthropicClaude',
        endpointType: EModelEndpoint.custom,
        spec: 'claude-opus-4.5',
        model: 'anthropic/claude-opus-4.5',
        temperature: 0.1,
        topP: 0.2,
        chatProjectId: 'project-1',
      },
      {
        modelSpecs: {
          enforce: true,
          list: [modelSpec],
        },
      },
    );
    req.baseUrl = '/api/agents/chat';

    await buildEndpointOption(req, createRes(), jest.fn());

    const enforcedCall = parseCompactConvo.mock.calls[1];
    expect(enforcedCall[0]).toEqual(
      expect.objectContaining({
        defaultParamsEndpoint: EModelEndpoint.anthropic,
      }),
    );

    const enforcedResult = parseCompactConvo.mock.results[1].value;
    expect(enforcedResult.maxOutputTokens).toBe(8192);
    expect(enforcedResult.temperature).toBe(0.7);
    expect(enforcedResult.topP).toBeUndefined();
    expect(enforcedResult.maxContextTokens).toBe(50000);
    expect(enforcedResult.chatProjectId).toBe('project-1');
    expect(req.body.endpointOption.chatProjectId).toBe('project-1');
  });

  it('should rebuild enforced custom specs from the backend preset when compact parsing drops raw fields', async () => {
    mockGetEndpointsConfig.mockResolvedValue({});

    const modelSpec = {
      name: 'approved-custom',
      preset: {
        endpoint: 'Mock Provider A',
        endpointType: EModelEndpoint.custom,
        model: 'mock-model-a',
        promptPrefix: 'Use the approved custom model spec.',
      },
    };

    const req = createReq(
      {
        endpoint: 'Mock Provider A',
        endpointType: EModelEndpoint.custom,
        spec: 'approved-custom',
        model: { stale: 'cached-client-value' },
        agent_id: 'agent_from_cached_client_state',
        chatProjectId: 'project-1',
      },
      {
        modelSpecs: {
          enforce: true,
          list: [modelSpec],
        },
      },
    );
    req.baseUrl = '/api/agents/chat';

    await buildEndpointOption(req, createRes(), jest.fn());

    expect(parseCompactConvo.mock.results[0].value).toEqual({});
    expect(req.body.endpointOption.spec).toBe('approved-custom');
    expect(req.body.endpointOption.model).toBe('mock-model-a');
    expect(req.body.endpointOption.promptPrefix).toBe('Use the approved custom model spec.');
    expect(req.body.endpointOption.chatProjectId).toBe('project-1');
  });

  it('should restore private model spec preset fields in non-enforced mode', async () => {
    mockGetEndpointsConfig.mockResolvedValue({});

    const modelSpec = {
      name: 'guarded-openai',
      iconURL: 'openAI',
      preset: {
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
        promptPrefix: 'private prompt prefix',
        instructions: 'private instructions',
        additional_instructions: 'private additional instructions',
        temperature: 0.2,
        maxContextTokens: 10000,
      },
    };

    const req = createReq(
      {
        endpoint: EModelEndpoint.openAI,
        spec: 'guarded-openai',
        model: 'gpt-4o',
        temperature: 0.8,
      },
      {
        modelSpecs: {
          enforce: false,
          list: [modelSpec],
        },
      },
    );
    req.baseUrl = '/api/agents/chat';

    await buildEndpointOption(req, createRes(), jest.fn());

    expect(req.body.endpointOption.promptPrefix).toBe('private prompt prefix');
    expect(req.body.endpointOption.instructions).toBeUndefined();
    expect(req.body.endpointOption.additional_instructions).toBeUndefined();
    expect(req.body.endpointOption.temperature).toBe(0.8);
    expect(req.body.endpointOption.maxContextTokens).toBeUndefined();
    expect(req.body.endpointOption.iconURL).toBe('openAI');
  });

  it('should reject non-enforced model specs for a different endpoint', async () => {
    mockGetEndpointsConfig.mockResolvedValue({});

    const req = createReq(
      {
        endpoint: EModelEndpoint.openAI,
        spec: 'guarded-google',
        model: 'gpt-4o',
      },
      {
        modelSpecs: {
          enforce: false,
          list: [
            {
              name: 'guarded-google',
              preset: {
                endpoint: EModelEndpoint.google,
                model: 'gemini-pro',
                promptPrefix: 'private google prompt',
              },
            },
          ],
        },
      },
    );
    const res = createRes();
    const next = jest.fn();
    const { handleError } = require('@librechat/api');

    await buildEndpointOption(req, res, next);

    expect(handleError).toHaveBeenCalledWith(res, { text: 'Model spec mismatch' });
    expect(mockAgentBuildOptions).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('should restore private model spec examples when the parser supplies an empty default', async () => {
    mockGetEndpointsConfig.mockResolvedValue({});

    const examples = [{ input: { content: 'hello' }, output: { content: 'world' } }];
    const req = createReq(
      {
        endpoint: EModelEndpoint.google,
        spec: 'guarded-google',
        model: 'gemini-pro',
      },
      {
        modelSpecs: {
          enforce: false,
          list: [
            {
              name: 'guarded-google',
              preset: {
                endpoint: EModelEndpoint.google,
                model: 'gemini-pro',
                examples,
              },
            },
          ],
        },
      },
    );
    req.baseUrl = '/api/agents/chat';

    await buildEndpointOption(req, createRes(), jest.fn());

    expect(req.body.endpointOption.examples).toEqual(examples);
  });

  it('should resolve special variables for restored non-agent promptPrefix', async () => {
    mockGetEndpointsConfig.mockResolvedValue({});

    const req = createReq(
      {
        endpoint: EModelEndpoint.assistants,
        spec: 'guarded-assistant',
        assistant_id: 'asst_123',
      },
      {
        modelSpecs: {
          enforce: false,
          list: [
            {
              name: 'guarded-assistant',
              preset: {
                endpoint: EModelEndpoint.assistants,
                assistant_id: 'asst_123',
                promptPrefix: 'Help {{current_user}}.',
              },
            },
          ],
        },
      },
    );
    req.user = { name: 'Ada' };

    await buildEndpointOption(req, createRes(), jest.fn());

    expect(req.body.endpointOption.promptPrefix).toBe('Help Ada.');
  });

  it('blocks a filtered profile name before a non-agent endpoint is built', async () => {
    mockGetEndpointsConfig.mockResolvedValue({});

    const req = createReq(
      {
        endpoint: EModelEndpoint.assistants,
        spec: 'guarded-assistant',
        assistant_id: 'asst_123',
      },
      {
        filters: {
          prompts: {
            pii: {
              fields: ['preset_text'],
              starterPatterns: [],
              customPatterns: [
                {
                  id: 'submitted-content',
                  label: 'submitted content',
                  regex: 'BLOCK-[A-Z]+',
                },
              ],
            },
          },
        },
        modelSpecs: {
          enforce: false,
          list: [
            {
              name: 'guarded-assistant',
              preset: {
                endpoint: EModelEndpoint.assistants,
                assistant_id: 'asst_123',
                promptPrefix: 'Help {{current_user}}.',
              },
            },
          ],
        },
      },
    );
    req.user = { name: 'BLOCK-NAME' };
    const res = createRes();
    const next = jest.fn();

    await buildEndpointOption(req, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'content_filter_block',
        source: 'prompt',
        field: 'preset_text',
      }),
    );
    expect(mockBuildOptions).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('applies agent-instruction policy to the profile name substituted into a prompt prefix', async () => {
    mockGetEndpointsConfig.mockResolvedValue({});

    const req = createReq(
      {
        endpoint: EModelEndpoint.assistants,
        spec: 'guarded-assistant',
        assistant_id: 'asst_123',
      },
      {
        filters: {
          agentInstructions: {
            pii: {
              fields: ['instructions'],
              starterPatterns: [],
              customPatterns: [
                {
                  id: 'submitted-content',
                  label: 'submitted content',
                  regex: 'BLOCK-[A-Z]+',
                },
              ],
            },
          },
        },
        modelSpecs: {
          enforce: false,
          list: [
            {
              name: 'guarded-assistant',
              preset: {
                endpoint: EModelEndpoint.assistants,
                assistant_id: 'asst_123',
                promptPrefix: 'Help {{current_user}}.',
              },
            },
          ],
        },
      },
    );
    req.user = { name: 'BLOCK-NAME' };
    const res = createRes();

    await buildEndpointOption(req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'content_filter_block',
        source: 'agent_instruction',
        field: 'instructions',
      }),
    );
    expect(mockBuildOptions).not.toHaveBeenCalled();
  });

  it('does not assign user provenance to static model-spec prompt text', async () => {
    mockGetEndpointsConfig.mockResolvedValue({});

    const req = createReq(
      {
        endpoint: EModelEndpoint.assistants,
        spec: 'guarded-assistant',
        assistant_id: 'asst_123',
      },
      {
        filters: {
          prompts: {
            pii: {
              fields: ['preset_text'],
              starterPatterns: [],
              customPatterns: [
                {
                  id: 'submitted-content',
                  label: 'submitted content',
                  regex: 'BLOCK-[A-Z]+',
                },
              ],
            },
          },
        },
        modelSpecs: {
          enforce: false,
          list: [
            {
              name: 'guarded-assistant',
              preset: {
                endpoint: EModelEndpoint.assistants,
                assistant_id: 'asst_123',
                promptPrefix: 'Administrator text BLOCK-STATIC. Help {{current_user}}.',
              },
            },
          ],
        },
      },
    );
    req.user = { name: 'Ada' };
    const res = createRes();
    const next = jest.fn();

    await buildEndpointOption(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(req.body.endpointOption.promptPrefix).toBe('Administrator text BLOCK-STATIC. Help Ada.');
    expect(mockBuildOptions).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('should leave restored agent promptPrefix variables for agent initialization', async () => {
    mockGetEndpointsConfig.mockResolvedValue({});

    const req = createReq(
      {
        endpoint: EModelEndpoint.openAI,
        spec: 'guarded-openai',
        model: 'gpt-4o',
      },
      {
        modelSpecs: {
          enforce: false,
          list: [
            {
              name: 'guarded-openai',
              preset: {
                endpoint: EModelEndpoint.openAI,
                model: 'gpt-4o',
                promptPrefix: 'Help {{current_user}}.',
              },
            },
          ],
        },
      },
    );
    req.baseUrl = '/api/agents/chat';
    req.user = { name: 'Ada' };

    await buildEndpointOption(req, createRes(), jest.fn());

    expect(req.body.endpointOption.promptPrefix).toBe('Help {{current_user}}.');
  });

  it('should fall back to OpenAI schema when getEndpointsConfig fails', async () => {
    mockGetEndpointsConfig.mockRejectedValue(new Error('Config unavailable'));

    const req = createReq(
      {
        endpoint: 'AnthropicClaude',
        endpointType: EModelEndpoint.custom,
        model: 'anthropic/claude-opus-4.5',
        temperature: 0.7,
        maxOutputTokens: 8192,
        max_tokens: 4096,
      },
      { modelSpecs: null },
    );

    await buildEndpointOption(req, createRes(), jest.fn());

    expect(parseCompactConvo).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultParamsEndpoint: undefined,
      }),
    );

    const parsedResult = parseCompactConvo.mock.results[0].value;
    expect(parsedResult.maxOutputTokens).toBeUndefined();
    expect(parsedResult.max_tokens).toBe(4096);
  });

  it('does not log submitted content when compact conversation parsing fails', async () => {
    const secret = 'PRIVATE-SUBMITTED-CONTENT';
    const parseError = new Error('Invalid compact conversation');
    parseCompactConvo.mockImplementationOnce(() => {
      throw parseError;
    });
    mockGetEndpointsConfig.mockResolvedValue({});

    const req = createReq(
      {
        endpoint: secret,
        endpointType: EModelEndpoint.custom,
        text: secret,
      },
      { modelSpecs: null },
    );
    const res = createRes();
    const { handleError } = require('@librechat/api');

    await buildEndpointOption(req, res, jest.fn());

    expect(logger.error).toHaveBeenCalledWith('Error parsing compact conversation', parseError);
    expect(logger.debug).not.toHaveBeenCalled();
    expect(JSON.stringify([...logger.error.mock.calls, ...logger.debug.mock.calls])).not.toContain(
      secret,
    );
    expect(handleError).toHaveBeenCalledWith(res, { text: 'Error parsing conversation' });
  });

  it('should scope non-agent chat attachment usage updates to the authenticated user', async () => {
    const attachments = Promise.resolve([]);
    updateFilesUsage.mockReturnValueOnce(attachments);
    mockGetEndpointsConfig.mockResolvedValue({});

    const req = createReq(
      {
        endpoint: EModelEndpoint.assistants,
        assistant_id: 'asst_123',
        files: [{ file_id: 'forged-file-id' }],
      },
      { modelSpecs: null },
    );
    req.user = { id: 'user-1' };

    await buildEndpointOption(req, createRes(), jest.fn());

    expect(updateFilesUsage).toHaveBeenCalledWith(req.body.files, undefined, {
      user: 'user-1',
      tenantId: undefined,
    });
    expect(req.body.endpointOption.attachments).toBe(attachments);
  });

  it('should not enter the enforce branch when modelSpecs.list is empty', async () => {
    mockGetEndpointsConfig.mockResolvedValue({});

    const req = createReq(
      {
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4',
      },
      {
        modelSpecs: {
          enforce: true,
          list: [],
        },
      },
    );
    const res = createRes();
    const { handleError } = require('@librechat/api');

    await buildEndpointOption(req, res, jest.fn());

    expect(handleError).not.toHaveBeenCalledWith(
      res,
      expect.objectContaining({ text: 'No model spec selected' }),
    );
    expect(handleError).not.toHaveBeenCalledWith(
      res,
      expect.objectContaining({ text: 'Invalid model spec' }),
    );
  });
});

/**
 * Sob `modelSpecs.enforce`, o corpo da requisição é substituído pelo preset da
 * spec — é isso que impede alguém de pedir o modelo de outra empresa e jogar o
 * custo na conta errada.
 *
 * Só que isso descartava TAMBÉM as escolhas do usuário na conversa. O toggle de
 * busca na web aparecia na tela, o usuário ligava, e o `web_search` sumia antes
 * de chegar na ferramenta: nenhum erro, nenhuma busca.
 *
 * Modelo e endpoint continuam vindo da spec; só as escolhas do usuário voltam.
 */
describe('buildEndpointOption - enforce preserva escolhas do usuário', () => {
  const config = {
    modelSpecs: {
      enforce: true,
      list: [
        {
          name: 'claude-sonnet-5',
          label: 'Claude Sonnet 5',
          preset: { endpoint: 'Acme', model: 'tenante-claude-sonnet-5' },
        },
      ],
    },
  };

  const req = (body) => ({
    ...createReq({ endpoint: 'Acme', endpointType: EModelEndpoint.custom, ...body }, config),
    /* Desde o v0.8.x todo chat de modelo (inclusive endpoint custom) posta em
     * /api/agents/chat; em /api/chat não há mais builder para `custom`. */
    baseUrl: '/api/agents/chat',
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetEndpointsConfig.mockResolvedValue({ Acme: { type: EModelEndpoint.custom } });
  });

  it('mantém o web_search ligado pelo usuário', async () => {
    const r = req({ spec: 'claude-sonnet-5', web_search: true });

    await buildEndpointOption(r, createRes(), jest.fn());

    expect(r.body.endpointOption?.web_search).toBe(true);
  });

  it('não liga a busca sozinho quando o usuário não pediu', async () => {
    const r = req({ spec: 'claude-sonnet-5' });

    await buildEndpointOption(r, createRes(), jest.fn());

    expect(r.body.endpointOption?.web_search).toBeFalsy();
  });

  it('o modelo continua vindo da spec, não do corpo do usuário', async () => {
    const r = req({ spec: 'claude-sonnet-5', model: 'tnb-claude-opus-4-6', web_search: true });

    await buildEndpointOption(r, createRes(), jest.fn());

    expect(r.body.endpointOption?.model).toBe('tenante-claude-sonnet-5');
    expect(r.body.endpointOption?.web_search).toBe(true);
  });
});

describe('buildEndpointOption - campos privados de spec no pipeline de agentes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetEndpointsConfig.mockResolvedValue({ Acme: { type: EModelEndpoint.custom } });
  });

  /**
   * Todo chat do LibreChat moderno posta em /api/agents/chat — inclusive quando o
   * usuário escolheu um spec de MODELO num endpoint custom. Como `isAgents` era
   * verdadeiro, o bloco que aplica os campos privados do spec (promptPrefix,
   * instructions…) era pulado, e o system prompt do spec nunca chegava ao modelo.
   * O campo é privado de propósito: não vai no /api/config, então o cliente
   * também não pode enviá-lo. Sem isto, ele simplesmente não existe em runtime.
   */
  const specDeModelo = {
    name: 'claude-sonnet-5',
    preset: {
      endpoint: 'Acme',
      model: 'holding-claude-sonnet-5',
      promptPrefix: 'Você é o Acme, assistente interno do grupo.',
    },
  };

  it('aplica promptPrefix de spec de modelo em requisição pelo pipeline de agentes', async () => {
    const req = {
      body: { endpoint: 'Acme', endpointType: EModelEndpoint.custom, spec: 'claude-sonnet-5' },
      config: { modelSpecs: { list: [specDeModelo], enforce: true } },
      baseUrl: '/api/agents/chat',
    };
    const res = createRes();
    const next = jest.fn();

    await buildEndpointOption(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(req.body.promptPrefix).toBe(specDeModelo.preset.promptPrefix);
  });

  /**
   * Spec que aponta para um AGENTE de verdade tem instruções próprias no
   * documento do agente. Sobrescrever com o promptPrefix do spec quebraria, por
   * exemplo, os agentes de geração de imagem — cuja instrução é o que os faz
   * chamar a ferramenta.
   */
  it('NAO aplica promptPrefix quando o spec aponta para um agente', async () => {
    const specDeAgente = {
      name: 'nano-banana-flash-agent',
      preset: { endpoint: 'agents', agent_id: 'agent_abc', promptPrefix: 'nao deve vazar' },
    };
    const req = {
      body: { endpoint: EModelEndpoint.agents, spec: 'nano-banana-flash-agent' },
      config: { modelSpecs: { list: [specDeAgente], enforce: true } },
      baseUrl: '/api/agents/chat',
    };
    const res = createRes();
    const next = jest.fn();

    await buildEndpointOption(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(req.body.promptPrefix).toBeUndefined();
  });
});

/**
 * `modelSpecs.enforce` no caminho de agentes (onde todo chat posta). Antes a isenção
 * por `isAgents` desligava o enforce em todo chat e um pedido montado à mão usava
 * modelo não publicado — inclusive o de outra empresa no mesmo gateway.
 */
describe('buildEndpointOption - enforce no caminho de agentes', () => {
  const sonnet = {
    name: 'claude-sonnet-5',
    label: 'Claude Sonnet 5',
    preset: {
      endpoint: 'Acme',
      model: 'tenante-claude-sonnet-5',
      promptPrefix: 'Você é o assistente da Tenante.',
    },
  };
  const config = {
    modelSpecs: { enforce: true, list: [sonnet], addedEndpoints: ['agents', 'bedrock'] },
  };
  const agentsReq = (body) => ({
    body: { endpointType: EModelEndpoint.custom, ...body },
    config,
    baseUrl: '/api/agents/chat',
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetEndpointsConfig.mockResolvedValue({
      Acme: { type: EModelEndpoint.custom },
      bedrock: {},
    });
  });

  it('modelo de outra empresa sem spec é recusado e não chega ao builder', async () => {
    const { handleError } = require('@librechat/api');
    const req = agentsReq({ endpoint: 'Acme', model: 'tnb-claude-opus-4-6' });
    const next = jest.fn();

    await buildEndpointOption(req, createRes(), next);

    expect(handleError).toHaveBeenCalledWith(expect.anything(), {
      text: 'No model spec selected',
    });
    expect(next).not.toHaveBeenCalled();
    expect(mockAgentBuildOptions).not.toHaveBeenCalled();
  });

  it('spec inexistente é recusada', async () => {
    const { handleError } = require('@librechat/api');
    const req = agentsReq({ endpoint: 'Acme', spec: 'inventada', model: 'tnb-x' });
    const next = jest.fn();

    await buildEndpointOption(req, createRes(), next);

    expect(handleError).toHaveBeenCalledWith(expect.anything(), { text: 'Invalid model spec' });
    expect(next).not.toHaveBeenCalled();
  });

  it('conversa antiga sem spec, com modelo publicado: aplica a spec inferida', async () => {
    const req = agentsReq({ endpoint: 'Acme', model: 'tenante-claude-sonnet-5' });
    const next = jest.fn();

    await buildEndpointOption(req, createRes(), next);

    expect(next).toHaveBeenCalled();
    expect(req.body.spec).toBe('claude-sonnet-5');
    expect(req.body.endpointOption).toMatchObject({
      spec: 'claude-sonnet-5',
      model: 'tenante-claude-sonnet-5',
    });
    /* Campo privado da spec vai para o carregador do agente efêmero. */
    expect(req.body.promptPrefix).toBe(sonnet.preset.promptPrefix);
  });

  it('endpoint publicado em addedEndpoints segue de uso direto, com o modelo do pedido', async () => {
    const req = agentsReq({
      endpoint: 'bedrock',
      endpointType: undefined,
      model: 'anthropic.claude-3-haiku',
    });
    const next = jest.fn();

    await buildEndpointOption(req, createRes(), next);

    expect(next).toHaveBeenCalled();
    expect(req.body.endpointOption?.model).toBe('anthropic.claude-3-haiku');
  });

  it('agente de verdade (endpoint agents) não passa pelo enforce', async () => {
    const { handleError } = require('@librechat/api');
    const req = agentsReq({ endpoint: EModelEndpoint.agents, agent_id: 'agent_abc' });
    const next = jest.fn();

    await buildEndpointOption(req, createRes(), next);

    expect(handleError).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });
});

/**
 * Sob enforce, o `canAccessAgentFromBody` (upstream #15256) confere o acesso ao agente DA
 * SPEC quando o pedido nomeia uma spec de agente. O agente que roda tem de ser esse, e não
 * o `agent_id` do corpo: senão a checagem valia para um agente e o pedido rodava outro.
 */
describe('buildEndpointOption - agente de spec sob enforce', () => {
  const specDeAgente = {
    name: 'agente-imagem',
    label: 'Imagem',
    preset: { endpoint: EModelEndpoint.agents, agent_id: 'agent_da_spec' },
  };
  const specDeModelo = {
    name: 'claude-sonnet-5',
    label: 'Claude Sonnet 5',
    preset: { endpoint: 'Acme', model: 'tenante-claude-sonnet-5' },
  };
  const agentsReq = (body, modelSpecs) => ({
    body: { endpoint: EModelEndpoint.agents, ...body },
    config: { modelSpecs },
    baseUrl: '/api/agents/chat',
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetEndpointsConfig.mockResolvedValue({});
  });

  it('roda o agente da spec, não o agent_id do corpo', async () => {
    const req = agentsReq(
      { spec: 'agente-imagem', agent_id: 'agent_de_outra_pessoa' },
      { enforce: true, list: [specDeAgente, specDeModelo] },
    );
    const next = jest.fn();

    await buildEndpointOption(req, createRes(), next);

    expect(next).toHaveBeenCalled();
    expect(req.body.agent_id).toBe('agent_da_spec');
    expect(req.body.endpointOption.agent_id).toBe('agent_da_spec');
  });

  it('preset sem endpoint (inferido como agents) também fixa o agente', async () => {
    const semEndpoint = { ...specDeAgente, preset: { agent_id: 'agent_da_spec' } };
    const req = agentsReq(
      { spec: 'agente-imagem', agent_id: 'agent_de_outra_pessoa' },
      { enforce: true, list: [semEndpoint] },
    );

    await buildEndpointOption(req, createRes(), jest.fn());

    expect(req.body.endpointOption.agent_id).toBe('agent_da_spec');
  });

  it('sem enforce, vale o agent_id do corpo (é nele que o acesso foi conferido)', async () => {
    const req = agentsReq(
      { spec: 'agente-imagem', agent_id: 'agent_escolhido' },
      { enforce: false, list: [specDeAgente] },
    );

    await buildEndpointOption(req, createRes(), jest.fn());

    expect(req.body.endpointOption.agent_id).toBe('agent_escolhido');
  });

  it('spec de modelo ou inexistente num pedido de agente não troca o agente', async () => {
    for (const spec of ['claude-sonnet-5', 'inventada']) {
      const req = agentsReq(
        { spec, agent_id: 'agent_escolhido' },
        { enforce: true, list: [specDeAgente, specDeModelo] },
      );

      await buildEndpointOption(req, createRes(), jest.fn());

      expect(req.body.endpointOption.agent_id).toBe('agent_escolhido');
    }
  });
});
