/**
 * Resolução da moeda de exibição e da taxa USD→moeda.
 *
 * Custos e tetos são armazenados SEMPRE em USD — é a moeda em que o Bedrock
 * cobra e o LiteLLM reporta. A moeda de exibição é configurável por deploy, e a
 * conversão acontece só na leitura; guardar convertido faria o teto mudar
 * sozinho com o câmbio.
 *
 * Este módulo saiu de `routes/admin/analytics.js`, onde era privado. Passou a
 * ser compartilhado quando o chat (mensagem de bloqueio, faixa de aviso, aba
 * Crédito) precisou exibir dinheiro com a mesma moeda e a mesma taxa que o
 * painel — duas implementações divergiriam e mostrariam valores diferentes para
 * o mesmo gasto.
 */

const DEFAULT_CURRENCY = 'USD';
const CURRENCY_CODE_REGEX = /^[A-Z]{3}$/;

/** Último recurso quando não há taxa fixada nem cotação viva disponível. */
const DEFAULT_RATES = { BRL: 5.18 };
/** A cotação viva é renovada no máximo uma vez por hora, por processo. */
const DEFAULT_RATE_TTL_MS = 60 * 60 * 1000;
const envRateTtl = parseInt(
  process.env.COST_RATE_TTL_MS ?? process.env.USD_BRL_RATE_TTL_MS ?? '',
  10,
);
const RATE_TTL_MS =
  Number.isFinite(envRateTtl) && envRateTtl > 0 ? envRateTtl : DEFAULT_RATE_TTL_MS;
const RATE_SOURCE_BASE = 'https://economia.awesomeapi.com.br/json/last/USD-';

/** Cache por moeda das cotações vivas: code -> { value, fetchedAt } */
const rateCache = new Map();

const parsePositive = (value) => {
  const parsed = parseFloat(value ?? '');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

/**
 * Resolve a moeda de exibição (código ISO 4217), na precedência:
 * override no banco (`costTracking.currency`) > env COST_CURRENCY > 'USD'.
 * Código inválido degrada para USD com aviso.
 */
const resolveCurrency = (appConfig, log) => {
  const raw = appConfig?.costTracking?.currency ?? process.env.COST_CURRENCY ?? DEFAULT_CURRENCY;
  const code = String(raw).trim().toUpperCase();
  if (!CURRENCY_CODE_REGEX.test(code)) {
    log?.warn?.(
      `[costCurrency] invalid cost currency "${raw}" (expected ISO 4217 code); falling back to USD`,
    );
    return DEFAULT_CURRENCY;
  }
  return code;
};

/**
 * Taxa USD→moeda fixada manualmente, na precedência:
 * override no banco (`costTracking.usdRate`) > env COST_USD_RATE > env legada
 * USD_BRL_RATE (só quando a moeda alvo é BRL).
 */
const pinnedRate = (currency, appConfig) => {
  const fromConfig = appConfig?.costTracking?.usdRate;
  if (typeof fromConfig === 'number' && Number.isFinite(fromConfig) && fromConfig > 0) {
    return fromConfig;
  }
  const fromEnv = parsePositive(process.env.COST_USD_RATE);
  if (fromEnv) {
    return fromEnv;
  }
  if (currency === 'BRL') {
    return parsePositive(process.env.USD_BRL_RATE);
  }
  return null;
};

const fetchLiveRate = async (currency) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const resp = await fetch(`${RATE_SOURCE_BASE}${currency}`, { signal: controller.signal });
    if (!resp.ok) return null;
    const data = await resp.json();
    const bid = parseFloat(data?.[`USD${currency}`]?.bid);
    return Number.isFinite(bid) && bid > 0 ? bid : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Resolve a taxa USD→moeda. Taxa fixada sempre vence (override manual);
 * senão busca a cotação viva e a mantém em cache por RATE_TTL_MS por moeda,
 * caindo para o último valor em cache e por fim para DEFAULT_RATES.
 * Devolve `null` quando nenhuma taxa pôde ser resolvida.
 */
const getUsdRate = async (currency, appConfig) => {
  const pinned = pinnedRate(currency, appConfig);
  if (pinned) {
    return pinned;
  }
  const now = Date.now();
  const cached = rateCache.get(currency);
  if (cached?.value && now - cached.fetchedAt < RATE_TTL_MS) {
    return cached.value;
  }
  const live = await fetchLiveRate(currency);
  if (live) {
    rateCache.set(currency, { value: live, fetchedAt: now });
    return live;
  }
  return cached?.value ?? DEFAULT_RATES[currency] ?? null;
};

/**
 * Par (moeda, taxa) coerente para exibir valores gravados em USD.
 *
 * A regra que este par carrega — e que existe porque já foi quebrada: quando a
 * moeda configurada NÃO é USD e nenhuma taxa pode ser resolvida, a resposta
 * degrada a moeda para USD em vez de devolver `{ currency: 'BRL', usdRate: 1 }`.
 * Um teto de US$ 25 exibido como "R$ 25,00" não é uma aproximação ruim, é um
 * número errado — e é o tipo de erro que ninguém percebe olhando a tela.
 *
 * @returns {Promise<{ currency: string, usdRate: number }>}
 */
const resolveCostDisplay = async (appConfig, log) => {
  const currency = resolveCurrency(appConfig, log);
  if (currency === DEFAULT_CURRENCY) {
    return { currency: DEFAULT_CURRENCY, usdRate: 1 };
  }
  const rate = await getUsdRate(currency, appConfig);
  if (!rate) {
    log?.warn?.(`[costCurrency] no USD->${currency} rate available; degrading to USD`);
    return { currency: DEFAULT_CURRENCY, usdRate: 1 };
  }
  return { currency, usdRate: rate };
};

module.exports = {
  DEFAULT_CURRENCY,
  resolveCurrency,
  getUsdRate,
  resolveCostDisplay,
};
