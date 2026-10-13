import { Time, CacheKeys } from 'librechat-data-provider';
import type { TModelPricing } from 'librechat-data-provider';
import { logger } from '@librechat/data-schemas';
import { standardCache } from '~/cache';

/**
 * Dono único da chamada a `GET /model/info` da LiteLLM.
 *
 * Dois consumidores leem o mesmo catálogo: a checagem de integridade de
 * `GovernedModel.modelId` (nomes publicados) e a legenda de preço do chat
 * (`litellmModelInfo.ts`). Eles compartilham UM fetch e UM cache de propósito —
 * com duas entradas de cache independentes, o painel podia marcar um modelo como
 * órfão enquanto o chat ainda mostrava preço dele, duas visões divergentes da
 * mesma verdade upstream.
 *
 * ⚠️ Compara e expõe sempre `model_name` — o alias que `GovernedModel.modelId`, o
 * picker do chat e `GET /models` usam. **Nunca** `litellm_params.model`, que num
 * deploy com Bedrock é tipicamente um inference profile no formato
 * `bedrock/converse/<arn>`: detalhe interno de provedor, específico de conta AWS,
 * que nenhum admin de governança digita.
 */

export interface LiteLLMCatalogDeps {
  baseUrl?: string;
  masterKey?: string;
  fetchImpl?: typeof fetch;
}

interface RawModelInfoRow {
  model_name?: string;
  model_info?: Record<string, unknown>;
}

/**
 * Visão sanitizada do catálogo. Só o que os consumidores precisam — nunca a
 * resposta bruta.
 */
export interface LiteLLMCatalogSnapshot {
  /** `model_name` normalizados, como publicados agora. Nunca vazio. */
  names: string[];
  /** `model_name` normalizado -> preço/orientação, só para quem tem cadastro. */
  pricing: Record<string, TModelPricing>;
  /**
   * `model_name` normalizado -> preço de COBRANÇA, para todo modelo publicado.
   *
   * Separado de `pricing` de propósito: `pricing` vai para o cliente e deixa o
   * cadastro manual (`cost_per_1m_*`) sobrepor o nativo; aqui é o contrário — só
   * entra o preço que a própria LiteLLM usa para calcular o custo real, porque é
   * contra esse custo que o saldo é acertado. Um preço manual que a LiteLLM
   * ignora faria o débito e o custo real divergirem em silêncio.
   *
   * Opcional: snapshot gravado no cache por uma versão anterior não o tem.
   */
  billing?: Record<string, CatalogBillingEntry>;
  /**
   * `model_name` normalizado -> empresa DONA, de `model_info.tenant_id`.
   *
   * Ausente significa "sem dono", que é estado válido: o modelo de embedding do RAG
   * serve todas as empresas. Não é o mesmo que "não sei" — se a LiteLLM não responde,
   * o snapshot inteiro é `null`.
   *
   * A posse é dado vindo do deploy, nunca heurística: derivar dono do prefixo do nome
   * em runtime acertaria hoje e erraria no primeiro modelo com nome fora do padrão,
   * mandando custo para a conta errada.
   */
  owners: Record<string, string>;
}

/**
 * Preço de cobrança de um modelo, em US$ por 1M tokens — a mesma unidade de
 * `tokenValues` (`packages/data-schemas/src/methods/tx.ts`).
 */
export interface CatalogBillingEntry {
  /** `model_info.mode` da LiteLLM (`chat`, `image_generation`, `embedding`…). */
  mode?: string;
  prompt?: number;
  completion?: number;
  /** Escrita de cache (`cache_creation_input_token_cost`). */
  write?: number;
  /** Leitura de cache (`cache_read_input_token_cost`). */
  read?: number;
  /** Faixa acima de 200k tokens de entrada (`*_above_200k_tokens`). */
  premium?: { threshold: number; prompt?: number; completion?: number };
  /** US$ por imagem gerada (`output_cost_per_image`). */
  perImage?: number;
  /**
   * Máximo de tokens de SAÍDA que o modelo aceita (`max_output_tokens`). É o
   * teto do limite de resposta pelo saldo: `max_tokens` acima dele devolveria
   * 400. O `max_tokens` legado da LiteLLM NÃO serve: quando o provedor não
   * informa a saída, ele carrega o tamanho do CONTEXTO.
   */
  maxOutput?: number;
  /**
   * Preço manual do app (`cost_per_1m_*`), só para a revisão de preço comparar
   * com o da LiteLLM. NUNCA é fonte de cobrança.
   */
  manual?: { prompt?: number; completion?: number };
}

