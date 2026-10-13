import { logger } from '@librechat/data-schemas';

/**
 * Só a chamada que este módulo faz. `typeof fetch` arrasta também os estáticos do
 * fetch do Node (`preconnect`), que nenhum dublê de teste tem e nada aqui usa.
 */
export type SpendFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface LiteLLMSpendDeps {
  baseUrl?: string;
  masterKey?: string;
  fetchImpl?: SpendFetch;
  /** Teto de espera por resposta. Padrão: `SPEND_FETCH_TIMEOUT_MS`. */
  timeoutMs?: number;
}

interface SpendLogUsage {
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  prompt_tokens_details?: { cached_tokens?: unknown } | null;
}

interface SpendLogRow {
  request_id?: string;
  spend?: unknown;
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  model_group?: unknown;
  model?: unknown;
  cache_hit?: unknown;
  metadata?: { usage_object?: SpendLogUsage | null } | null;
}

/**
 * O que o reconciliador precisa de UMA chamada registrada na LiteLLM.
 *
 * Allowlist proposital: a linha do `/spend/logs` traz também `messages`,
 * `response`, `metadata` e a chave usada — conteúdo de conversa e credencial que
 * não têm por que sair daqui.
 */
export interface SpendLogEntry {
  requestId: string;
  /** Custo em USD que a LiteLLM calculou. `0` é um valor legítimo aqui. */
  spend: number;
  promptTokens: number;
  completionTokens: number;
  /** `model_group` (o alias que o app chamou), ou `model` quando ausente. */
  model?: string;
  /**
   * Resposta servida pelo cache da LiteLLM: custo 0 com tokens é legítimo aqui,
   * não "preço ausente".
   */
  cacheHit?: boolean;
  /**
   * Tokens de cache de prompt do provedor (`metadata.usage_object`), quando a
   * LiteLLM os registra. Só os números — o resto de `metadata` (chave, usuário,
   * cabeçalhos) nunca sai daqui.
   */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * Sem teto, uma LiteLLM que aceita a conexão e não responde prende o ciclo do
 * reconciliador pelos defaults do agente HTTP (minutos), e o próximo ciclo
 * encontraria o anterior ainda rodando.
 */
const SPEND_FETCH_TIMEOUT_MS = 5000;

function toCount(value: unknown): number {
  const num = typeof value === 'string' ? Number(value) : value;
  return typeof num === 'number' && Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

function toText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Busca a linha do spend log de um request na LiteLLM
 * (`GET /spend/logs?request_id=`). Retorna `null` se desconfigurado, não
 * encontrado (a gravação da LiteLLM é assíncrona), custo não numérico, timeout
 * ou qualquer erro. Nunca lança.
 */
export async function fetchSpendLogByRequestId(
  requestId: string,
  deps: LiteLLMSpendDeps = {},
): Promise<SpendLogEntry | null> {
  const baseUrl = deps.baseUrl ?? process.env.LITELLM_ADMIN_API_BASE;
  // The /spend/logs route requires a proxy-admin key. The chat uses a per-app virtual
  // key (LITELLM_MASTER_KEY here is actually that virtual key → role=unknown → 401), so
  // prefer a dedicated admin key when provided, falling back to LITELLM_MASTER_KEY.
  const masterKey =
    deps.masterKey ?? process.env.LITELLM_ADMIN_KEY ?? process.env.LITELLM_MASTER_KEY;
  const doFetch = deps.fetchImpl ?? fetch;

  if (!baseUrl || !masterKey || !requestId) {
    return null;
  }

  const url = `${baseUrl.replace(/\/$/, '')}/spend/logs?request_id=${encodeURIComponent(
    requestId,
  )}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), deps.timeoutMs ?? SPEND_FETCH_TIMEOUT_MS);
  try {
    const resp = await doFetch(url, {
      headers: { Authorization: `Bearer ${masterKey}` },
      signal: controller.signal,
    });
    if (!resp.ok) {
      return null;
    }
    const rows = (await resp.json()) as SpendLogRow[];
    if (!Array.isArray(rows) || rows.length === 0) {
      return null;
    }
    /* A linha tem que ser DESTE request. Uma LiteLLM que ignorasse o filtro
     * devolveria o log inteiro, e `rows[0]` seria o custo de outra pessoa — que
     * o acerto de saldo cobraria. Sem `request_id` na resposta, só vale se for
     * uma linha só. */
    const row =
      rows.find((candidate) => candidate?.request_id === requestId) ??
      (rows.length === 1 && rows[0]?.request_id == null ? rows[0] : undefined);
    if (!row) {
      logger.warn(`[litellmSpend] /spend/logs não devolveu a linha de ${requestId}`);
      return null;
    }
    const spend = row.spend;
    if (typeof spend !== 'number' || !Number.isFinite(spend) || spend < 0) {
      return null;
    }
    const cacheHit = row.cache_hit === true || String(row.cache_hit ?? '').toLowerCase() === 'true';
    const usage = row.metadata?.usage_object;
    const cacheReadTokens = toCount(
      usage?.cache_read_input_tokens ?? usage?.prompt_tokens_details?.cached_tokens,
    );
    const cacheWriteTokens = toCount(usage?.cache_creation_input_tokens);
    return {
      requestId,
      spend,
      promptTokens: toCount(row.prompt_tokens),
      completionTokens: toCount(row.completion_tokens),
      model: toText(row.model_group) ?? toText(row.model),
      ...(cacheHit ? { cacheHit } : {}),
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    };
  } catch (err) {
    logger.warn(`[litellmSpend] lookup failed for ${requestId}`, err);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Busca o custo real (USD) de um request no LiteLLM via GET /spend/logs?request_id=.
 * Retorna null se desconfigurado, não encontrado, ou em qualquer erro (nunca lança).
 */
export async function fetchRealCostByRequestId(
  requestId: string,
  deps: LiteLLMSpendDeps = {},
): Promise<number | null> {
  const entry = await fetchSpendLogByRequestId(requestId, deps);
  return entry ? entry.spend : null;
}
