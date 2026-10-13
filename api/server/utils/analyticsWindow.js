/**
 * Janela temporal dos endpoints de analytics que reconstroem uma série por baldes.
 *
 * Existem DOIS modelos de janela no `routes/admin/analytics.js`, e confundi-los
 * muda número exibido:
 *
 * 1. **Janela rolante** — `/overview`, `/users` e o drill-down de conversas
 *    agregam direto sobre `createdAt >= now - período`, sem reconstruir baldes.
 *    Para eles o instante rolante *é* a semântica. Use `resolveRollingWindow`.
 *    **Não migre esses endpoints para a janela por baldes**: os totais deles
 *    mudariam.
 *
 * 2. **Janela por baldes** — `/timeline` e `/spend-timeline` devolvem uma série
 *    de dias (ou horas, em `24h`) e reconstroem exatamente `slots` baldes-
 *    calendário terminando no balde atual. Só as chaves desses baldes são lidas
 *    do resultado do Mongo. É o caso deste módulo.
 *
 * O motivo de existir: a chave de balde é produzida em dois lugares que precisam
 * concordar — o `$dateToString` do Mongo e o JS que lê o resultado. Quando cada
 * handler montava sua própria versão, a janela consultada e os baldes lidos
 * podiam divergir, e transações eram buscadas para serem descartadas. Aqui a
 * expressão do Mongo (`bucketExpr`), a chave em JS (`bucketKeyOf`), o rótulo e as
 * bordas saem todos da mesma função, no mesmo fuso.
 *
 * ## Fuso
 *
 * "Um dia" é o dia do fuso configurado, não o dia UTC — do contrário, para um
 * cliente em São Paulo, o balde rotulado 11/09 cobriria 10/09 21:00 → 11/09 20:59
 * no relógio dele, e o gasto de cada fim de noite apareceria no dia seguinte.
 * Precedência: `costTracking.timezone` (banco) > env `ANALYTICS_TIMEZONE` >
 * `America/Sao_Paulo`. Zona inválida ou não suportada pelo runtime degrada para
 * UTC com aviso — dado correto em UTC vence dia errado, mesmo critério que
 * `costCurrency` usa para moeda sem taxa.
 *
 * Limitação conhecida, aceitável para os fusos que usamos: os baldes avançam em
 * horário de parede. Num fuso COM horário de verão, a série horária pode repetir
 * ou pular a hora da virada, e `until - since` deixa de ser exatamente
 * `slots * slotMs` no dia da virada. O Brasil não tem DST desde 2019 e UTC não
 * tem; se algum dia um fuso com DST for configurado, isto precisa de teste
 * próprio antes de ser considerado correto.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const VALID_PERIODS = ['30d', '7d', '24h'];
const DEFAULT_PERIOD = '30d';

/** Quantos baldes-calendário cada período materializa. */
const SLOTS_BY_PERIOD = { '24h': 24, '7d': 7, '30d': 30 };

/** Tamanho do balde de cada período. */
const SLOT_MS_BY_PERIOD = { '24h': HOUR_MS, '7d': DAY_MS, '30d': DAY_MS };

/**
 * Duração da janela de um período, derivada da tabela de baldes em vez de
 * declarada de novo: assim a janela rolante e a janela por baldes não podem
 * discordar sobre quanto tempo é "30d".
 */
const windowMsOf = (period) => SLOTS_BY_PERIOD[period] * SLOT_MS_BY_PERIOD[period];

const DEFAULT_TIME_ZONE = 'America/Sao_Paulo';
const FALLBACK_TIME_ZONE = 'UTC';

/** Normaliza `?period=`; qualquer coisa fora da lista cai no default. */
const resolvePeriod = (raw) => (VALID_PERIODS.includes(raw) ? raw : DEFAULT_PERIOD);

/**
 * Janela **rolante** de um período: `[now - duração, now)`, sem alinhamento a
 * limite de calendário.
 *
 * É a semântica de `/overview`, `/users` e do drill-down de conversas — eles
 * agregam direto sobre o `$match`, sem reconstruir baldes, então o instante
 * rolante é o contrato deles e não um detalhe a "corrigir". Trocar qualquer um
 * deles por {@link resolveBucketedWindow} mudaria os totais que já estão em
 * produção.
 *
 * `previousSince` é o início da janela imediatamente anterior de mesmo tamanho,
 * usada pelas comparações de tendência do `/overview`.
 *
 * Passe `now` explicitamente quando o chamador derivar mais de uma janela: duas
 * leituras separadas de `Date.now()` podem cair em lados opostos de um limite e
 * produzir janelas que não se encaixam.
 *
 * @param {string} rawPeriod valor cru de `?period=`
 * @param {{ now?: number }} [options]
 * @returns {{ period: string, msBack: number, since: Date, previousSince: Date }}
 */
function resolveRollingWindow(rawPeriod, { now = Date.now() } = {}) {
  const period = resolvePeriod(rawPeriod);
  const msBack = windowMsOf(period);
  return {
    period,
    msBack,
    since: new Date(now - msBack),
    previousSince: new Date(now - 2 * msBack),
  };
}

/** Um formatador por fuso; construir `Intl.DateTimeFormat` não é barato. */
const formatterCache = new Map();

const wallFormatter = (timeZone) => {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
};

/** `true` quando o runtime aceita a zona IANA (ICU pode vir reduzido na imagem). */
const isSupportedTimeZone = (timeZone) => {
  try {
    wallFormatter(timeZone).format(new Date());
    return true;
  } catch {
    formatterCache.delete(timeZone);
    return false;
  }
};

/**
 * Fuso usado para bucketizar a série de analytics, na precedência:
 * override no banco (`costTracking.timezone`) > env ANALYTICS_TIMEZONE >
 * `America/Sao_Paulo`. Zona inválida degrada para UTC com aviso.
 */
