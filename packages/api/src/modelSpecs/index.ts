import {
  parseCompactConvo,
  replaceSpecialVars,
  resolveModelSpecEndpoint,
  type EModelEndpoint,
  type TConversation,
  type TModelSpec,
  type TModelSpecPreset,
  type TPreset,
  type TSpecsConfig,
  type TUser,
} from 'librechat-data-provider';

export const PRIVATE_MODEL_SPEC_PRESET_FIELDS: readonly [
  'promptPrefix',
  'instructions',
  'additional_instructions',
  'system',
  'context',
  'examples',
] = [
  'promptPrefix',
  'instructions',
  'additional_instructions',
  'system',
  'context',
  'examples',
] as const satisfies readonly (keyof TModelSpecPreset)[];

export type PrivateModelSpecPresetField = (typeof PRIVATE_MODEL_SPEC_PRESET_FIELDS)[number];
export type ModelSpecParsedBody = Partial<TConversation | TPreset | TModelSpecPreset> &
  Record<string, unknown>;

/**
 * Campos do pedido que sobrevivem ao `modelSpecs.enforce` (o resto vem do preset).
 *
 * AI Hub: escolhas do USUÁRIO na conversa, não parâmetros do modelo. Modelo e endpoint
 * seguem vindo só da spec; se o preset da spec definir o campo, o preset vence (o admin
 * trava o valor).
 * - `web_search`: o toggle de busca na web. Sem ele aqui, o enforce descartava o toggle em
 *   silêncio: o usuário ligava a busca e a resposta vinha sem buscar.
 * - `promptPrefix`: o "System Prompt" da conversa (menu da conversa). Quando a spec tem
 *   instruções institucionais, as duas SOMAM (institucional primeiro, ver
 *   `mergeModelSpecPreset`); o institucional nunca é gravado na conversa.
 */
export const ENFORCED_MODEL_SPEC_REQUEST_FIELDS: readonly [
  'chatProjectId',
  'web_search',
  'promptPrefix',
] = [
  'chatProjectId',
  'web_search',
  'promptPrefix',
] as const satisfies readonly (keyof ModelSpecParsedBody)[];

export type ApplyModelSpecPresetParams = {
  modelSpec: TModelSpec;
  parsedBody: ModelSpecParsedBody;
  endpoint?: string | null;
  endpointType?: string | null;
  defaultParamsEndpoint?: string | null;
  includePresetDefaults?: boolean;
};

export type ApplyModelSpecPresetResult = {
  parsedBody: ModelSpecParsedBody;
  appliedPrivateFields: Set<PrivateModelSpecPresetField>;
  /**
   * AI Hub: para cada campo privado aplicado, o valor que é DO USUÁRIO (o que ele mesmo
   * pôs na conversa), ou `undefined` se não houver. É isso — e não o valor mesclado com o
   * da spec — que pode ser gravado na conversa: o campo é privado justamente para o
   * texto institucional não chegar ao navegador.
   */
  userPrivateValues: Partial<Record<PrivateModelSpecPresetField, unknown>>;
};

function hasModelSpecValue(field: PrivateModelSpecPresetField, value: unknown): boolean {
  if (value == null || value === '') {
    return false;
  }

  if (!Array.isArray(value)) {
    return true;
  }

  if (field === 'examples') {
    return value.some((example) => {
      const input = example?.input?.content;
      const output = example?.output?.content;
      return Boolean(input || output);
    });
  }

  return value.length > 0;
}

/**
 * AI Hub: o valor do pedido é o mesmo da spec? Versões anteriores gravavam o campo
 * privado da spec na conversa; quando ele volta no corpo do pedido, é o texto da
 * empresa, não algo que o usuário escreveu — e assim deve ser tratado (aplicado de novo
 * da spec, na versão atual, e não gravado).
 */
function sameValue(fromRequest: unknown, fromPreset: unknown): boolean {
  if (typeof fromRequest === 'string' && typeof fromPreset === 'string') {
    return fromRequest.trim() === fromPreset.trim();
  }
  if (fromRequest == null || fromPreset == null) {
    return false;
  }
  try {
    return JSON.stringify(fromRequest) === JSON.stringify(fromPreset);
  } catch {
    return false;
  }
}

function pickEnforcedModelSpecRequestFields(parsedBody: ModelSpecParsedBody): ModelSpecParsedBody {
  const requestFields: Record<string, unknown> = {};

  for (const field of ENFORCED_MODEL_SPEC_REQUEST_FIELDS) {
    if (parsedBody[field] !== undefined) {
      requestFields[field] = parsedBody[field];
    }
  }

  return requestFields as ModelSpecParsedBody;
}

