jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn(), debug: jest.fn(), warn: jest.fn() },
}));
jest.mock('@librechat/api', () => {
  const {
    getModelRefusalInfo,
    checkBudgetRunGuard,
    checkBudgetAfterTools,
    isLengthStop,
    capOutputOptions,
  } = jest.requireActual('@librechat/api');
  return {
    sendEvent: jest.fn(),
    emitEvent: jest.fn(),
    createToolExecuteHandler: jest.fn(),
    markSummarizationUsage: (usage) => usage,
    getModelRefusalInfo,
    checkBudgetRunGuard,
    checkBudgetAfterTools,
    isLengthStop,
    capOutputOptions,
    /* Contagem determinística: uma palavra = um token. */
    countTokens: async (text = '') => text.split(/\s+/).filter(Boolean).length,
  };
});
jest.mock('~/server/services/Files/Citations', () => ({
  processFileCitations: jest.fn(),
}));
jest.mock('~/server/services/Files/Code/process', () => ({
  processCodeOutput: jest.fn(),
  runPreviewFinalize: jest.fn(),
}));
jest.mock('~/server/services/Files/process', () => ({
  saveBase64Image: jest.fn(),
}));
jest.mock('~/models', () => ({ findBalanceByUser: jest.fn() }));

const { ModelEndHandler, withBudgetAfterTools, contextualizeModelUsage } = require('../callbacks');

const buildGraph = () => ({
  getAgentContext: () => ({
    provider: 'vertexai',
    clientOptions: { model: 'gemini-3.1-flash-lite-preview' },
  }),
});