const resolveAnalyticsTimeZone = (appConfig, log) => {
  const raw =
    appConfig?.costTracking?.timezone ?? process.env.ANALYTICS_TIMEZONE ?? DEFAULT_TIME_ZONE;
  const timeZone = String(raw).trim();
  if (!timeZone || !isSupportedTimeZone(timeZone)) {
    log?.warn?.(
      `[analyticsWindow] invalid or unsupported time zone "${raw}"; falling back to ${FALLBACK_TIME_ZONE}`,
    );
    return FALLBACK_TIME_ZONE;
  }
  return timeZone;
};

/** Componentes de horário de parede de um instante, no fuso dado. */
const wallPartsOf = (timeZone, date) => {
  const parts = {};
  for (const part of wallFormatter(timeZone).formatToParts(date)) {
    if (part.type !== 'literal') {
      parts[part.type] = Number(part.value);
    }
  }
  return parts;
};

/** Offset do fuso, em ms, no instante dado (parede - UTC). */
const zoneOffsetMs = (timeZone, date) => {
  const p = wallPartsOf(timeZone, date);
  const asIfUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  // `asIfUtc` despreza os ms, que são iguais nos dois lados; alinhe antes de subtrair.
  return asIfUtc - (date.getTime() - date.getUTCMilliseconds());
};

/**
 * Instante UTC correspondente a um horário de parede no fuso dado. Duas passadas
 * porque o offset a aplicar é o do instante de destino, não o do de partida —
 * relevante só em fusos com DST.
 */
const instantOfWall = (timeZone, { year, month, day, hour }) => {
  const asIfUtc = Date.UTC(year, month - 1, day, hour, 0, 0, 0);
  const firstGuess = asIfUtc - zoneOffsetMs(timeZone, new Date(asIfUtc));
  return asIfUtc - zoneOffsetMs(timeZone, new Date(firstGuess));
};

/**
 * Janela por baldes-calendário para um período de analytics, no fuso dado.
 *
 * As bordas são `[início do primeiro balde lido, fim do último balde lido)`, de
 * modo que o `$match` busque exatamente o conjunto que a série soma. Note que a
 * borda superior é o **fim do balde atual**, não `now`: uma linha com timestamp
 * levemente à frente de `now` (desvio de relógio) pertence ao balde atual e
 * precisa continuar contando.
 *
 * @param {string} rawPeriod valor cru de `?period=`
 * @param {{ now?: number, timeZone?: string }} [options]
 * @returns {{
 *   period: string, isHourly: boolean, slots: number, slotMs: number,
 *   timeZone: string, groupFormat: string, since: Date, until: Date,
 *   buckets: Array<{ key: string, label: string }>, materializedKeys: Set<string>,
 *   bucketKeyOf: (date: Date) => string,
 *   bucketExpr: (field?: string) => object,
 * }}
 */
function resolveBucketedWindow(rawPeriod, { now = Date.now(), timeZone = DEFAULT_TIME_ZONE } = {}) {
  const period = resolvePeriod(rawPeriod);
  const isHourly = period === '24h';
  const slots = SLOTS_BY_PERIOD[period];
  const slotMs = SLOT_MS_BY_PERIOD[period];
  const groupFormat = isHourly ? '%Y-%m-%dT%H:00' : '%Y-%m-%d';

  const pad = (value) => String(value).padStart(2, '0');
  const keyOfWall = ({ year, month, day, hour }) =>
    isHourly
      ? `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:00`
      : `${year}-${pad(month)}-${pad(day)}`;
  const labelOfWall = ({ month, day, hour }) =>
    isHourly ? `${pad(hour)}:00` : `${pad(day)}/${pad(month)}`;

  /** Início do balde de parede deslocado `offset` baldes a partir de `nowWall`. */
  const shiftedWall = (nowWall, offset) => {
    const shifted = new Date(
      Date.UTC(
        nowWall.year,
        nowWall.month - 1,
        nowWall.day + (isHourly ? 0 : offset),
        isHourly ? nowWall.hour + offset : 0,
        0,
        0,
        0,
      ),
    );
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: isHourly ? shifted.getUTCHours() : 0,
    };
  };

  const nowWall = wallPartsOf(timeZone, new Date(now));

  const buckets = [];
  for (let i = slots - 1; i >= 0; i--) {
    const wall = shiftedWall(nowWall, -i);
    buckets.push({ key: keyOfWall(wall), label: labelOfWall(wall) });
  }

  const since = new Date(instantOfWall(timeZone, shiftedWall(nowWall, -(slots - 1))));
  const until = new Date(instantOfWall(timeZone, shiftedWall(nowWall, 1)));

  // A mesma chave, do lado do Mongo. Sai da mesma função de propósito: se o fuso
  // aqui e o do `$dateToString` divergirem, os baldes lidos ficam vazios sem erro.
  const bucketExpr = (field = '$createdAt') => ({
    $dateToString: { format: groupFormat, date: field, timezone: timeZone },
  });

  return {
    period,
    isHourly,
    slots,
    slotMs,
    timeZone,
    groupFormat,
    since,
    until,
    buckets,
    materializedKeys: new Set(buckets.map((bucket) => bucket.key)),
    bucketKeyOf: (date) => keyOfWall(wallPartsOf(timeZone, date)),
    bucketExpr,
  };
}

module.exports = {
  HOUR_MS,
  DAY_MS,
  VALID_PERIODS,
  DEFAULT_PERIOD,
  DEFAULT_TIME_ZONE,
  FALLBACK_TIME_ZONE,
  resolvePeriod,
  resolveRollingWindow,
  resolveAnalyticsTimeZone,
  resolveBucketedWindow,
};