function mergeModelSpecPreset(
  modelSpec: TModelSpec,
  parsedBody: ModelSpecParsedBody,
  { includePresetDefaults = false }: Pick<ApplyModelSpecPresetParams, 'includePresetDefaults'> = {},
): ApplyModelSpecPresetResult {
  const preset = modelSpec.preset;
  const requestFields = includePresetDefaults
    ? pickEnforcedModelSpecRequestFields(parsedBody)
    : parsedBody;
  const merged = {
    ...requestFields,
    ...(includePresetDefaults ? preset : {}),
    spec: modelSpec.name,
  } as ModelSpecParsedBody;
  const appliedPrivateFields = new Set<PrivateModelSpecPresetField>();
  const userPrivateValues: Partial<Record<PrivateModelSpecPresetField, unknown>> = {};

  for (const field of PRIVATE_MODEL_SPEC_PRESET_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(preset, field)) {
      continue;
    }

    if (includePresetDefaults) {
      appliedPrivateFields.add(field);
      continue;
    }

    if (
      !hasModelSpecValue(field, parsedBody[field]) ||
      sameValue(parsedBody[field], preset[field])
    ) {
      (merged as Record<string, unknown>)[field] = preset[field];
      appliedPrivateFields.add(field);
    }
  }

  /**
   * AI Hub — sob enforce, o "System Prompt" da conversa SOMA às instruções da empresa em
   * vez de sumir: institucional primeiro, o do usuário depois. Igual ao institucional
   * conta como "sem prompt próprio": é o texto que versões anteriores gravavam na conversa
   * por engano, e somá-lo duplicaria as instruções.
   */
  if (includePresetDefaults && appliedPrivateFields.has('promptPrefix')) {
    const institucional = preset.promptPrefix;
    const doUsuario = parsedBody.promptPrefix;
    if (
      typeof institucional === 'string' &&
      institucional.trim() !== '' &&
      typeof doUsuario === 'string' &&
      doUsuario.trim() !== '' &&
      doUsuario.trim() !== institucional.trim()
    ) {
      merged.promptPrefix = `${institucional}\n\n${doUsuario}`;
      userPrivateValues.promptPrefix = doUsuario;
    }
  }

  return { parsedBody: merged, appliedPrivateFields, userPrivateValues };
}

export function findModelSpecByName(
  modelSpecs: Pick<TSpecsConfig, 'list'> | undefined,
  spec: string | null | undefined,
): TModelSpec | undefined {
  if (!spec) {
    return undefined;
  }

  return modelSpecs?.list?.find((modelSpec) => modelSpec.name === spec);
}

export function isModelSpecEndpointMatch(
  modelSpec: Pick<TModelSpec, 'preset'> | undefined,
  endpoint: string | null | undefined,
): boolean {
  return Boolean(modelSpec && endpoint === resolveModelSpecEndpoint(modelSpec));
}

export type ModelSpecEndpointResolution =
  | { modelSpec: TModelSpec }
  | { error: 'invalid-model-spec' | 'model-spec-mismatch' };

/**
 * Resolves the selected spec only when it serves the requested endpoint.
 * Authorization and endpoint construction use this same result so a preset
 * cannot change the resource identity after its access check has completed.
 */
export function resolveModelSpecForEndpoint({
  modelSpecs,
  spec,
  endpoint,
}: {
  modelSpecs: Pick<TSpecsConfig, 'list'> | undefined;
  spec: string;
  endpoint: string | null | undefined;
}): ModelSpecEndpointResolution {
  const modelSpec = findModelSpecByName(modelSpecs, spec);
  if (!modelSpec) {
    return { error: 'invalid-model-spec' };
  }

  if (!isModelSpecEndpointMatch(modelSpec, endpoint)) {
    return { error: 'model-spec-mismatch' };
  }

  return { modelSpec };
}

export type EnforcedModelSpecRejection =
  | 'No model spec selected'
  | 'Invalid model spec'
  | 'Model spec mismatch';

export type EnforcedModelSpecResolution =
  /** Vale a spec (preset aplicado por inteiro). `inferred`: achada por endpoint+modelo. */
  | { kind: 'spec'; modelSpec: TModelSpec; inferred: boolean }
  /** Endpoint exposto pelo admin em `addedEndpoints`: uso direto, sem spec. */
  | { kind: 'direct' }
  | { kind: 'reject'; text: EnforcedModelSpecRejection };