describe('ModelEndHandler — Vertex thoughtSignature capture (issue #13006 follow-up)', () => {
  it('leaves usage usable when graph context is unavailable', () => {
    const usage = { input_tokens: 10, output_tokens: 5 };

    expect(contextualizeModelUsage(usage, undefined, undefined)).toEqual(usage);
    expect(contextualizeModelUsage(usage, undefined, null)).toEqual(usage);
  });

  it('prefers the actually invoked fallback provider and model', () => {
    const usage = { input_tokens: 10, output_tokens: 5 };
    const result = contextualizeModelUsage(
      usage,
      {
        __invoked_provider: 'anthropic',
        __invoked_model: 'claude-fallback',
      },
      {
        provider: 'bedrock',
        agentId: 'agent-1',
        clientOptions: { model: 'configured-model' },
      },
    );

    expect(result).toEqual({
      ...usage,
      provider: 'anthropic',
      model: 'claude-fallback',
      agentId: 'agent-1',
    });
  });

  it('prefers provider-reported model metadata over the invoked fallback model', () => {
    expect(
      contextualizeModelUsage(
        { input_tokens: 10, output_tokens: 5 },
        { ls_model_name: 'reported-model', __invoked_model: 'fallback-model' },
        { clientOptions: { model: 'configured-model' } },
      ).model,
    ).toBe('reported-model');
  });

  it('maps non-empty signatures onto tool_call_ids in order', async () => {
    const collectedUsage = [];
    const collectedThoughtSignatures = {};
    const handler = new ModelEndHandler(collectedUsage, collectedThoughtSignatures);

    await handler.handle(
      'on_chat_model_end',
      {
        output: {
          usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          tool_calls: [
            { id: 'tc_a', name: 'a', args: {} },
            { id: 'tc_b', name: 'b', args: {} },
          ],
          additional_kwargs: { signatures: ['SIG_A', '', 'SIG_B'] },
        },
      },
      { ls_model_name: 'gemini-3.1-flash-lite-preview', user_id: 'u1' },
      buildGraph(),
    );

    expect(collectedThoughtSignatures).toEqual({ tc_a: 'SIG_A', tc_b: 'SIG_B' });
    expect(collectedUsage).toHaveLength(1);
  });

  it('accumulates per-id across multiple model_end events (multi-step tool turn)', async () => {
    const collectedUsage = [];
    const collectedThoughtSignatures = {};
    const handler = new ModelEndHandler(collectedUsage, collectedThoughtSignatures);

    await handler.handle(
      'on_chat_model_end',
      {
        output: {
          usage_metadata: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
          tool_calls: [{ id: 'tc_step1', name: 'a', args: {} }],
          additional_kwargs: { signatures: ['SIG_step1'] },
        },
      },
      { ls_model_name: 'g', user_id: 'u' },
      buildGraph(),
    );
    await handler.handle(
      'on_chat_model_end',
      {
        output: {
          usage_metadata: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
          tool_calls: [{ id: 'tc_step2', name: 'b', args: {} }],
          additional_kwargs: { signatures: ['SIG_step2'] },
        },
      },
      { ls_model_name: 'g', user_id: 'u' },
      buildGraph(),
    );

    expect(collectedThoughtSignatures).toEqual({
      tc_step1: 'SIG_step1',
      tc_step2: 'SIG_step2',
    });
  });

  it('is a no-op for signatures when collectedThoughtSignatures is null', async () => {
    const collectedUsage = [];
    const handler = new ModelEndHandler(collectedUsage, null);

    await handler.handle(
      'on_chat_model_end',
      {
        output: {
          usage_metadata: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
          tool_calls: [{ id: 'tc1', name: 'a', args: {} }],
          additional_kwargs: { signatures: ['SIG'] },
        },
      },
      { ls_model_name: 'g', user_id: 'u' },
      buildGraph(),
    );

    expect(collectedUsage).toHaveLength(1);
  });

  it('does not store anything when signatures field is missing (non-Vertex providers)', async () => {
    const collectedUsage = [];
    const collectedThoughtSignatures = {};
    const handler = new ModelEndHandler(collectedUsage, collectedThoughtSignatures);

    await handler.handle(
      'on_chat_model_end',
      {
        output: {
          usage_metadata: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
          tool_calls: [{ id: 'tc1', name: 'a', args: {} }],
          additional_kwargs: {},
        },
      },
      { ls_model_name: 'gpt-4', user_id: 'u' },
      buildGraph(),
    );

    expect(collectedThoughtSignatures).toEqual({});
  });

  it('does not store anything when tool_calls is missing', async () => {
    const collectedUsage = [];
    const collectedThoughtSignatures = {};
    const handler = new ModelEndHandler(collectedUsage, collectedThoughtSignatures);

    await handler.handle(
      'on_chat_model_end',
      {
        output: {
          usage_metadata: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
          additional_kwargs: { signatures: ['SIG_orphan'] },
        },
      },
      { ls_model_name: 'g', user_id: 'u' },
      buildGraph(),
    );

    expect(collectedThoughtSignatures).toEqual({});
  });

  it('tags the producing agent on collected + emitted usage for per-endpoint pricing', async () => {
    const collectedUsage = [];
    const emitUsage = jest.fn();
    const handler = new ModelEndHandler(collectedUsage, null, emitUsage);
    const graph = {
      getAgentContext: () => ({
        provider: 'openai',
        agentId: 'agent_sub',
        clientOptions: { model: 'gpt-4' },
      }),
    };

    await handler.handle(
      'on_chat_model_end',
      { output: { usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
      { ls_model_name: 'gpt-4', run_id: 'r1', user_id: 'u1' },
      graph,
    );

    expect(collectedUsage[0].agentId).toBe('agent_sub');
    expect(collectedUsage[0].provider).toBe('openai');
    expect(collectedUsage[0].model).toBe('gpt-4');
    expect(emitUsage).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent_sub' }));
  });

  it('leaves usage untagged when the graph context has no agentId (single-endpoint)', async () => {
    const collectedUsage = [];
    const emitUsage = jest.fn();
    const handler = new ModelEndHandler(collectedUsage, null, emitUsage);

    await handler.handle(
      'on_chat_model_end',
      { output: { usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
      { ls_model_name: 'gemini-3.1-flash-lite-preview', run_id: 'r1', user_id: 'u1' },
      buildGraph(),
    );

    expect(collectedUsage[0].agentId).toBeUndefined();
    expect(emitUsage).toHaveBeenCalledWith(expect.objectContaining({ agentId: undefined }));
  });

  it('throws when collectedUsage is not an array (existing contract)', () => {
    expect(() => new ModelEndHandler(null)).toThrow('collectedUsage must be an array');
  });
});

describe('ModelEndHandler — litellmRequestId capture (task 3FPYNHLH)', () => {
  it('captures data.output.id as usage.litellmRequestId alongside normal usage_metadata', async () => {
    const collectedUsage = [];
    const handler = new ModelEndHandler(collectedUsage);

    await handler.handle(
      'on_chat_model_end',
      {
        output: {
          id: 'chatcmpl-xyz',
          usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      },
      { ls_model_name: 'gemini-3.1-flash-lite-preview', user_id: 'u1' },
      buildGraph(),
    );

    expect(collectedUsage).toHaveLength(1);
    expect(collectedUsage[0]).toEqual(
      expect.objectContaining({ litellmRequestId: 'chatcmpl-xyz' }),
    );
  });

  it('leaves litellmRequestId unset when data.output.id is absent', async () => {
    const collectedUsage = [];
    const handler = new ModelEndHandler(collectedUsage);

    await handler.handle(
      'on_chat_model_end',
      {
        output: {
          usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      },
      { ls_model_name: 'gemini-3.1-flash-lite-preview', user_id: 'u1' },
      buildGraph(),
    );

    expect(collectedUsage).toHaveLength(1);
    expect(collectedUsage[0].litellmRequestId).toBeUndefined();
  });
});

/**
 * Endpoint custom/LiteLLM: o evento vem SEM `usage_metadata`, e o débito é feito
 * depois, por `recordTokenUsage`, com os ids guardados aqui.
 */
const semUso = (id, extra = {}) => ({ output: { id, ...extra } });
const meta = { ls_model_name: 'tnb-claude-opus-5', user_id: 'u1', thread_id: 'c1' };

describe('ModelEndHandler — ids de TODAS as chamadas (D4)', () => {
  it('guarda cada id uma vez, na ordem, além do último', async () => {
    const collectedUsage = [];
    const handler = new ModelEndHandler(collectedUsage);

    for (const id of ['chatcmpl-1', 'chatcmpl-2', 'chatcmpl-2', 'chatcmpl-3']) {
      await handler.handle('on_chat_model_end', semUso(id), meta, buildGraph());
    }

    expect(collectedUsage.litellmRequestIds).toEqual(['chatcmpl-1', 'chatcmpl-2', 'chatcmpl-3']);
    expect(collectedUsage.litellmRequestId).toBe('chatcmpl-3');
    expect(collectedUsage).toHaveLength(0);
  });
});

describe('ModelEndHandler — trava de orçamento durante o agente (D7)', () => {
  const comFerramenta = (id) => semUso(id, { tool_calls: [{ id: `call-${id}`, name: 'busca' }] });

  it('interrompe o run quando o prompt da próxima chamada não cabe no que resta', async () => {
    const collectedUsage = [];
    collectedUsage.budgetGuard = { startBalance: 100_000, promptCost: 40_000, promptTokens: 8000 };
    const handler = new ModelEndHandler(collectedUsage);

    /* 40k gastos + 40k da próxima ≤ 100k: segue. */
    await handler.handle('on_chat_model_end', comFerramenta('a'), meta, buildGraph());
    /* 80k gastos + 40k da próxima > 100k: para antes da 3ª. */
    const erro = await handler
      .handle('on_chat_model_end', comFerramenta('b'), meta, buildGraph())
      .catch((e) => e);

    expect(erro).toBeInstanceOf(Error);
    expect(JSON.parse(erro.message)).toMatchObject({
      type: 'token_balance',
      runStopped: true,
      modelCalls: 2,
    });
    /* O id da chamada que estourou continua registrado para a cobrança real. */
    expect(collectedUsage.litellmRequestIds).toEqual(['a', 'b']);
  });

  it('registra o uso da chamada antes de parar (caminho com usage_metadata)', async () => {
    const collectedUsage = [];
    collectedUsage.budgetGuard = { startBalance: 10, promptCost: 40, promptTokens: 8 };
    const handler = new ModelEndHandler(collectedUsage);

    await expect(
      handler.handle(
        'on_chat_model_end',
        {
          output: {
            id: 'x',
            tool_calls: [{ id: 't', name: 'busca' }],
            usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          },
        },
        meta,
        buildGraph(),
      ),
    ).rejects.toThrow('token_balance');
    expect(collectedUsage).toHaveLength(1);
  });

  it('não corta a resposta final', async () => {
    const collectedUsage = [];
    collectedUsage.budgetGuard = { startBalance: 10, promptCost: 40, promptTokens: 8 };
    const handler = new ModelEndHandler(collectedUsage);

    await expect(
      handler.handle('on_chat_model_end', semUso('final'), meta, buildGraph()),
    ).resolves.toBeUndefined();
  });

  it('sem trava (ilimitado ou sem orçamento), nunca interrompe', async () => {
    const collectedUsage = [];
    const handler = new ModelEndHandler(collectedUsage);

    for (let i = 0; i < 30; i++) {
      await handler.handle('on_chat_model_end', comFerramenta(`id-${i}`), meta, buildGraph());
    }

    expect(collectedUsage.litellmRequestIds).toHaveLength(30);
  });
});

/**
 * D13 no agente. O contexto do agente é o MESMO objeto entre as chamadas — o
 * grafo recria o modelo a partir de `agentContext.clientOptions` a cada passo —,
 * então limitar aqui vale para a próxima chamada.
 */
describe('ModelEndHandler — resposta limitada pelo saldo (D13)', () => {
  const palavras = (n) => Array.from({ length: n }, () => 'x').join(' ');
  /* Opus: 5 créditos por token de entrada, 25 por token de saída; US$ 1 de saldo. */
  const opusGuard = (over = {}) => ({
    startBalance: 1_000_000,
    promptCost: 100_000,
    promptTokens: 20_000,
    promptRate: 5,
    completionRate: 25,
    minOutputTokens: 1000,
    modelMaxOutput: 64_000,
    ...over,
  });
  const graphWith = ({ provider = 'openAI', clientOptions, runMessages = [] } = {}) => {
    const agentContext = {
      provider,
      clientOptions: clientOptions ?? { model: 'tnb-claude-opus-5' },
    };
    return { agentContext, getAgentContext: () => agentContext, getRunMessages: () => runMessages };
  };
  const grafoMulti = () => {
    const principal = {
      agentId: 'principal',
      provider: 'openAI',
      clientOptions: { model: 'tnb-claude-opus-5' },
    };
    const outro = {
      agentId: 'outro',
      provider: 'openAI',
      clientOptions: { model: 'tnb-claude-haiku-4-5' },
    };
    const agentContexts = new Map([
      ['principal', principal],
      ['outro', outro],
    ]);
    return {
      principal,
      outro,
      agentContexts,
      defaultAgentId: 'principal',
      getAgentContext: (metadata) => agentContexts.get(metadata?.agent ?? 'principal'),
      getRunMessages: () => [],
    };
  };
  const chamada = (id, { text = '', tools = true, finish, usage } = {}) => ({
    output: {
      id,
      content: text,
      ...(tools ? { tool_calls: [{ id: `call-${id}`, name: 'busca' }] } : {}),
      ...(finish ? { response_metadata: { finish_reason: finish } } : {}),
      ...(usage ? { usage_metadata: usage } : {}),
    },
  });
  const comTrava = (over) => {
    const collectedUsage = [];
    collectedUsage.budgetGuard = opusGuard(over);
    return collectedUsage;
  };

  it('limita a próxima chamada ao que resta, no contexto que o grafo reusa', async () => {
    const collectedUsage = comTrava();
    const graph = graphWith();

    await new ModelEndHandler(collectedUsage).handle(
      'on_chat_model_end',
      chamada('a', { text: palavras(2000) }),
      meta,
      graph,
    );

    /* Gasto 100k + 2.000 × 25; próximo prompt 100k + 2.000 × 5; resta 740k → 29.600. */
    expect(graph.agentContext.clientOptions.maxTokens).toBe(29_600);
    expect(collectedUsage.budgetOutputCapActive).toBe(true);
  });

  it('Vertex/Google: o limite vai em `maxOutputTokens`', async () => {
    const graph = graphWith({ provider: 'vertexai', clientOptions: { model: 'gemini-3.1-pro' } });

    await new ModelEndHandler(comTrava()).handle(
      'on_chat_model_end',
      chamada('a', { text: palavras(2000) }),
      meta,
      graph,
    );

    expect(graph.agentContext.clientOptions).toEqual({
      model: 'gemini-3.1-pro',
      maxOutputTokens: 29_600,
    });
  });

  it('conta os resultados de ferramenta que o run já produziu', async () => {
    /* A chamada reenviou uma resposta anterior (2k) e um resultado de busca (30k). */
    const graph = graphWith({
      runMessages: [
        { content: palavras(2000), tool_calls: [{ id: 't1', name: 'busca' }] },
        { content: palavras(30_000) },
      ],
    });

    await new ModelEndHandler(comTrava()).handle(
      'on_chat_model_end',
      chamada('b', { text: palavras(1000) }),
      meta,
      graph,
    );

    /* Gasto 100k + 32k × 5 + 1k × 25 = 285k; próximo prompt 100k + 33k × 5 =
     * 265k; resta 450k → 18.000. Sem contar a busca, seriam 30.800. */
    expect(graph.agentContext.clientOptions.maxTokens).toBe(18_000);
  });

  it('com `usage_metadata`, usa os tokens de saída informados pelo provedor', async () => {
    const graph = graphWith();

    await new ModelEndHandler(comTrava()).handle(
      'on_chat_model_end',
      chamada('a', {
        text: palavras(10),
        usage: { input_tokens: 20_000, output_tokens: 3000, total_tokens: 23_000 },
      }),
      meta,
      graph,
    );

    /* Gasto 100k + 3.000 × 25; próximo prompt 115k; resta 710k → 28.400. */
    expect(graph.agentContext.clientOptions.maxTokens).toBe(28_400);
  });

  it('limite seguro (modelo sem máximo conhecido) não liga o aviso de corte pelo saldo', async () => {
    /* O saldo pagaria 29.600 tokens; vale o limite seguro de 16.384. */
    const collectedUsage = comTrava({ modelMaxOutput: undefined });
    const graph = graphWith();

    await new ModelEndHandler(collectedUsage).handle(
      'on_chat_model_end',
      chamada('a', { text: palavras(2000) }),
      meta,
      graph,
    );

    expect(graph.agentContext.clientOptions.maxTokens).toBe(16_384);
    expect(collectedUsage.budgetOutputCapActive).toBe(false);
  });

  it('só o agente principal é limitado — o teto é calculado para o modelo dele', async () => {
    const principal = [];
    principal.budgetGuard = opusGuard();
    const grafo = grafoMulti();
    await new ModelEndHandler(principal).handle(
      'on_chat_model_end',
      chamada('a', { text: palavras(2000) }),
      { ...meta, agent: 'principal' },
      grafo,
    );

    expect(grafo.principal.clientOptions.maxTokens).toBe(29_600);
    expect(principal.budgetGuard.pendingNextCall).toEqual({
      agentId: 'principal',
      promptCost: 110_000,
    });

    /* Outro agente (conversa paralela, handoff): outro modelo, outro máximo — um
     * teto calculado para o principal poderia passar do máximo dele (400). */
    const outro = [];
    outro.budgetGuard = opusGuard();
    const grafo2 = grafoMulti();
    await new ModelEndHandler(outro).handle(
      'on_chat_model_end',
      chamada('a', { text: palavras(2000) }),
      { ...meta, agent: 'outro' },
      grafo2,
    );

    expect(grafo2.outro.clientOptions.maxTokens).toBeUndefined();
    expect(grafo2.principal.clientOptions.maxTokens).toBeUndefined();
    expect(outro.budgetGuard.pendingNextCall).toBeNull();
  });

  it('não aumenta um limite menor da própria spec — e aí um corte não é do saldo', async () => {
    const collectedUsage = comTrava();
    const graph = graphWith({ clientOptions: { model: 'tnb-claude-opus-5', maxTokens: 500 } });

    await new ModelEndHandler(collectedUsage).handle(
      'on_chat_model_end',
      chamada('a', { text: palavras(100) }),
      meta,
      graph,
    );

    expect(graph.agentContext.clientOptions.maxTokens).toBe(500);
    expect(collectedUsage.budgetOutputCapActive).toBeUndefined();
  });

  it('avisa quando a resposta final para no limite imposto pelo saldo', async () => {
    const collectedUsage = comTrava();
    /* Limite aplicado na primeira chamada, pelo `AgentClient`. */
    collectedUsage.budgetOutputCapActive = true;

    await new ModelEndHandler(collectedUsage).handle(
      'on_chat_model_end',
      chamada('final', { text: palavras(50), tools: false, finish: 'length' }),
      meta,
      graphWith(),
    );

    expect(collectedUsage.budgetOutputCapped).toBe(true);
  });

  it('sem limite do saldo ativo, ou com parada normal, não há aviso', async () => {
    const semLimite = [];
    await new ModelEndHandler(semLimite).handle(
      'on_chat_model_end',
      chamada('final', { tools: false, finish: 'length' }),
      meta,
      graphWith(),
    );
    const paradaNormal = [];
    paradaNormal.budgetOutputCapActive = true;
    await new ModelEndHandler(paradaNormal).handle(
      'on_chat_model_end',
      chamada('final', { tools: false, finish: 'stop' }),
      meta,
      graphWith(),
    );

    expect(semLimite.budgetOutputCapped).toBeUndefined();
    expect(paradaNormal.budgetOutputCapped).toBeUndefined();
  });
});

/**
 * O resultado da ferramenta só existe depois da decisão do fim da chamada que a
 * pediu — e a chamada seguinte o reenvia. `withBudgetAfterTools` refaz a decisão
 * antes de devolvê-lo ao grafo. `resolve`/`reject` são os da `ToolNode`.
 */
describe('withBudgetAfterTools — trava depois das ferramentas (D7 + D13)', () => {
  const { findBalanceByUser } = require('~/models');
  const palavras = (n) => Array.from({ length: n }, () => 'x').join(' ');
  const setup = ({
    pending = { agentId: 'principal', promptCost: 110_000 },
    words = 30_000,
    content,
  } = {}) => {
    const collectedUsage = [];
    /* Depois da 1ª chamada do Opus: gasto 150k, próximo prompt 110k (sem o resultado). */
    collectedUsage.budgetGuard = {
      startBalance: 1_000_000,
      promptCost: 100_000,
      promptTokens: 20_000,
      promptRate: 5,
      completionRate: 25,
      minOutputTokens: 1000,
      modelMaxOutput: 64_000,
      calls: 1,
      spent: 150_000,
      pendingNextCall: pending,
    };
    const results = [
      { toolCallId: 'call-a', status: 'success', content: content ?? palavras(words) },
    ];
    const base = { handle: jest.fn(async (_event, data) => data.resolve(results)) };
    const principal = {
      agentId: 'principal',
      provider: 'openAI',
      clientOptions: { model: 'tnb-claude-opus-5' },
    };
    const graph = {
      principal,
      defaultAgentId: 'principal',
      agentContexts: new Map([['principal', principal]]),
    };
    const run = (agentId = 'principal') =>
      new Promise((done) => {
        const resolve = jest.fn((value) => done({ resolved: value, resolve, reject }));
        const reject = jest.fn((error) => done({ rejected: error, resolve, reject }));
        withBudgetAfterTools(base, collectedUsage).handle(
          'on_tool_execute',
          { toolCalls: [], agentId, userId: 'u1', resolve, reject },
          { user_id: 'u1' },
          graph,
        );
      });
    return { collectedUsage, results, base, graph, run };
  };

  beforeEach(() => {
    findBalanceByUser.mockReset();
    findBalanceByUser.mockResolvedValue({ tokenCredits: 1_000_000 });
  });

  it('o resultado entra na conta: a chamada seguinte vai limitada ao que resta com ele', async () => {
    const { collectedUsage, results, graph, run } = setup();

    const outcome = await run();

    /* Próximo prompt 110k + 30k × 5 = 260k; resta 590k → 23.600 (sem o resultado, 29.600). */
    expect(outcome.resolved).toBe(results);
    expect(graph.principal.clientOptions.maxTokens).toBe(23_600);
    expect(collectedUsage.budgetOutputCapActive).toBe(true);
    expect(collectedUsage.budgetGuard.pendingNextCall).toBeNull();
  });

  it('conta só o texto do resultado — imagem (base64) não vira token de texto', async () => {
    const { graph, run } = setup({
      content: [
        { type: 'text', text: palavras(30_000) },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${palavras(500_000)}` } },
      ],
    });

    const outcome = await run();

    expect(outcome.resolved).toBeDefined();
    expect(graph.principal.clientOptions.maxTokens).toBe(23_600);
  });

  it('para o run quando a chamada seguinte, com o resultado, não cabe no saldo', async () => {
    const { graph, run } = setup({ words: 150_000 });

    const outcome = await run();

    expect(outcome.resolve).not.toHaveBeenCalled();
    expect(JSON.parse(outcome.rejected.message)).toMatchObject({
      runStopped: true,
      modelCalls: 1,
    });
    expect(graph.principal.clientOptions.maxTokens).toBeUndefined();
  });

  it('usa o saldo do extrato de agora quando é menor — imagem debitada no meio do run', async () => {
    findBalanceByUser.mockResolvedValue({ tokenCredits: 750_000 });
    const { graph, run } = setup();

    await run();

    expect(findBalanceByUser).toHaveBeenCalledWith('u1');
    expect(graph.principal.clientOptions.maxTokens).toBe(13_600);
  });

  it('se o saldo de agora não puder ser lido, segue com o do início — nunca prende a ferramenta', async () => {
    findBalanceByUser.mockRejectedValue(new Error('mongo fora'));
    const { results, graph, run } = setup();

    const outcome = await run();

    expect(outcome.resolved).toBe(results);
    expect(graph.principal.clientOptions.maxTokens).toBe(23_600);
  });

  it('ferramenta de outro agente, ou sem decisão pendente, passa direto', async () => {
    const outro = setup();
    const direto = await outro.run('outro');
    expect(outro.base.handle.mock.calls[0][1].resolve).toBe(direto.resolve);
    expect(outro.graph.principal.clientOptions.maxTokens).toBeUndefined();

    const semPendencia = setup({ pending: null });
    const ok = await semPendencia.run();
    expect(semPendencia.base.handle.mock.calls[0][1].resolve).toBe(ok.resolve);
    expect(findBalanceByUser).not.toHaveBeenCalled();
  });
});
