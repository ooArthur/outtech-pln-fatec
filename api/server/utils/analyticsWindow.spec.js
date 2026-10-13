const {
  resolvePeriod,
  resolveRollingWindow,
  resolveBucketedWindow,
  resolveAnalyticsTimeZone,
  DEFAULT_TIME_ZONE,
  FALLBACK_TIME_ZONE,
} = require('./analyticsWindow');

// Sexta, 2026-09-11 15:30 UTC — no meio de um dia e no meio de uma hora, para que
// truncar a borda seja observável em vez de coincidência.
const NOW = new Date('2026-09-11T15:30:00.000Z').getTime();

describe('resolvePeriod', () => {
  it.each(['30d', '7d', '24h'])('keeps the supported period %s', (period) => {
    expect(resolvePeriod(period)).toBe(period);
  });

  it.each([undefined, '', 'ontem', '1y', '30D', 0, null])('falls back to 30d for %p', (period) => {
    expect(resolvePeriod(period)).toBe('30d');
  });
});

describe('resolveBucketedWindow — daily periods', () => {
  it('materializes 30 calendar days ending in the current bucket', () => {
    const w = resolveBucketedWindow('30d', { now: NOW, timeZone: 'UTC' });

    expect(w.period).toBe('30d');
    expect(w.isHourly).toBe(false);
    expect(w.slots).toBe(30);
    expect(w.groupFormat).toBe('%Y-%m-%d');
    expect(w.buckets).toHaveLength(30);
    expect(w.buckets[0].key).toBe('2026-08-13');
    expect(w.buckets[29].key).toBe('2026-09-11');
  });

  it('bounds the window at the edges of the materialized buckets', () => {
    const w = resolveBucketedWindow('30d', { now: NOW, timeZone: 'UTC' });

    // Início do primeiro balde lido, não `now - 30 dias` (que cairia em 12/08 15:30).
    expect(w.since.toISOString()).toBe('2026-08-13T00:00:00.000Z');
    // Fim do balde atual, não `now` — linha adiantada dentro do dia ainda conta.
    expect(w.until.toISOString()).toBe('2026-09-12T00:00:00.000Z');
    expect(w.until.getTime()).toBeGreaterThan(NOW);
    expect(w.until.getTime() - w.since.getTime()).toBe(w.slots * w.slotMs);
  });

  it('honors 7d', () => {
    const w = resolveBucketedWindow('7d', { now: NOW, timeZone: 'UTC' });

    expect(w.slots).toBe(7);
    expect(w.buckets).toHaveLength(7);
    expect(w.buckets[0].key).toBe('2026-09-05');
    expect(w.since.toISOString()).toBe('2026-09-05T00:00:00.000Z');
    expect(w.until.toISOString()).toBe('2026-09-12T00:00:00.000Z');
  });

  it('does not shift when now is exactly a bucket boundary', () => {
    const w = resolveBucketedWindow('7d', {
      now: new Date('2026-09-11T00:00:00.000Z').getTime(),
      timeZone: 'UTC',
    });

    expect(w.buckets[6].key).toBe('2026-09-11');
    expect(w.since.toISOString()).toBe('2026-09-05T00:00:00.000Z');
    expect(w.until.toISOString()).toBe('2026-09-12T00:00:00.000Z');
  });
});

describe('resolveBucketedWindow — hourly period', () => {
  it('materializes 24 calendar hours ending in the current hour', () => {
    const w = resolveBucketedWindow('24h', { now: NOW, timeZone: 'UTC' });

    expect(w.isHourly).toBe(true);
    expect(w.slots).toBe(24);
    expect(w.groupFormat).toBe('%Y-%m-%dT%H:00');
    expect(w.buckets).toHaveLength(24);
    expect(w.buckets[0].key).toBe('2026-09-10T16:00');
    expect(w.buckets[23].key).toBe('2026-09-11T15:00');
    expect(w.since.toISOString()).toBe('2026-09-10T16:00:00.000Z');
    expect(w.until.toISOString()).toBe('2026-09-11T16:00:00.000Z');
    expect(w.until.getTime() - w.since.getTime()).toBe(24 * 60 * 60 * 1000);
  });
});

