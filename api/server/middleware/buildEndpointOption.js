const {
  handleError,
  applyModelSpecPreset,
  resolveEnforcedModelSpec,
  resolveModelSpecForEndpoint,
  resolveModelSpecPromptPrefixVariables,
  inspectContent,
  extractChatContent,
  contentFilterBlockResponse,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const {
  EndpointURLs,
  EModelEndpoint,
  isAgentsEndpoint,
  parseCompactConvo,
  getDefaultParamsEndpoint,
} = require('librechat-data-provider');
const azureAssistants = require('~/server/services/Endpoints/azureAssistants');
const assistants = require('~/server/services/Endpoints/assistants');
const { getEndpointsConfig } = require('~/server/services/Config');
const agents = require('~/server/services/Endpoints/agents');
const { updateFilesUsage } = require('~/models');

const buildFunction = {
  [EModelEndpoint.agents]: agents.buildOptions,
  [EModelEndpoint.assistants]: assistants.buildOptions,
  [EModelEndpoint.azureAssistants]: azureAssistants.buildOptions,
};

/**
 * Inspects only the user-authored value substituted for `{{current_user}}`.
 * The surrounding model-spec prompt is administrator-authored, so treating the
 * entire resolved prompt as user provenance would incorrectly apply user
 * content policy to static deployment configuration.
 *
 * `extractChatContent` deliberately gives prompt prefixes both prompt and
 * agent-instruction semantics, preserving the source-specific field controls
 * for the exact value that becomes model-bound.
 *
 * @param {ServerRequest} req
 * @param {unknown} promptPrefixTemplate
 * @returns {import('@librechat/api').ProtectionFinding | null}
 */
function inspectResolvedCurrentUser(req, promptPrefixTemplate) {
  if (
    typeof promptPrefixTemplate !== 'string' ||
    !/{{\s*current_user\s*}}/i.test(promptPrefixTemplate) ||
    !req.user?.name
  ) {
    return null;
  }

  return inspectContent(extractChatContent({ promptPrefix: String(req.user.name) }), {
    filters: req.config?.filters,
  });
}

/**
 * AI Hub — o agente carregado é o mesmo cujo acesso foi conferido.
 *
 * Sob `modelSpecs.enforce`, o `canAccessAgentFromBody` (upstream #15256) confere o acesso
 * ao agente DA SPEC (`preset.agent_id`) quando o pedido nomeia uma spec de agente, e não
 * ao `agent_id` do corpo. No upstream é o preset aplicado pelo enforce que troca o agente;
 * aqui o pedido do endpoint `agents` não passa pelo preset (o agente tem provider, modelo e
 * instruções próprios), então só a identidade do agente vem da spec. Sem isto, um pedido
 * com a spec de um agente liberado e o `agent_id` de outro passava na checagem de um e
 * rodava o outro (sem VIEW nele). Mesma entrada e mesma função do middleware de acesso,
 * para as duas pontas não divergirem.
 *
 * @param {ServerRequest} req
 * @param {Record<string, unknown>} parsedBody
 * @param {string} endpoint
 */
function bindEnforcedSpecAgent(req, parsedBody, endpoint) {
  const modelSpecs = req.config?.modelSpecs;
  const spec = req.body?.spec;
  if (!modelSpecs?.enforce || typeof spec !== 'string') {
    return;
  }

  const resolution = resolveModelSpecForEndpoint({ modelSpecs, spec, endpoint });
  const agentId = 'modelSpec' in resolution ? resolution.modelSpec.preset?.agent_id : undefined;
  if (typeof agentId !== 'string' || agentId === '') {
    return;
  }

  parsedBody.agent_id = agentId;
  req.body.agent_id = agentId;
}

async function buildEndpointOption(req, res, next) {
  const { endpoint, endpointType } = req.body;
  const isAgents =
    isAgentsEndpoint(endpoint) || req.baseUrl.startsWith(EndpointURLs[EModelEndpoint.agents]);

  let endpointsConfig;
  try {
    endpointsConfig = await getEndpointsConfig(req);
  } catch (error) {
    logger.error('Error fetching endpoints config in buildEndpointOption', error);
  }

  const defaultParamsEndpoint = getDefaultParamsEndpoint(endpointsConfig, endpoint);

  let parsedBody;
  try {
    parsedBody = parseCompactConvo({
      endpoint,
      endpointType,
      conversation: req.body,
      defaultParamsEndpoint,
    });
  } catch (error) {
    logger.error('Error parsing compact conversation', error);
    return handleError(res, { text: 'Error parsing conversation' });
  }

  const appConfig = req.config;
  let appliedModelSpecPrivateFields = new Set();
  /**
   * Só o AGENTE de verdade (endpoint `agents`) fica fora das specs: ele carrega
   * provider/modelo no próprio documento, e nenhuma spec de modelo tem o endpoint
   * `agents` — o `enforce` o rejeitaria com "Model spec mismatch" e a UI ficaria no
   * spinner infinito (#31).
   *
   * A exceção já foi por `isAgents` (que inclui o caminho `/api/agents/chat`), e isso
   * desligava o `enforce` em TODO chat: desde o v0.8.x todo chat de modelo, inclusive
   * de endpoint custom, posta nesse caminho. Com isso o modelo vinha do corpo do
   * pedido, e um pedido montado à mão usava modelo que a empresa não publicou — o do
   * gateway de outra empresa, com o custo na conta errada. O GovernedModel não cobre
   * isso: modelo não governado é liberado para todos.
   */
  const isAgentEndpointRequest = isAgentsEndpoint(endpoint);
  if (isAgentEndpointRequest) {
    bindEnforcedSpecAgent(req, parsedBody, endpoint);
  }
  if (
    !isAgentEndpointRequest &&
    appConfig.modelSpecs?.list?.length &&
    appConfig.modelSpecs?.enforce
  ) {
    const rawSpec = req.body.spec;
    const spec = parsedBody.spec ?? (typeof rawSpec === 'string' ? rawSpec : undefined);
    const rawModel = req.body.model;
    const model = parsedBody.model ?? (typeof rawModel === 'string' ? rawModel : undefined);
    const rawChatProjectId = req.body.chatProjectId;
    const parsedBodyForModelSpec =
      parsedBody.chatProjectId === undefined &&
      (typeof rawChatProjectId === 'string' || rawChatProjectId === null)
        ? { ...parsedBody, chatProjectId: rawChatProjectId }
        : parsedBody;

    const resolution = resolveEnforcedModelSpec({
      modelSpecs: appConfig.modelSpecs,
      spec,
      endpoint,
      model,
    });

    if (resolution.kind === 'reject') {
      logger.warn(
        `[buildEndpointOption] modelSpecs.enforce recusou ${endpoint}::${model ?? '?'} (spec: ${spec ?? 'nenhuma'}): ${resolution.text}`,
      );
      return handleError(res, { text: resolution.text });
    }

    if (resolution.kind === 'spec') {
      const currentModelSpec = resolution.modelSpec;
      if (resolution.inferred) {
        logger.info(
          `[buildEndpointOption] spec "${currentModelSpec.name}" inferida por ${endpoint}::${model} (pedido sem spec válida)`,
        );
        /* O carregador do agente efêmero lê a spec do corpo (MCP, ferramentas, rótulo). */
        req.body.spec = currentModelSpec.name;
      }
      try {
        const result = applyModelSpecPreset({
          modelSpec: currentModelSpec,
          parsedBody: parsedBodyForModelSpec,
          endpoint,
          endpointType,
          defaultParamsEndpoint,
          includePresetDefaults: true,
        });
        parsedBody = result.parsedBody;
        appliedModelSpecPrivateFields = result.appliedPrivateFields;
        /* Lido por `BaseClient.saveMessageToDatabase`: o institucional não é gravado. */
        req.modelSpecPrivateFields = {
          applied: result.appliedPrivateFields,
          userValues: result.userPrivateValues,
        };
      } catch (error) {
        logger.error('Error parsing model spec', error);
        return handleError(res, { text: 'Error parsing model spec' });
      }
    }
  } else if (!isAgentEndpointRequest && parsedBody.spec && appConfig.modelSpecs?.list) {
    const modelSpecResolution = resolveModelSpecForEndpoint({
      modelSpecs: appConfig.modelSpecs,
      spec: parsedBody.spec,
      endpoint,
    });
    if ('modelSpec' in modelSpecResolution) {
      const { modelSpec } = modelSpecResolution;

      try {
        const result = applyModelSpecPreset({
          modelSpec,
          parsedBody,
          endpoint,
          endpointType,
          defaultParamsEndpoint,
        });
        parsedBody = result.parsedBody;
        appliedModelSpecPrivateFields = result.appliedPrivateFields;
        /* Lido por `BaseClient.saveMessageToDatabase`: o institucional não é gravado. */
        req.modelSpecPrivateFields = {
          applied: result.appliedPrivateFields,
          userValues: result.userPrivateValues,
        };
      } catch (error) {
        logger.error('Error parsing model spec', error);
        return handleError(res, { text: 'Error parsing model spec' });
      }
    } else if (modelSpecResolution.error === 'model-spec-mismatch') {
      return handleError(res, { text: 'Model spec mismatch' });
    }
  }

  if (!isAgents && appliedModelSpecPrivateFields.has('promptPrefix')) {
    const promptPrefixTemplate = parsedBody.promptPrefix;
    parsedBody = resolveModelSpecPromptPrefixVariables(
      parsedBody,
      req.user,
      req.body.clientTimestamp,
    );
    const finding = inspectResolvedCurrentUser(req, promptPrefixTemplate);
    if (finding != null) {
      return res.status(400).json(contentFilterBlockResponse(finding));
    }
  }

  /**
   * Campos PRIVADOS de spec (promptPrefix e afins) no pipeline de agentes: as duas
   * ramificações acima já os aplicam também em `/api/agents/chat`. Eles são privados
   * justamente para não ir no /api/config, então o navegador não tem como enviá-los.
   *
   * As variáveis (`{{current_user}}` e afins) NÃO são resolvidas aqui: a inicialização
   * do agente faz isso mais adiante, e resolver duas vezes é o que o teste "leave
   * restored agent promptPrefix variables for agent initialization" impede. O valor
   * também vai para `req.body.promptPrefix`, que é o fallback do carregador de agentes
   * (agents/load.ts) quando `model_parameters` não traz o campo.
   *
   * Spec que aponta para um AGENTE nunca chega aqui (exceção do endpoint `agents`):
   * o agente tem `instructions` próprias, e sobrescrevê-las quebraria, por exemplo,
   * os agentes de geração de imagem, cuja instrução é o que os faz chamar a tool.
   */
  if (isAgents && appliedModelSpecPrivateFields.has('promptPrefix')) {
    req.body = req.body || {};
    req.body.promptPrefix = parsedBody.promptPrefix;
  }

  try {
    const builder = isAgents
      ? (...args) => buildFunction[EModelEndpoint.agents](req, ...args)
      : buildFunction[endpointType ?? endpoint];

    // TODO: use object params
    req.body = req.body || {}; // Express 5: ensure req.body exists
    req.body.endpointOption = await builder(endpoint, parsedBody, endpointType);

    if (req.body.files && !isAgents) {
      req.body.endpointOption.attachments = updateFilesUsage(req.body.files, undefined, {
        user: req.user.id,
        tenantId: req.user.tenantId,
      });
    }

    next();
  } catch (error) {
    logger.error('Error building endpoint option', error);
    return handleError(res, { text: 'Error building endpoint option' });
  }
}

module.exports = buildEndpointOption;