/** Limiar da faixa premium que a LiteLLM expõe como `*_above_200k_tokens`. */
const PREMIUM_THRESHOLD_TOKENS = 200_000;

/**
 * Chave versionada porque o formato do snapshot mudou (ganhou `owners`).
 *
 * Sem o `:v2`, no deploy que introduz a posse os pods novos leriam o snapshot antigo
 * do cache compartilhado e todo modelo apareceria sem dono por até cinco minutos —
 * tempo suficiente para alguém abrir a tela, concluir que a semente falhou e
 * investigar o que não está quebrado.
 */
const CACHE_KEY = 'litellm:catalog-snapshot:v2';

/** Teto de espera pelo `/model/info`. Ver comentário no `fetch` abaixo. */
const CATALOG_FETCH_TIMEOUT_MS = 5000;

/** Mesma normalização de `acl/modelAccess.ts`: a governança casa sem olhar caixa. */
export function normalizeModelName(value: string): string {
  return value.trim().toLowerCase();
}

/** Aceita apenas número finito não-negativo; qualquer outra coisa é "não cadastrado". */
function toPrice(value: unknown): number | undefined {
  const num = typeof value === 'string' ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isFinite(num) || num < 0) {
    return undefined;
  }
  return num;
}

/**
 * Converte preço por token (unidade da base nativa da LiteLLM) em preço por 1M.
 *
 * Zero é tratado como AUSENTE de propósito: a LiteLLM devolve `0` para modelo que ela não
 * reconhece — nome de deployment customizado, por exemplo — e `0` como "de graça" seria
 * mentira que ainda colocaria o modelo na faixa verde. Medido em 2026-09-13: 15 dos 96
 * modelos de um catálogo de cliente caem nesse caso, todos `azure_ai/<deployment>`.
 */
function toPricePer1M(value: unknown): number | undefined {
  const perToken = toPrice(value);
  if (perToken === undefined || perToken === 0) {
    return undefined;
  }
  return perToken * 1_000_000;
}