/**
 * AI Hub — o que vale para um pedido de chat sob `modelSpecs.enforce`.
 *
 * O enforce é o que impede um pedido montado à mão de usar um modelo que a empresa não
 * publicou (inclusive o de outra empresa no mesmo gateway, com o custo na conta errada).
 * O upstream recusa todo pedido sem spec; aqui a regra cobre também o que a própria tela
 * oferece, para o enforce não virar erro de uso:
 *
 * 1. spec pelo nome: tem de bater com o endpoint (senão "mismatch");
 * 2. sem spec válida, mas o par endpoint+modelo é de EXATAMENTE uma spec publicada:
 *    vale essa spec (conversa antiga, de antes da spec, ou spec renomeada). Com duas ou
 *    mais candidatas não há como escolher sem adivinhar o preset, então recusa;
 * 3. endpoint listado em `addedEndpoints` (o painel publica ali os endpoints nativos, que
 *    a tela mostra ao lado das specs): uso direto. Lista vazia não libera nada — vazia
 *    quer dizer "nenhum filtro" só para o MENU (useEndpoints), não para o uso;
 * 4. qualquer outro caso: recusa.
 *
 * O endpoint `agents` não passa por aqui (exceção de quem chama: o agente tem provider e
 * modelo próprios). O acesso ao modelo continua sendo checado depois, no
 * `enforceModelAccess` — esta função decide a curadoria, não a permissão.
 */
export function resolveEnforcedModelSpec({
  modelSpecs,
  spec,
  endpoint,
  model,
}: {
  modelSpecs: Pick<TSpecsConfig, 'list' | 'addedEndpoints'>;
  spec?: string | null;
  endpoint?: string | null;
  model?: string | null;
}): EnforcedModelSpecResolution {
  const list = Array.isArray(modelSpecs.list) ? modelSpecs.list : [];

  const byName = findModelSpecByName({ list }, spec);
  if (byName) {
    return isModelSpecEndpointMatch(byName, endpoint)
      ? { kind: 'spec', modelSpec: byName, inferred: false }
      : { kind: 'reject', text: 'Model spec mismatch' };
  }

  if (typeof endpoint === 'string' && endpoint !== '' && typeof model === 'string' && model) {
    const candidates = list.filter(
      (candidate) =>
        candidate?.preset?.endpoint === endpoint &&
        candidate.preset.model === model &&
        !candidate.preset.agent_id,
    );
    if (candidates.length === 1) {
      return { kind: 'spec', modelSpec: candidates[0], inferred: true };
    }
  }

  const addedEndpoints = Array.isArray(modelSpecs.addedEndpoints) ? modelSpecs.addedEndpoints : [];
  if (typeof endpoint === 'string' && endpoint !== '' && addedEndpoints.includes(endpoint)) {
    return { kind: 'direct' };
  }

  return { kind: 'reject', text: spec ? 'Invalid model spec' : 'No model spec selected' };
}

export function applyModelSpecPreset({
  modelSpec,
  parsedBody,
  endpoint,
  endpointType,
  defaultParamsEndpoint,
  includePresetDefaults,
}: ApplyModelSpecPresetParams): ApplyModelSpecPresetResult {
  const {
    parsedBody: conversation,
    appliedPrivateFields,
    userPrivateValues,
  } = mergeModelSpecPreset(modelSpec, parsedBody, {
    includePresetDefaults,
  });
  const reparsedBody = parseCompactConvo({
    endpoint: endpoint as EModelEndpoint | undefined,
    endpointType: endpointType as EModelEndpoint | null | undefined,
    conversation,
    defaultParamsEndpoint,
  });

  if (!reparsedBody) {
    throw new Error('Model spec preset produced an empty parsed body');
  }

  const modelSpecParsedBody = reparsedBody as ModelSpecParsedBody;
  if (modelSpec.iconURL != null && modelSpec.iconURL !== '') {
    modelSpecParsedBody.iconURL = modelSpec.iconURL;
  }

  return { parsedBody: modelSpecParsedBody, appliedPrivateFields, userPrivateValues };
}

export function resolveModelSpecPromptPrefixVariables<T extends { promptPrefix?: string | null }>(
  parsedBody: T,
  user?: TUser | null,
  now?: string | number | Date,
): T {
  if (typeof parsedBody.promptPrefix !== 'string') {
    return parsedBody;
  }

  return {
    ...parsedBody,
    promptPrefix: replaceSpecialVars({
      text: parsedBody.promptPrefix,
      user,
      now,
    }),
  };
}

/**
 * Drops specs marked `showInMenu: false` so they are not advertised to clients
 * (the model selector menu and the startup config). Such specs remain resolvable
 * server-side by name, so a caller that sets `spec: "<name>"` can still use them.
 * Returns the config unchanged when there is no list. Apply before `sanitizeModelSpecs`.
 */