describe('resolveBucketedWindow — invariants that keep query and series aligned', () => {
  it.each(['30d', '7d', '24h'])('%s: keys are unique, sorted and fully materialized', (period) => {
    const w = resolveBucketedWindow(period, { now: NOW, timeZone: 'UTC' });
    const keys = w.buckets.map((bucket) => bucket.key);

    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual(keys);
    expect(w.materializedKeys.size).toBe(keys.length);
    expect(keys.every((key) => w.materializedKeys.has(key))).toBe(true);
  });

  it.each(['30d', '7d', '24h'])(
    '%s: bucketKeyOf maps every instant inside the window to a materialized key',
    (period) => {
      const w = resolveBucketedWindow(period, { now: NOW, timeZone: 'UTC' });
      const step = w.slotMs / 3;

      for (let t = w.since.getTime(); t < w.until.getTime(); t += step) {
        expect(w.materializedKeys.has(w.bucketKeyOf(new Date(t)))).toBe(true);
      }
      // E os vizinhos imediatos de fora da janela não são materializados — é o que
      // torna as bordas exatas em vez de aproximadas.
      expect(w.materializedKeys.has(w.bucketKeyOf(new Date(w.since.getTime() - 1)))).toBe(false);
      expect(w.materializedKeys.has(w.bucketKeyOf(w.until))).toBe(false);
    },
  );

  it('keeps the legacy local-time label format', () => {
    const w = resolveBucketedWindow('30d', { now: NOW, timeZone: 'UTC' });
    const last = new Date(NOW);
    const expected = `${String(last.getDate()).padStart(2, '0')}/${String(
      last.getMonth() + 1,
    ).padStart(2, '0')}`;

    expect(w.buckets[29].label).toBe(expected);
    expect(w.buckets.every((bucket) => /^\d{2}\/\d{2}$/.test(bucket.label))).toBe(true);
    expect(
      resolveBucketedWindow('24h', { now: NOW, timeZone: 'UTC' }).buckets.every((bucket) =>
        /^\d{2}:00$/.test(bucket.label),
      ),
    ).toBe(true);
  });
});

describe('resolveAnalyticsTimeZone', () => {
  const originalEnv = process.env.ANALYTICS_TIMEZONE;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.ANALYTICS_TIMEZONE;
    } else {
      process.env.ANALYTICS_TIMEZONE = originalEnv;
    }
  });

  it('defaults to America/Sao_Paulo', () => {
    delete process.env.ANALYTICS_TIMEZONE;
    expect(resolveAnalyticsTimeZone(undefined)).toBe(DEFAULT_TIME_ZONE);
    expect(DEFAULT_TIME_ZONE).toBe('America/Sao_Paulo');
  });

  it('lets the env override the default', () => {
    process.env.ANALYTICS_TIMEZONE = 'UTC';
    expect(resolveAnalyticsTimeZone(undefined)).toBe('UTC');
  });

  it('lets the DB config override the env', () => {
    process.env.ANALYTICS_TIMEZONE = 'UTC';
    expect(resolveAnalyticsTimeZone({ costTracking: { timezone: 'Europe/Lisbon' } })).toBe(
      'Europe/Lisbon',
    );
  });

  it.each(['Mars/Olympus_Mons', 'not a zone', ' ', ''])(
    'degrades %p to UTC with a warning instead of throwing',
    (zone) => {
      const log = { warn: jest.fn() };
      process.env.ANALYTICS_TIMEZONE = zone;

      expect(resolveAnalyticsTimeZone(undefined, log)).toBe(FALLBACK_TIME_ZONE);
      expect(log.warn).toHaveBeenCalledTimes(1);
    },
  );

  it('trims a padded zone instead of rejecting it', () => {
    process.env.ANALYTICS_TIMEZONE = '  America/Sao_Paulo  ';
    expect(resolveAnalyticsTimeZone(undefined)).toBe('America/Sao_Paulo');
  });
});