/** Aceita apenas string não vazia. */
function toGuidance(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toPositiveInt(value: unknown): number | undefined {
  const num = toPrice(value);
  return num !== undefined && num > 0 ? Math.round(num) : undefined;
}

function toBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Extrai de `model_info` APENAS o que a UI usa. Allowlist proposital, não descuido: a
 * resposta de `/model/info` traz 129 chaves por modelo, incluindo identificadores internos
 * (`id`, `db_model`, `access_via_team_ids`) e, em `litellm_params`, ARN de role AWS, ARN de
 * inference profile e api base interna. Nada disso pode vazar para o cliente nem ser
 * gravado no cache compartilhado.
 *
 * Preço tem duas origens, e o cadastro manual **sobrepõe** o nativo campo a campo:
 * a base da LiteLLM cobre o que ela reconhece (81 dos 96 num catálogo de cliente, medido em 2026-09-13), e o
 * admin ajusta o que quiser — ou preenche o que ela não conhece.
 */
function pickCatalogInfo(modelInfo: Record<string, unknown> | undefined): TModelPricing | null {
  if (!modelInfo || typeof modelInfo !== 'object') {
    return null;
  }
  const entry: TModelPricing = {};

  const manualInput = toPrice(modelInfo['cost_per_1m_input_usd']);
  const manualOutput = toPrice(modelInfo['cost_per_1m_output_usd']);
  const nativeInput = toPricePer1M(modelInfo['input_cost_per_token']);
  const nativeOutput = toPricePer1M(modelInfo['output_cost_per_token']);

  const input = manualInput ?? nativeInput;
  const output = manualOutput ?? nativeOutput;
  if (input !== undefined) {
    entry.inputCostPer1MUsd = input;
  }
  if (output !== undefined) {
    entry.outputCostPer1MUsd = output;
  }
  if (input !== undefined || output !== undefined) {
    entry.priceSource =
      manualInput !== undefined || manualOutput !== undefined ? 'manual' : 'litellm';
  }

  const guidance = toGuidance(modelInfo['usage_guidance']);
  if (guidance !== undefined) {
    entry.usageGuidance = guidance;
  }

  const provider = toGuidance(modelInfo['litellm_provider']);
  if (provider !== undefined) {
    entry.provider = provider;
  }
  const maxInputTokens = toPositiveInt(modelInfo['max_input_tokens']);
  if (maxInputTokens !== undefined) {
    entry.maxInputTokens = maxInputTokens;
  }
  const supportsVision = toBool(modelInfo['supports_vision']);
  if (supportsVision !== undefined) {
    entry.supportsVision = supportsVision;
  }
  const supportsFunctionCalling = toBool(modelInfo['supports_function_calling']);
  if (supportsFunctionCalling !== undefined) {
    entry.supportsFunctionCalling = supportsFunctionCalling;
  }
  /**
   * Capacidade de aceitar documento cru na requisição. É o que decide se o anexo pode ir
   * pelo caminho nativo ou tem que ir por OCR — ver `isModelDocumentCapable`.
   *
   * Ausente é significativo e **não** é normalizado para `false` aqui: quem consome
   * distingue "a LiteLLM disse que não" de "a LiteLLM não sabe". As duas levam ao OCR
   * hoje, mas só a segunda é corrigível declarando `supports_pdf_input` no `model_list`.
   */
  const supportsDocumentInput = toBool(modelInfo['supports_pdf_input']);
  if (supportsDocumentInput !== undefined) {
    entry.supportsDocumentInput = supportsDocumentInput;
  }

  /** Modelo sem nada aproveitável não entra no mapa (falha graciosa). */
  return Object.keys(entry).length > 0 ? entry : null;
}

/**
 * Extrai o preço de COBRANÇA: só campos nativos da LiteLLM, os mesmos que ela
 * usa para calcular o custo real. Zero = ausente (ver `toPricePer1M`).
 */
function pickBilling(modelInfo: Record<string, unknown> | undefined): CatalogBillingEntry {
  const info = modelInfo && typeof modelInfo === 'object' ? modelInfo : {};
  const entry: CatalogBillingEntry = {};

  const mode = toGuidance(info['mode']);
  if (mode !== undefined) {
    entry.mode = mode;
  }
  const prompt = toPricePer1M(info['input_cost_per_token']);
  const completion = toPricePer1M(info['output_cost_per_token']);
  const write = toPricePer1M(info['cache_creation_input_token_cost']);
  const read = toPricePer1M(info['cache_read_input_token_cost']);
  if (prompt !== undefined) {
    entry.prompt = prompt;
  }
  if (completion !== undefined) {
    entry.completion = completion;
  }
  if (write !== undefined) {
    entry.write = write;
  }
  if (read !== undefined) {
    entry.read = read;
  }

  const premiumPrompt = toPricePer1M(info['input_cost_per_token_above_200k_tokens']);
  const premiumCompletion = toPricePer1M(info['output_cost_per_token_above_200k_tokens']);
  if (premiumPrompt !== undefined || premiumCompletion !== undefined) {
    entry.premium = { threshold: PREMIUM_THRESHOLD_TOKENS };
    if (premiumPrompt !== undefined) {
      entry.premium.prompt = premiumPrompt;
    }
    if (premiumCompletion !== undefined) {
      entry.premium.completion = premiumCompletion;
    }
  }

  const perImage = toPrice(info['output_cost_per_image']);
  if (perImage !== undefined && perImage > 0) {
    entry.perImage = perImage;
  }

  const maxOutput = toPositiveInt(info['max_output_tokens']);
  if (maxOutput !== undefined) {
    entry.maxOutput = maxOutput;
  }

  const manualPrompt = toPrice(info['cost_per_1m_input_usd']);
  const manualCompletion = toPrice(info['cost_per_1m_output_usd']);
  if (manualPrompt !== undefined || manualCompletion !== undefined) {
    entry.manual = {};
    if (manualPrompt !== undefined) {
      entry.manual.prompt = manualPrompt;
    }
    if (manualCompletion !== undefined) {
      entry.manual.completion = manualCompletion;
    }
  }

  return entry;
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) {
    return b;
  }
  return b === undefined ? a : Math.max(a, b);
}

