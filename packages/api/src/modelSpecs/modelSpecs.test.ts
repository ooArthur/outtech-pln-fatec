import { EModelEndpoint } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import {
  restrictModelsToSpecs,
  applyModelSpecPreset,
  findModelSpecByName,
  isModelSpecEndpointMatch,
  resolveEnforcedModelSpec,
  resolveModelSpecForEndpoint,
  resolveModelSpecPromptPrefixVariables,
  sanitizeModelSpecs,
} from './index';

describe('modelSpecs helpers', () => {
  it('should strip private prompt fields from model spec presets', () => {
    const modelSpecs = {
      enforce: false,
      prioritize: true,
      list: [
        {
          name: 'guarded-spec',
          label: 'Guarded Spec',
          skills: ['private-skill'],
          subagents: { enabled: true, allowSelf: true, agent_ids: ['agent_private'] },
          preset: {
            endpoint: EModelEndpoint.openAI,
            model: 'gpt-4o',
            promptPrefix: 'private prompt prefix',
            instructions: 'private assistant instructions',
            additional_instructions: 'private additional instructions',
            system: 'private bedrock system',
            context: 'private context',
            examples: [{ input: { content: 'a' }, output: { content: 'b' } }],
            greeting: 'Hello',
          },
        },
      ],
    };

    const sanitizedModelSpecs = sanitizeModelSpecs(modelSpecs);
    expect(sanitizedModelSpecs.list[0].subagents).toEqual({
      enabled: true,
      allowSelf: true,
    });
    expect(sanitizedModelSpecs.list[0].preset).toEqual({
      endpoint: EModelEndpoint.openAI,
      model: 'gpt-4o',
      greeting: 'Hello',
    });
    expect(sanitizedModelSpecs.list[0]).not.toHaveProperty('skills');
  });

  it('should preserve conversation starters on model specs', () => {
    const modelSpecs = {
      enforce: false,
      prioritize: true,
      list: [
        {
          name: 'starter-spec',
          label: 'Starter Spec',
          conversation_starters: ['Summarize an article', 'Plan my week'],
          preset: {
            endpoint: EModelEndpoint.openAI,
            model: 'gpt-4o',
            promptPrefix: 'private prompt prefix',
          },
        },
      ],
    };

    const sanitizedModelSpecs = sanitizeModelSpecs(modelSpecs);
    expect(sanitizedModelSpecs.list[0].conversation_starters).toEqual([
      'Summarize an article',
      'Plan my week',
    ]);
    expect(sanitizedModelSpecs.list[0].preset).not.toHaveProperty('promptPrefix');
  });

  it('should restore only private fields for non-enforced model specs', () => {
    const modelSpec: TModelSpec = {
      name: 'guarded-openai',
      label: 'Guarded OpenAI',
      iconURL: EModelEndpoint.openAI,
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

    const { parsedBody, appliedPrivateFields } = applyModelSpecPreset({
      modelSpec,
      parsedBody: {
        endpoint: EModelEndpoint.openAI,
        spec: 'guarded-openai',
        model: 'gpt-4o',
        temperature: 0.8,
      },
      endpoint: EModelEndpoint.openAI,
    });

    expect(parsedBody.promptPrefix).toBe('private prompt prefix');
    expect(parsedBody.instructions).toBeUndefined();
    expect(parsedBody.additional_instructions).toBeUndefined();
    expect(parsedBody.temperature).toBe(0.8);
    expect(parsedBody.maxContextTokens).toBeUndefined();
    expect(parsedBody.iconURL).toBe(EModelEndpoint.openAI);
    expect(appliedPrivateFields.has('promptPrefix')).toBe(true);
  });

  it('should restore preset defaults when model specs are enforced', () => {
    const modelSpec: TModelSpec = {
      name: 'enforced-openai',
      label: 'Enforced OpenAI',
      preset: {
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
        promptPrefix: 'private prompt prefix',
        temperature: 0.2,
      },
    };

    const { parsedBody } = applyModelSpecPreset({
      modelSpec,
      parsedBody: {
        endpoint: EModelEndpoint.openAI,
        spec: 'enforced-openai',
        model: 'client-model',
        temperature: 0.8,
        topP: 0.9,
        chatProjectId: 'project-1',
      },
      endpoint: EModelEndpoint.openAI,
      includePresetDefaults: true,
    });

    expect(parsedBody.spec).toBe('enforced-openai');
    expect(parsedBody.model).toBe('gpt-4o');
    expect(parsedBody.promptPrefix).toBe('private prompt prefix');
    expect(parsedBody.temperature).toBe(0.2);
    expect(parsedBody.topP).toBeUndefined();
    expect(parsedBody.chatProjectId).toBe('project-1');
  });

  /** AI Hub: o toggle de busca na web é escolha do usuário e sobrevive ao enforce. */
  it('should keep the user web_search toggle when model specs are enforced', () => {
    const modelSpec: TModelSpec = {
      name: 'enforced-openai',
      label: 'Enforced OpenAI',
      preset: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o' },
    };

    const { parsedBody } = applyModelSpecPreset({
      modelSpec,
      parsedBody: {
        endpoint: EModelEndpoint.openAI,
        spec: 'enforced-openai',
        model: 'client-model',
        web_search: true,
      },
      endpoint: EModelEndpoint.openAI,
      includePresetDefaults: true,
    });

    expect(parsedBody.model).toBe('gpt-4o');
    expect(parsedBody.web_search).toBe(true);
  });

  /** AI Hub: se a spec define `web_search`, o valor do admin vence o do usuário. */
  it('should let the enforced preset web_search win over the user toggle', () => {
    const modelSpec: TModelSpec = {
      name: 'enforced-openai',
      label: 'Enforced OpenAI',
      preset: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o', web_search: false },
    };

    const { parsedBody } = applyModelSpecPreset({
      modelSpec,
      parsedBody: {
        endpoint: EModelEndpoint.openAI,
        spec: 'enforced-openai',
        model: 'gpt-4o',
        web_search: true,
      },
      endpoint: EModelEndpoint.openAI,
      includePresetDefaults: true,
    });

    expect(parsedBody.web_search).toBe(false);
  });

  it('should restore private examples when parser supplies an empty default', () => {
    const examples = [{ input: { content: 'hello' }, output: { content: 'world' } }];
    const modelSpec: TModelSpec = {
      name: 'guarded-google',
      label: 'Guarded Google',
      preset: {
        endpoint: EModelEndpoint.google,
        model: 'gemini-pro',
        examples,
      },
    };

    const { parsedBody } = applyModelSpecPreset({
      modelSpec,
      parsedBody: {
        endpoint: EModelEndpoint.google,
        spec: 'guarded-google',
        model: 'gemini-pro',
      },
      endpoint: EModelEndpoint.google,
    });

    expect(parsedBody.examples).toEqual(examples);
  });

  it('should find specs and validate endpoint matches', () => {
    const modelSpec: TModelSpec = {
      name: 'guarded-openai',
      label: 'Guarded OpenAI',
      preset: {
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
      },
    };

    expect(findModelSpecByName({ list: [modelSpec] }, 'guarded-openai')).toBe(modelSpec);
    expect(isModelSpecEndpointMatch(modelSpec, EModelEndpoint.openAI)).toBe(true);
    expect(isModelSpecEndpointMatch(modelSpec, EModelEndpoint.google)).toBe(false);
  });

  it('should resolve a model spec only for its selected endpoint', () => {
    const modelSpec: TModelSpec = {
      name: 'restricted-agent',
      label: 'Restricted Agent',
      preset: { agent_id: 'agent_restricted' },
    } as TModelSpec;
    const modelSpecs = { list: [modelSpec] };

    expect(
      resolveModelSpecForEndpoint({
        modelSpecs,
        spec: 'restricted-agent',
        endpoint: EModelEndpoint.agents,
      }),
    ).toEqual({ modelSpec });
    expect(
      resolveModelSpecForEndpoint({
        modelSpecs,
        spec: 'missing-agent',
        endpoint: EModelEndpoint.agents,
      }),
    ).toEqual({ error: 'invalid-model-spec' });
    expect(
      resolveModelSpecForEndpoint({
        modelSpecs,
        spec: 'restricted-agent',
        endpoint: EModelEndpoint.openAI,
      }),
    ).toEqual({ error: 'model-spec-mismatch' });
  });

  /**
   * A preset naming an `agent_id` can only be served by the agents endpoint, so
   * omitting `endpoint` previously left the spec matching nothing at all.
   */
  it('should infer the agents endpoint when a preset omits it but names an agent', () => {
    const modelSpec: TModelSpec = {
      name: 'agent-spec',
      label: 'Agent Spec',
      preset: {
        agent_id: 'agent_abc',
      },
    } as TModelSpec;

    expect(isModelSpecEndpointMatch(modelSpec, EModelEndpoint.agents)).toBe(true);
    expect(isModelSpecEndpointMatch(modelSpec, EModelEndpoint.openAI)).toBe(false);
  });

  it('should keep an explicit endpoint over the inferred one', () => {
    const modelSpec: TModelSpec = {
      name: 'explicit-spec',
      label: 'Explicit Spec',
      preset: {
        endpoint: EModelEndpoint.openAI,
        agent_id: 'agent_abc',
      },
    } as TModelSpec;

    expect(isModelSpecEndpointMatch(modelSpec, EModelEndpoint.openAI)).toBe(true);
    expect(isModelSpecEndpointMatch(modelSpec, EModelEndpoint.agents)).toBe(false);
  });

  it('should not infer an endpoint for presets without an agent', () => {
    const modelSpec: TModelSpec = {
      name: 'bare-spec',
      label: 'Bare Spec',
      preset: {},
    } as TModelSpec;

    expect(isModelSpecEndpointMatch(modelSpec, EModelEndpoint.agents)).toBe(false);
  });

  it('should resolve special variables in model spec prompt prefixes', () => {
    expect(
      resolveModelSpecPromptPrefixVariables({ promptPrefix: 'Help {{current_user}}.' }, {
        name: 'Ada',
      } as never).promptPrefix,
    ).toBe('Help Ada.');
  });
});

/**
 * O construtor de agente monta a lista a partir de /api/models, que NÃO passa
 * pelas modelSpecs — só pelo ACL de GovernedModel. Num deploy onde a separação
 * por empresa é feita por specs (e não por GovernedModel), isso expõe o catálogo
 * inteiro: em produção um usuário do `tna` via os modelos de `tenante` e `tnb`,
 * e um agente do TNB acabou criado apontando para o modelo da Holding — jogando
 * o consumo na conta errada.
 */
describe('restrictModelsToSpecs', () => {
  const specs = {
    list: [
      { name: 'a', label: 'A', preset: { endpoint: 'Acme', model: 'holding-sonnet' } },
      { name: 'b', label: 'B', preset: { endpoint: 'Acme', model: 'holding-haiku' } },
    ],
  };

  it('devolve só os modelos referenciados pelas specs', () => {
    const models = {
      Acme: ['holding-sonnet', 'holding-haiku', 'tnb-opus', 'tenante-sonnet-5'],
    };

    expect(restrictModelsToSpecs(models, specs)).toEqual({
      Acme: ['holding-sonnet', 'holding-haiku'],
    });
  });

  it('não mexe em endpoint que nenhuma spec menciona', () => {
    const models = { Acme: ['holding-sonnet'], agents: ['agent-x'] };

    expect(restrictModelsToSpecs(models, specs).agents).toEqual(['agent-x']);
  });

  it('devolve tudo quando não há specs (deploy sem separação por empresa)', () => {
    const models = { Acme: ['a', 'b'] };

    expect(restrictModelsToSpecs(models, undefined)).toEqual(models);
    expect(restrictModelsToSpecs(models, { list: [] })).toEqual(models);
  });

  it('casa sem diferenciar maiúsculas, como o resto do módulo', () => {
    const models = { ACME: ['HOLDING-SONNET', 'tnb-opus'] };

    expect(restrictModelsToSpecs(models, specs)).toEqual({ ACME: ['HOLDING-SONNET'] });
  });
});

/**
 * AI Hub: o que vale sob `modelSpecs.enforce` no caminho de chat. Gateway `Acme`
 * compartilhado entre empresas: cada empresa publica as próprias specs.
 */
describe('resolveEnforcedModelSpec', () => {
  const sonnet: TModelSpec = {
    name: 'claude-sonnet-5',
    label: 'Claude Sonnet 5',
    preset: { endpoint: 'Acme', model: 'tenante-claude-sonnet-5' },
  };
  const gemini: TModelSpec = {
    name: 'acme__gemini',
    label: 'Gemini',
    preset: { endpoint: 'Acme', model: 'tenante-gemini' },
  };
  const imagem: TModelSpec = {
    name: 'imagem-agent',
    label: 'Imagem',
    preset: { endpoint: EModelEndpoint.agents, agent_id: 'agent_x', model: 'tenante-gemini' },
  };
  const modelSpecs = { list: [sonnet, gemini, imagem], addedEndpoints: ['bedrock'] };

  it('spec pelo nome, com o endpoint certo, vale', () => {
    expect(
      resolveEnforcedModelSpec({ modelSpecs, spec: 'claude-sonnet-5', endpoint: 'Acme' }),
    ).toEqual({ kind: 'spec', modelSpec: sonnet, inferred: false });
  });

  it('spec pelo nome com endpoint trocado é recusada', () => {
    expect(
      resolveEnforcedModelSpec({ modelSpecs, spec: 'claude-sonnet-5', endpoint: 'bedrock' }),
    ).toEqual({ kind: 'reject', text: 'Model spec mismatch' });
  });

  it('sem spec, infere pela única spec publicada com o mesmo endpoint e modelo', () => {
    expect(
      resolveEnforcedModelSpec({
        modelSpecs,
        endpoint: 'Acme',
        model: 'tenante-claude-sonnet-5',
      }),
    ).toEqual({ kind: 'spec', modelSpec: sonnet, inferred: true });
  });

  it('spec desconhecida também cai na inferência', () => {
    expect(
      resolveEnforcedModelSpec({
        modelSpecs,
        spec: 'nome-antigo',
        endpoint: 'Acme',
        model: 'tenante-gemini',
      }),
    ).toEqual({ kind: 'spec', modelSpec: gemini, inferred: true });
  });

  it('modelo de OUTRA empresa no mesmo gateway é recusado', () => {
    expect(
      resolveEnforcedModelSpec({ modelSpecs, endpoint: 'Acme', model: 'tnb-claude-opus-4-6' }),
    ).toEqual({ kind: 'reject', text: 'No model spec selected' });
    expect(
      resolveEnforcedModelSpec({
        modelSpecs,
        spec: 'inventada',
        endpoint: 'Acme',
        model: 'tnb-claude-opus-4-6',
      }),
    ).toEqual({ kind: 'reject', text: 'Invalid model spec' });
  });

  it('duas specs com o mesmo endpoint e modelo: não adivinha, recusa', () => {
    const variante = { ...sonnet, name: 'claude-sonnet-5-juridico' };
    expect(
      resolveEnforcedModelSpec({
        modelSpecs: { list: [sonnet, variante] },
        endpoint: 'Acme',
        model: 'tenante-claude-sonnet-5',
      }),
    ).toEqual({ kind: 'reject', text: 'No model spec selected' });
  });

  it('spec de agente nunca é inferida por modelo', () => {
    expect(
      resolveEnforcedModelSpec({
        modelSpecs: { list: [imagem] },
        endpoint: EModelEndpoint.agents,
        model: 'tenante-gemini',
      }),
    ).toEqual({ kind: 'reject', text: 'No model spec selected' });
  });

  /** Upstream #14889: preset que nomeia agente sem `endpoint` é servido só por `agents`. */
  it('spec de agente sem endpoint no preset não vale num endpoint de modelo', () => {
    const semEndpoint = {
      name: 'imagem-sem-endpoint',
      label: 'Imagem',
      preset: { agent_id: 'agent_y' },
    } as TModelSpec;
    expect(
      resolveEnforcedModelSpec({
        modelSpecs: { list: [semEndpoint] },
        spec: 'imagem-sem-endpoint',
        endpoint: 'Acme',
      }),
    ).toEqual({ kind: 'reject', text: 'Model spec mismatch' });
  });

  it('endpoint publicado em addedEndpoints é de uso direto', () => {
    expect(
      resolveEnforcedModelSpec({ modelSpecs, endpoint: 'bedrock', model: 'qualquer' }),
    ).toEqual({ kind: 'direct' });
  });

  it('addedEndpoints vazio não libera endpoint nenhum', () => {
    expect(
      resolveEnforcedModelSpec({
        modelSpecs: { list: [sonnet], addedEndpoints: [] },
        endpoint: 'bedrock',
        model: 'qualquer',
      }),
    ).toEqual({ kind: 'reject', text: 'No model spec selected' });
  });
});

/**
 * AI Hub: "System Prompt" da conversa × instruções institucionais da spec, e o que pode
 * ser gravado na conversa (`userPrivateValues`).
 */
describe('promptPrefix institucional × do usuário', () => {
  const institucional = 'Responda só com base na Base de Conhecimento.';
  const comPrompt: TModelSpec = {
    name: 'kb',
    label: 'KB',
    preset: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o', promptPrefix: institucional },
  };
  const semPrompt: TModelSpec = {
    name: 'livre',
    label: 'Livre',
    preset: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o' },
  };
  const aplicar = (
    modelSpec: TModelSpec,
    promptPrefix: string | undefined,
    includePresetDefaults: boolean,
  ) =>
    applyModelSpecPreset({
      modelSpec,
      parsedBody: { endpoint: EModelEndpoint.openAI, spec: modelSpec.name, promptPrefix },
      endpoint: EModelEndpoint.openAI,
      includePresetDefaults,
    });

  it('enforce: o do usuário SOMA ao institucional (institucional primeiro)', () => {
    const r = aplicar(comPrompt, 'Seja breve.', true);
    expect(r.parsedBody.promptPrefix).toBe(`${institucional}\n\nSeja breve.`);
    expect(r.appliedPrivateFields.has('promptPrefix')).toBe(true);
    expect(r.userPrivateValues).toEqual({ promptPrefix: 'Seja breve.' });
  });

  it('enforce: o institucional gravado por engano não é somado de novo', () => {
    const r = aplicar(comPrompt, `  ${institucional}  `, true);
    expect(r.parsedBody.promptPrefix).toBe(institucional);
    expect(r.userPrivateValues).toEqual({});
  });

  it('enforce: sem instruções na spec, vale o do usuário (e ele é do usuário)', () => {
    const r = aplicar(semPrompt, 'Seja breve.', true);
    expect(r.parsedBody.promptPrefix).toBe('Seja breve.');
    expect(r.appliedPrivateFields.has('promptPrefix')).toBe(false);
  });

  it('enforce: sem prompt do usuário, só o institucional, que não é gravável', () => {
    const r = aplicar(comPrompt, undefined, true);
    expect(r.parsedBody.promptPrefix).toBe(institucional);
    expect(r.appliedPrivateFields.has('promptPrefix')).toBe(true);
    expect(r.userPrivateValues).toEqual({});
  });

  it('sem enforce: o do usuário vence e não é marcado como institucional', () => {
    const r = aplicar(comPrompt, 'Seja breve.', false);
    expect(r.parsedBody.promptPrefix).toBe('Seja breve.');
    expect(r.appliedPrivateFields.has('promptPrefix')).toBe(false);
  });

  it('sem enforce: o institucional que volta no corpo é tratado como institucional', () => {
    const r = aplicar(comPrompt, institucional, false);
    expect(r.parsedBody.promptPrefix).toBe(institucional);
    expect(r.appliedPrivateFields.has('promptPrefix')).toBe(true);
    expect(r.userPrivateValues).toEqual({});
  });
});