describe('resolveBucketedWindow — configured time zone', () => {
  // 02:30 UTC de 11/09 é 23:30 de 10/09 em São Paulo: o balde corrente é o dia
  // ANTERIOR ao dia UTC. É exatamente a divergência que motivou o fuso configurável.
  const LATE_NIGHT = new Date('2026-09-11T02:30:00.000Z').getTime();

  it('buckets by the zone day, not the UTC day', () => {
    const sp = resolveBucketedWindow('30d', {
      now: LATE_NIGHT,
      timeZone: 'America/Sao_Paulo',
    });
    const utc = resolveBucketedWindow('30d', { now: LATE_NIGHT, timeZone: 'UTC' });

    expect(sp.buckets[29].key).toBe('2026-09-10');
    expect(sp.buckets[29].label).toBe('10/09');
    expect(utc.buckets[29].key).toBe('2026-09-11');
    expect(utc.buckets[29].label).toBe('11/09');
  });

  it('puts the window bounds on the zone midnight, offset from UTC midnight', () => {
    const sp = resolveBucketedWindow('7d', { now: LATE_NIGHT, timeZone: 'America/Sao_Paulo' });

    // Meia-noite de São Paulo = 03:00Z (UTC-3, sem horário de verão desde 2019).
    expect(sp.since.toISOString()).toBe('2026-09-04T03:00:00.000Z');
    expect(sp.until.toISOString()).toBe('2026-09-11T03:00:00.000Z');
    expect(sp.until.getTime() - sp.since.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
    expect(sp.until.getTime()).toBeGreaterThan(LATE_NIGHT);
  });

  it('binds the Mongo expression to the same zone as the JS key', () => {
    const sp = resolveBucketedWindow('30d', { now: LATE_NIGHT, timeZone: 'America/Sao_Paulo' });

    expect(sp.bucketExpr()).toEqual({
      $dateToString: {
        format: '%Y-%m-%d',
        date: '$createdAt',
        timezone: 'America/Sao_Paulo',
      },
    });
    expect(sp.bucketExpr('$updatedAt').$dateToString.date).toBe('$updatedAt');
    // A chave em JS do mesmo instante tem de ser a chave que o Mongo produziria.
    expect(sp.bucketKeyOf(new Date(LATE_NIGHT))).toBe('2026-09-10');
    expect(sp.materializedKeys.has(sp.bucketKeyOf(new Date(LATE_NIGHT)))).toBe(true);
  });

  it('keeps the edges exact in the configured zone', () => {
    const sp = resolveBucketedWindow('30d', { now: LATE_NIGHT, timeZone: 'America/Sao_Paulo' });

    expect(sp.materializedKeys.has(sp.bucketKeyOf(sp.since))).toBe(true);
    expect(sp.materializedKeys.has(sp.bucketKeyOf(new Date(sp.since.getTime() - 1)))).toBe(false);
    expect(sp.materializedKeys.has(sp.bucketKeyOf(sp.until))).toBe(false);
    expect(sp.materializedKeys.has(sp.bucketKeyOf(new Date(sp.until.getTime() - 1)))).toBe(true);
  });

  it('handles an hourly window across the zone day boundary', () => {
    const sp = resolveBucketedWindow('24h', { now: LATE_NIGHT, timeZone: 'America/Sao_Paulo' });

    expect(sp.buckets[23].key).toBe('2026-09-10T23:00');
    expect(sp.buckets[23].label).toBe('23:00');
    expect(sp.buckets[0].key).toBe('2026-09-10T00:00');
    expect(sp.since.toISOString()).toBe('2026-09-10T03:00:00.000Z');
    expect(sp.until.toISOString()).toBe('2026-09-11T03:00:00.000Z');
  });

  it('crosses month and year boundaries in the configured zone', () => {
    const sp = resolveBucketedWindow('7d', {
      // 01/01/2027 01:00Z = 31/12/2026 22:00 em São Paulo.
      now: new Date('2027-01-01T01:00:00.000Z').getTime(),
      timeZone: 'America/Sao_Paulo',
    });

    expect(sp.buckets[6].key).toBe('2026-12-31');
    expect(sp.buckets[6].label).toBe('31/12');
    expect(sp.buckets[0].key).toBe('2026-12-25');
    expect(sp.until.toISOString()).toBe('2027-01-01T03:00:00.000Z');
  });
});

describe('resolveRollingWindow', () => {
  it.each([
    ['30d', 30 * 24 * 60 * 60 * 1000],
    ['7d', 7 * 24 * 60 * 60 * 1000],
    ['24h', 24 * 60 * 60 * 1000],
  ])('%s: janela de %p ms terminando em now', (period, expectedMs) => {
    const w = resolveRollingWindow(period, { now: NOW });

    expect(w.period).toBe(period);
    expect(w.msBack).toBe(expectedMs);
    expect(w.since.getTime()).toBe(NOW - expectedMs);
  });

  it('não alinha a nenhum limite de calendário — é o contrato destes endpoints', () => {
    // NOW é 15:30; a janela rolante de 30d começa 15:30 de 30 dias antes, não à
    // meia-noite. Se isto virar meia-noite, os totais de /overview e /users mudam.
    const w = resolveRollingWindow('30d', { now: NOW });

    expect(w.since.toISOString()).toBe('2026-08-12T15:30:00.000Z');
  });

  it('a janela anterior encaixa exatamente antes da atual', () => {
    const w = resolveRollingWindow('7d', { now: NOW });

    expect(w.previousSince.getTime()).toBe(w.since.getTime() - w.msBack);
    expect(w.previousSince.toISOString()).toBe('2026-08-28T15:30:00.000Z');
  });

  it.each([undefined, '', 'ontem', '1y', '30D', 0, null])(
    'normaliza %p para o período default',
    (period) => {
      expect(resolveRollingWindow(period, { now: NOW }).period).toBe('30d');
    },
  );

  it('deriva a duração da mesma tabela de baldes, sem segunda fonte de verdade', () => {
    // A janela rolante e a janela por baldes têm de concordar sobre quanto tempo é
    // cada período. Uma tabela período→ms separada divergiria em silêncio.
    for (const period of ['30d', '7d', '24h']) {
      const rolling = resolveRollingWindow(period, { now: NOW });
      const bucketed = resolveBucketedWindow(period, { now: NOW, timeZone: 'UTC' });

      expect(rolling.msBack).toBe(bucketed.slots * bucketed.slotMs);
    }
  });

  it('usa um único instante quando `now` é passado, para janelas que se encaixam', () => {
    const a = resolveRollingWindow('30d', { now: NOW });
    const b = resolveRollingWindow('7d', { now: NOW });

    // Ambas terminam no mesmo instante: é o que garante que /overview possa derivar
    // três janelas coerentes de uma leitura só de Date.now().
    expect(a.since.getTime() + a.msBack).toBe(b.since.getTime() + b.msBack);
  });
});