/**
 * Dois deployments com o MESMO `model_name` (balanceamento da LiteLLM) e preços
 * diferentes: o custo real depende de qual deles atendeu. Para cobrar e barrar
 * vale o maior, campo a campo — subcobrar é o erro que este código existe para
 * evitar.
 */
function mergeBilling(a: CatalogBillingEntry, b: CatalogBillingEntry): CatalogBillingEntry {
  const merged: CatalogBillingEntry = { mode: a.mode ?? b.mode };
  for (const field of ['prompt', 'completion', 'write', 'read', 'perImage'] as const) {
    const value = maxDefined(a[field], b[field]);
    if (value !== undefined) {
      merged[field] = value;
    }
  }
  if (a.premium || b.premium) {
    merged.premium = {
      threshold: PREMIUM_THRESHOLD_TOKENS,
      prompt: maxDefined(a.premium?.prompt, b.premium?.prompt),
      completion: maxDefined(a.premium?.completion, b.premium?.completion),
    };
  }
  if (a.manual || b.manual) {
    merged.manual = { ...b.manual, ...a.manual };
  }
  /* Limite de saída: vale o MENOR — mandar `max_tokens` acima do que um dos
   * deployments aceita faria esse deployment recusar a requisição. Um deles sem
   * o máximo declarado deixa o modelo sem máximo conhecido (o do outro não diz
   * nada sobre ele). */
  if (a.maxOutput !== undefined && b.maxOutput !== undefined) {
    merged.maxOutput = Math.min(a.maxOutput, b.maxOutput);
  }
  if (merged.mode === undefined) {
    delete merged.mode;
  }
  return merged;
}

/**
 * Dono do modelo, e só ele, de dentro de `model_info`.
 *
 * Separado do `pickCatalogInfo` porque responde outra pergunta — "de quem é" em vez de
 * "quanto custa" — e porque ampliar aquela allowlist para carregar posse faria o campo
 * viajar junto com preço em todo consumidor que só quer um dos dois.
 *
 * String vazia e não-string viram ausência: dono precisa ser um id de empresa utilizável
 * ou nada. `tenant_id` numérico ou objeto é dado malformado no values, e tratá-lo como
 * dono colocaria custo numa conta que não existe.
 */
function pickOwner(modelInfo: Record<string, unknown> | undefined): string | undefined {
  const bruto = modelInfo?.['tenant_id'];
  if (typeof bruto !== 'string') {
    return undefined;
  }
  const limpo = bruto.trim();
  return limpo.length > 0 ? limpo : undefined;
}

/** `/model/info` responde `{ data: [...] }`; aceita array cru por robustez. */
function extractRows(payload: unknown): RawModelInfoRow[] | null {
  if (Array.isArray(payload)) {
    return payload as RawModelInfoRow[];
  }
  if (payload && typeof payload === 'object') {
    const data = (payload as { data?: unknown }).data;
    if (Array.isArray(data)) {
      return data as RawModelInfoRow[];
    }
  }
  return null;
}