export function excludeHiddenModelSpecs<T extends Partial<TSpecsConfig> | null | undefined>(
  modelSpecs: T,
): T {
  if (!modelSpecs?.list || !Array.isArray(modelSpecs.list)) {
    return modelSpecs;
  }

  return {
    ...modelSpecs,
    list: modelSpecs.list.filter((modelSpec) => modelSpec?.showInMenu !== false),
  } as T;
}

export function sanitizeModelSpecs<T extends Partial<TSpecsConfig> | null | undefined>(
  modelSpecs: T,
): T {
  if (!modelSpecs?.list || !Array.isArray(modelSpecs.list)) {
    return modelSpecs;
  }

  return {
    ...modelSpecs,
    list: modelSpecs.list.map((modelSpec) => {
      if (!modelSpec || typeof modelSpec !== 'object') {
        return modelSpec;
      }

      const preset = modelSpec?.preset;
      const sanitizedModelSpec = { ...modelSpec };
      delete (sanitizedModelSpec as { skills?: unknown }).skills;
      const subagents = sanitizedModelSpec.subagents;
      if (subagents && typeof subagents === 'object') {
        const sanitizedSubagents: TModelSpec['subagents'] = {};
        if (subagents.enabled !== undefined) {
          sanitizedSubagents.enabled = subagents.enabled;
        }
        if (subagents.allowSelf !== undefined) {
          sanitizedSubagents.allowSelf = subagents.allowSelf;
        }
        if (Object.keys(sanitizedSubagents).length > 0) {
          sanitizedModelSpec.subagents = sanitizedSubagents;
        } else {
          delete sanitizedModelSpec.subagents;
        }
      }
      if (!preset || typeof preset !== 'object') {
        return sanitizedModelSpec;
      }

      const sanitizedPreset = { ...preset };
      for (const field of PRIVATE_MODEL_SPEC_PRESET_FIELDS) {
        delete sanitizedPreset[field];
      }

      return {
        ...sanitizedModelSpec,
        preset: sanitizedPreset,
      };
    }),
  } as T;
}

/** Normaliza para casar sem diferenciar maiúsculas, como o resto do módulo. */
function chaveNormalizada(valor: string): string {
  return valor.trim().toLowerCase();
}

/**
 * Restringe o catálogo de `/api/models` aos modelos referenciados pelas
 * modelSpecs do usuário.
 *
 * O seletor do chat é construído a partir das specs, mas o CONSTRUTOR DE AGENTE
 * usa `/api/models`, que só passa pelo ACL de GovernedModel. Onde a separação
 * por empresa é feita por specs — e não por GovernedModel — o construtor expunha
 * o catálogo inteiro: em produção um usuário de uma empresa via os modelos das
 * outras e chegou a criar agente apontando para o modelo da empresa errada,
 * jogando o consumo na conta AWS errada.
 *
 * ⚠️ GovernedModel não resolve este caso: o mapa de governança é por tenant, e
 * modelo governado em OUTRO tenant é "não governado" para este usuário — logo,
 * liberado. Esconder o catálogo alheio exigiria registrar cada modelo em cada
 * empresa.
 *
 * Sem specs (deploy sem separação por empresa), devolve o catálogo intacto.
 * Endpoint que nenhuma spec menciona também passa inteiro: ali as specs não são
 * a fonte da verdade — é o caso do endpoint de agentes.
 */
export function restrictModelsToSpecs(
  modelsConfig: Record<string, string[]>,
  modelSpecs?: { list?: Array<{ preset?: { endpoint?: string; model?: string } }> } | null,
): Record<string, string[]> {
  const specs = modelSpecs?.list;
  if (!Array.isArray(specs) || specs.length === 0) {
    return modelsConfig;
  }

  /** endpoint normalizado -> modelos permitidos, normalizados */
  const permitidos = new Map<string, Set<string>>();
  for (const spec of specs) {
    const endpoint = spec?.preset?.endpoint;
    const model = spec?.preset?.model;
    if (!endpoint || !model) {
      continue;
    }
    const chave = chaveNormalizada(endpoint);
    if (!permitidos.has(chave)) {
      permitidos.set(chave, new Set());
    }
    permitidos.get(chave)?.add(chaveNormalizada(model));
  }

  const resultado: Record<string, string[]> = {};
  for (const [endpoint, lista] of Object.entries(modelsConfig)) {
    const daSpec = permitidos.get(chaveNormalizada(endpoint));
    if (!daSpec) {
      resultado[endpoint] = lista;
      continue;
    }
    resultado[endpoint] = (Array.isArray(lista) ? lista : []).filter((m) =>
      daSpec.has(chaveNormalizada(m)),
    );
  }
  return resultado;
}
