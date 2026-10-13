const { ContentTypes, ErrorTypes, EModelEndpoint } = require('librechat-data-provider');

jest.mock('@librechat/agents', () => ({
  ...jest.requireActual('@librechat/agents'),
  createMetadataAggregator: () => ({ handleLLMEnd: jest.fn(), collected: [] }),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createRun: jest.fn(),
  /** O contador real carrega o tokenizer por `import()` dinâmico, que o jest não executa. */
  createCachedTokenCounter: jest.fn(async () => jest.fn(() => 0)),
  checkAccess: jest.fn(),
  initializeAgent: jest.fn(),
  createMemoryProcessor: jest.fn(),
  loadAgent: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({ getMCPServerTools: jest.fn() }));
jest.mock('~/server/services/MCP', () => ({
  resolveConfigServers: jest.fn().mockResolvedValue({}),
}));
jest.mock('~/models', () => ({
  getAgent: jest.fn(),
  getRoleByName: jest.fn(),
  getFormattedMemories: jest.fn(),
  spendTokens: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('~/config', () => ({
  getMCPManager: jest.fn(() => ({ formatInstructionsForContext: jest.fn() })),
}));

const { createRun } = require('@librechat/api');
const AgentClient = require('../client');

/**
 * Fiação do D13 no `AgentClient`: o limite calculado na pré-checagem
 * (`BaseClient`) chega ao agente que vai para o `createRun`, e a resposta
 * cortada pelo saldo ganha o aviso.
 */
describe('AgentClient — resposta limitada pelo saldo (D13)', () => {
  const setup = ({ cap, bound = true, cappedByRun = false } = {}) => {
    const collectedUsage = [];
    const agent = {
      id: 'agent-1',
      provider: EModelEndpoint.openAI,
      endpoint: EModelEndpoint.openAI,
      model_parameters: { model: 'tnb-claude-opus-5' },
    };
    const client = new AgentClient({
      req: { user: { id: 'user-1' }, config: {}, body: {} },
      res: {},
      agent,
      endpointTokenConfig: {},
      collectedUsage,
    });
    client.contentParts = [];
    client.recordCollectedUsage = jest.fn().mockResolvedValue(undefined);
    client.budgetOutputCap = cap;
    client.budgetOutputCapBound = cap ? bound : false;
    const seen = {};
    createRun.mockImplementation(async ({ agents }) => {
      seen.agents = agents;
      return {
        getCalibrationRatio: () => 0,
        processStream: jest.fn(async () => {
          client.contentParts.push({ type: ContentTypes.TEXT, text: 'resposta' });
          if (cappedByRun) {
            collectedUsage.budgetOutputCapped = true;
          }
        }),
      };
    });
    return { agent, client, collectedUsage, seen };
  };

  beforeEach(() => jest.clearAllMocks());

  it('a primeira chamada do agente principal sai limitada; o agente original fica intacto', async () => {
    const { agent, client, collectedUsage, seen } = setup({ cap: 3200 });

    await client.chatCompletion({ payload: [] });

    expect(seen.agents[0].model_parameters).toEqual({
      model: 'tnb-claude-opus-5',
      maxTokens: 3200,
    });
    expect(agent.model_parameters).toEqual({ model: 'tnb-claude-opus-5' });
    expect(collectedUsage.budgetOutputCapActive).toBe(true);
  });

  it('limite seguro de modelo sem máximo conhecido: vale, mas não é corte pelo saldo', async () => {
    const { client, collectedUsage, seen } = setup({ cap: 16_384, bound: false });

    await client.chatCompletion({ payload: [] });

    expect(seen.agents[0].model_parameters.maxTokens).toBe(16_384);
    expect(collectedUsage.budgetOutputCapActive).toBe(false);
  });

  it('sem limite calculado, o agente vai como está', async () => {
    const { agent, client, collectedUsage, seen } = setup();

    await client.chatCompletion({ payload: [] });

    expect(seen.agents[0]).toBe(agent);
    expect(collectedUsage.budgetOutputCapActive).toBeUndefined();
  });

  it('resposta final cortada pelo saldo: aviso depois do texto', async () => {
    const { client } = setup({ cap: 3200, cappedByRun: true });

    await client.chatCompletion({ payload: [] });

    expect(client.contentParts).toEqual([
      { type: ContentTypes.TEXT, text: 'resposta' },
      {
        type: ContentTypes.ERROR,
        [ContentTypes.ERROR]: JSON.stringify({ type: ErrorTypes.BUDGET_OUTPUT_CAPPED }),
      },
    ]);
  });

  it('sem corte, sem aviso', async () => {
    const { client } = setup({ cap: 3200 });

    await client.chatCompletion({ payload: [] });

    expect(client.contentParts).toEqual([{ type: ContentTypes.TEXT, text: 'resposta' }]);
  });

  it('com saídas sequenciais ocultas, o aviso não toma o lugar da resposta', async () => {
    const { agent, client } = setup({ cap: 3200, cappedByRun: true });
    agent.hide_sequential_outputs = true;

    await client.chatCompletion({ payload: [] });

    expect(client.contentParts.map((part) => part.type)).toEqual([
      ContentTypes.TEXT,
      ContentTypes.ERROR,
    ]);
  });
});