function toSnapshot(rows: RawModelInfoRow[]): LiteLLMCatalogSnapshot {
  const names: string[] = [];
  const pricing: Record<string, TModelPricing> = {};
  const billing: Record<string, CatalogBillingEntry> = {};
  const owners: Record<string, string> = {};
  for (const row of rows) {
    const modelName = typeof row?.model_name === 'string' ? row.model_name : '';
    if (!modelName) {
      continue;
    }
    const key = normalizeModelName(modelName);
    names.push(key);
    const entry = pickCatalogInfo(row?.model_info);
    if (entry) {
      pricing[key] = entry;
    }
    const rate = pickBilling(row?.model_info);
    billing[key] = billing[key] ? mergeBilling(billing[key], rate) : rate;
    const dono = pickOwner(row?.model_info);
    if (dono) {
      owners[key] = dono;
    }
  }
  return { names, pricing, billing, owners };
}

/**
 * Lê o catálogo da LiteLLM, sanitizado e cacheado uma única vez.
 *
 * Retorna `null` para **não verificado agora** — desconfigurado, rede, timeout,
 * credencial insuficiente, resposta inesperada ou catálogo vazio. `null` nunca
 * pode ser lido como "o modelo não existe": são coisas diferentes, e confundi-las
 * geraria aviso falso em massa toda vez que a LiteLLM piscar.
 *
 * Catálogo vazio entra em `null` de propósito: uma LiteLLM que responde 200 sem
 * nenhum modelo é indistinguível de erro de configuração, e assumir "todos
 * órfãos" marcaria a governança inteira de vermelho.
 *
 * Nunca lança.
 */
export async function fetchCatalogSnapshot(
  deps: LiteLLMCatalogDeps = {},
): Promise<LiteLLMCatalogSnapshot | null> {
  const baseUrl = deps.baseUrl ?? process.env.LITELLM_ADMIN_API_BASE;
  /**
   * Mesma precedência de `litellmSpend.ts`: rotas administrativas da LiteLLM
   * podem exigir chave de proxy-admin, e em alguns deploys LITELLM_MASTER_KEY é
   * na verdade uma virtual key (role=unknown -> 401).
   */
  const masterKey =
    deps.masterKey ?? process.env.LITELLM_ADMIN_KEY ?? process.env.LITELLM_MASTER_KEY;
  const doFetch = deps.fetchImpl ?? fetch;

  if (!baseUrl || !masterKey) {
    return null;
  }

  const cache = standardCache(CacheKeys.MODEL_QUERIES);
  const cached = (await cache.get(CACHE_KEY)) as LiteLLMCatalogSnapshot | undefined;
  if (cached) {
    return cached;
  }

  /**
   * Timeout explícito: este catálogo passou a ser consultado também no caminho de envio de
   * mensagem (para decidir se o anexo pode ir como documento nativo). Sem `signal`, valem os
   * defaults do agente HTTP — na ordem de minutos — e uma LiteLLM que aceita a conexão mas
   * não responde prenderia o envio da mensagem, não só a legenda de custo.
   */
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CATALOG_FETCH_TIMEOUT_MS);

  try {
    const resp = await doFetch(`${baseUrl.replace(/\/$/, '')}/model/info`, {
      headers: { Authorization: `Bearer ${masterKey}` },
      signal: controller.signal,
    });
    if (!resp.ok) {
      logger.warn(`[litellmCatalog] GET /model/info returned ${resp.status}`);
      return null;
    }
    const rows = extractRows(await resp.json());
    if (!rows) {
      logger.warn('[litellmCatalog] unexpected /model/info payload shape');
      return null;
    }
    const snapshot = toSnapshot(rows);
    if (snapshot.names.length === 0) {
      logger.warn('[litellmCatalog] /model/info returned an empty catalog; treating as unverified');
      return null;
    }
    await cache.set(CACHE_KEY, snapshot, Time.FIVE_MINUTES);
    return snapshot;
  } catch (err) {
    logger.warn('[litellmCatalog] GET /model/info failed', err);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/** Nomes de modelo publicados agora, ou `null` para "não verificado". */
export async function fetchLiveModelNames(
  deps: LiteLLMCatalogDeps = {},
): Promise<Set<string> | null> {
  const snapshot = await fetchCatalogSnapshot(deps);
  return snapshot ? new Set(snapshot.names) : null;
}

/** Aviso anexado a uma entrada de governança cujo `modelId` não existe mais. */
export function orphanModelIdWarning(modelId: string): string {
  return `modelId "${modelId}" não foi encontrado no catálogo vivo da LiteLLM. A governança não vai casar com nenhum modelo real, e o modelo dará erro ao ser usado.`;
}

export interface GovernedModelLike {
  resourceType?: string;
  modelId?: string;
}

/**
 * Função ÚNICA de checagem, usada tanto na escrita quanto na leitura.
 *
 * Retorna a mensagem de aviso, ou `null` quando está tudo bem **ou** quando não
 * foi possível verificar (`liveNames === null`). Nunca rejeita nada: avisar é o
 * contrato, decidido pelo dono do produto — acoplar uma rota administrativa à
 * liveness da LiteLLM seria pior que o drift que se quer detectar.
 */
export function checkGovernedModelId(
  entry: GovernedModelLike,
  liveNames: Set<string> | null,
): string | null {
  if (!liveNames) {
    return null;
  }
  if (entry.resourceType !== 'model' || !entry.modelId) {
    return null;
  }
  return liveNames.has(normalizeModelName(entry.modelId))
    ? null
    : orphanModelIdWarning(entry.modelId);
}

interface ModelSpecLike {
  preset?: { model?: unknown };
}

/** Extrai os `preset.model` de um valor de `modelSpecs` vindo do cliente. */
function modelSpecModelIds(modelSpecs: unknown): string[] {
  const list = (modelSpecs as { list?: unknown } | null | undefined)?.list;
  if (!Array.isArray(list)) {
    return [];
  }
  const ids: string[] = [];
  for (const spec of list as ModelSpecLike[]) {
    const model = spec?.preset?.model;
    if (typeof model === 'string' && model.trim().length > 0) {
      ids.push(model.trim());
    }
  }
  return ids;
}

/**
 * Checagem de integridade das `modelSpecs` que a empresa está salvando: todo
 * `preset.model` referenciado precisa existir no catálogo vivo da LiteLLM.
 *
 * Mesma normalização e mesmo contrato de `checkGovernedModelId`: **avisa, nunca
 * rejeita**, e `liveNames === null` (gateway fora, credencial insuficiente)
 * significa "não verificado", não "inválido" — o painel não pode ficar refém da
 * disponibilidade do gateway.
 *
 * Existe porque um spec é a única coisa que decide o que a empresa exibe, e a tela
 * que o edita não faz cross-check nenhum: foi assim que um modelo rotulado "Lua"
 * apontou para um `modelId` quebrado sem nada na interface sugerir problema. Spec
 * órfã não dá erro no save, dá erro na cara do usuário final ao conversar.
 *
 * ⚠️ Isto é integridade, NÃO fronteira de empresa. Não afirma que o modelo
 * pertence a quem está salvando — essa checagem depende de posse do modelo existir
 * como dado, e é a próxima fase.
 */
export function checkModelSpecsModelIds(
  modelSpecs: unknown,
  liveNames: Set<string> | null,
): string | null {
  if (!liveNames) {
    return null;
  }
  const ausentes = [...new Set(modelSpecModelIds(modelSpecs))].filter(
    (model) => !liveNames.has(normalizeModelName(model)),
  );
  if (ausentes.length === 0) {
    return null;
  }
  return (
    `Os seguintes modelos das modelSpecs não foram encontrados no catálogo vivo da ` +
    `LiteLLM: ${ausentes.join(', ')}. Quem selecionar esses modelos vai receber erro ao ` +
    `conversar.`
  );
}
