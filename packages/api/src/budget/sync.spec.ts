import { syncUserBudget, periodStart, nextPeriodStart } from './sync';
import type { BudgetSyncDeps } from './sync';
import type { BudgetPolicyLike } from './resolve';

const policy = (
  over: Partial<BudgetPolicyLike> & { monthlyLimitUsd: number },
): BudgetPolicyLike => ({
  scope: 'global',
  warnThresholdPct: 80,
  timezone: 'America/Sao_Paulo',
  enabled: true,
  ...over,
});

function deps(over: Partial<BudgetSyncDeps> = {}) {
  const writes: Array<Record<string, unknown>> = [];
  const base: BudgetSyncDeps = {
    findPolicies: async () => ({ global: policy({ monthlyLimitUsd: 25 }) }),
    findBalance: async () => null,
    upsertBalance: async (_userId, fields) => {
      writes.push(fields as Record<string, unknown>);
      return undefined;
    },
    ...over,
  };
  return { deps: base, writes };
}

describe('periodStart', () => {
  it('devolve o primeiro instante do mês no fuso da política', () => {
    const start = periodStart(new Date('2026-08-20T12:00:00Z'), 'America/Sao_Paulo');
    expect(start.toISOString()).toBe('2026-08-01T03:00:00.000Z');
  });

  /* Sem o fuso explícito, o reset de um tenant brasileiro cairia às 21h do dia
   * 30 — três horas de gasto no mês errado. */
  it('difere de UTC para o mesmo instante', () => {
    const br = periodStart(new Date('2026-08-01T01:00:00Z'), 'America/Sao_Paulo');
    const utc = periodStart(new Date('2026-08-01T01:00:00Z'), 'UTC');
    expect(br.toISOString()).not.toBe(utc.toISOString());
  });

  /* America/New_York muda de EST (UTC-5) para EDT (UTC-4) no segundo domingo de
   * março — em 2026, dia 8. `now` cai depois da virada (EDT, -4h) mas o dia 1º
   * do mês, à meia-noite local, ainda estava em EST (-5h). Derivar o offset de
   * `now` e aplicá-lo ao dia 1º (como fazia a primeira versão deste código)
   * dava 2026-03-01T04:00:00.000Z — uma hora adiantado. O correto, calculando o
   * offset vigente NO início do período, é 05:00Z. */
  it('usa o offset vigente no início do período, não o de "now", quando o horário de verão muda no meio do mês', () => {
    const start = periodStart(new Date('2026-03-20T12:00:00Z'), 'America/New_York');
    expect(start.toISOString()).toBe('2026-03-01T05:00:00.000Z');
  });
});

describe('syncUserBudget', () => {
  it('materializa o saldo ausente no tenant confiável', async () => {
    const upsertBalance = jest.fn(async () => undefined);
    const { deps: d } = deps({
      upsertBalance: upsertBalance as BudgetSyncDeps['upsertBalance'],
    });

    await syncUserBudget(d, {
      userId: 'u1',
      tenantId: 'tenant-a',
      now: new Date('2026-08-20T12:00:00Z'),
    });

    expect(upsertBalance).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({
        tokenCredits: 25_000_000,
        periodLimit: 25_000_000,
      }),
      undefined,
      { expectedMissing: true, tenantId: 'tenant-a' },
    );
  });

  it('repõe o teto na primeira requisição do mês', async () => {
    const { deps: d, writes } = deps({
      findBalance: async () => ({
        tokenCredits: 3_000_000,
        periodLimit: 25_000_000,
        lastPeriodReset: new Date('2026-07-05T10:00:00Z'),
      }),
    });
    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });
    expect(writes).toHaveLength(1);
    expect(writes[0].tokenCredits).toBe(25_000_000);
  });

  it('passes the observed balance and credit delta to the conditional sync writer', async () => {
    const upsertBalance = jest.fn(async () => undefined);
    const { deps: d } = deps({
      findBalance: async () => ({
        tokenCredits: 3_000_000,
        periodLimit: 25_000_000,
        lastPeriodReset: new Date('2026-07-05T10:00:00Z'),
      }),
      upsertBalance: upsertBalance as BudgetSyncDeps['upsertBalance'],
    });

    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });

    expect(upsertBalance).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ tokenCredits: 25_000_000 }),
      undefined,
      {
        expectedTokenCredits: 3_000_000,
        tokenCreditsDelta: 22_000_000,
        expectedPeriodLimit: 25_000_000,
        expectedLastPeriodReset: new Date('2026-07-05T10:00:00Z'),
        expectedWasUnlimited: undefined,
      },
    );
  });

  it('initializes rollover metadata for a legacy balance and renews it in consecutive months', async () => {
    const writes: Array<Record<string, unknown>> = [];
    const balance = {
      tokenCredits: 3_000_000,
      periodLimit: 25_000_000,
      lastPeriodReset: undefined as Date | undefined,
    };
    const { deps: d } = deps({
      findBalance: async () => balance,
      upsertBalance: async (_userId, fields) => {
        writes.push(fields as Record<string, unknown>);
        Object.assign(balance, fields);
        return undefined;
      },
    });

    const august = new Date('2026-08-20T12:00:00Z');
    await syncUserBudget(d, { userId: 'u1', now: august });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      tokenCredits: 25_000_000,
      periodLimit: 25_000_000,
      lastPeriodReset: periodStart(august, 'America/Sao_Paulo'),
    });

    balance.tokenCredits = 2_000_000;
    const september = new Date('2026-09-20T12:00:00Z');
    await syncUserBudget(d, { userId: 'u1', now: september });
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({
      tokenCredits: 25_000_000,
      periodLimit: 25_000_000,
      lastPeriodReset: periodStart(september, 'America/Sao_Paulo'),
    });
  });

  /* Idempotência: a segunda requisição do mesmo mês não pode repor o saldo,
   * senão o teto nunca seria atingido e o bloqueio jamais aconteceria. */
  it('não repõe de novo no mesmo mês', async () => {
    const { deps: d, writes } = deps({
      findBalance: async () => ({
        tokenCredits: 3_000_000,
        periodLimit: 25_000_000,
        lastPeriodReset: new Date('2026-08-02T10:00:00Z'),
      }),
    });
    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });
    expect(writes).toHaveLength(0);
  });

  /* Falha FECHADA (invertido): sem política, o teto efetivo é 0 e o saldo é
   * materializado como 0 — o usuário fica bloqueado no chat. É o padrão do
   * produto: começa bloqueado até receber teto ou liberação explícita. */
  it('materializa tokenCredits 0 (bloqueado) quando não há política', async () => {
    const { deps: d, writes } = deps({ findPolicies: async () => ({}) });
    const r = await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });
    expect(writes).toHaveLength(1);
    expect(writes[0].tokenCredits).toBe(0);
    expect(writes[0].periodLimit).toBe(0);
    expect(r.limitUsd).toBe(0);
    expect(r.unlimited).toBe(false);
    expect(r.source).toBe('none');
  });

  it('marks the first balance as unlimited with state expected missing', async () => {
    const upsertBalance = jest.fn(async () => undefined);
    const { deps: d } = deps({
      findPolicies: async () => ({
        user: policy({ scope: 'user', monthlyLimitUsd: 0, unlimited: true }),
      }),
      upsertBalance: upsertBalance as BudgetSyncDeps['upsertBalance'],
    });

    const r = await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });

    expect(upsertBalance).toHaveBeenCalledWith('u1', { wasUnlimited: true }, undefined, {
      expectedMissing: true,
    });
    expect(r.limitUsd).toBeNull();
    expect(r.unlimited).toBe(true);
  });

  it('restores the full current cap when unlimited is revoked and clears the marker', async () => {
    let unlimited = true;
    const writes: Array<Record<string, unknown>> = [];
    const balance = {
      tokenCredits: 5_000_000,
      periodLimit: 25_000_000,
      lastPeriodReset: new Date('2026-08-02T10:00:00Z'),
      wasUnlimited: false,
    };
    const { deps: d } = deps({
      findPolicies: async () => ({
        user: policy({
          scope: 'user',
          monthlyLimitUsd: 50,
          ...(unlimited ? { unlimited: true } : {}),
        }),
      }),
      findBalance: async () => balance,
      upsertBalance: async (_userId, fields) => {
        writes.push(fields as Record<string, unknown>);
        Object.assign(balance, fields);
        return undefined;
      },
    });

    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-15T12:00:00Z') });
    expect(writes).toEqual([{ wasUnlimited: true }]);

    balance.tokenCredits = 1_000_000;
    unlimited = false;
    const revokedAt = new Date('2026-08-20T12:00:00Z');
    await syncUserBudget(d, { userId: 'u1', now: revokedAt });

    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({
      tokenCredits: 50_000_000,
      periodLimit: 50_000_000,
      lastPeriodReset: periodStart(revokedAt, 'America/Sao_Paulo'),
      wasUnlimited: false,
    });

    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-21T12:00:00Z') });
    expect(writes).toHaveLength(2);
  });

  it('aplica teto novo no mesmo mês quando a política mudou', async () => {
    const { deps: d, writes } = deps({
      findPolicies: async () => ({ global: policy({ monthlyLimitUsd: 50 }) }),
      findBalance: async () => ({
        tokenCredits: 3_000_000,
        periodLimit: 25_000_000,
        lastPeriodReset: new Date('2026-08-02T10:00:00Z'),
      }),
    });
    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });
    expect(writes).toHaveLength(1);
    expect(writes[0].periodLimit).toBe(50_000_000);
  });

  /* Mudar o teto no meio do período NÃO pode ser um reabastecimento grátis:
   * o que já foi gasto precisa continuar gasto. Só a diferença entre o teto
   * novo e o antigo é somada ao saldo — nunca o teto novo inteiro. Gasto aqui
   * é 25M - 5M = 20M; com o teto subindo para 30M o saldo deve virar
   * 5M + (30M - 25M) = 10M, não 30M. */
  it('teto subindo no meio do mês preserva o que já foi gasto (soma só o delta)', async () => {
    const { deps: d, writes } = deps({
      findPolicies: async () => ({ global: policy({ monthlyLimitUsd: 30 }) }),
      findBalance: async () => ({
        tokenCredits: 5_000_000,
        periodLimit: 25_000_000,
        lastPeriodReset: new Date('2026-08-02T10:00:00Z'),
      }),
    });
    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });
    expect(writes).toHaveLength(1);
    expect(writes[0].tokenCredits).toBe(10_000_000);
    expect(writes[0].periodLimit).toBe(30_000_000);
  });

  /* Espelho do teste acima: teto caindo desconta a diferença do saldo. Gasto é
   * 25M - 10M = 15M; com o teto caindo para 20M o saldo deve virar
   * 10M - (25M - 20M) = 5M. */
  it('teto caindo no meio do mês desconta a diferença do saldo (delta negativo)', async () => {
    const { deps: d, writes } = deps({
      findPolicies: async () => ({ global: policy({ monthlyLimitUsd: 20 }) }),
      findBalance: async () => ({
        tokenCredits: 10_000_000,
        periodLimit: 25_000_000,
        lastPeriodReset: new Date('2026-08-02T10:00:00Z'),
      }),
    });
    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });
    expect(writes).toHaveLength(1);
    expect(writes[0].tokenCredits).toBe(5_000_000);
    expect(writes[0].periodLimit).toBe(20_000_000);
  });

  /* Se o usuário já gastou mais do que o teto novo, o saldo pode legitimamente
   * ficar negativo — e isso não pode ser zerado, porque zerar devolveria
   * crédito a quem já estourou. Gasto é 25M - 1M = 24M; teto cai para 10M, o
   * saldo vira 1M - (25M - 10M) = -14M. */
  it('teto caindo abaixo do já gasto deixa o saldo negativo, sem zerar', async () => {
    const { deps: d, writes } = deps({
      findPolicies: async () => ({ global: policy({ monthlyLimitUsd: 10 }) }),
      findBalance: async () => ({
        tokenCredits: 1_000_000,
        periodLimit: 25_000_000,
        lastPeriodReset: new Date('2026-08-02T10:00:00Z'),
      }),
    });
    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });
    expect(writes).toHaveLength(1);
    expect(writes[0].tokenCredits).toBe(-14_000_000);
    expect(writes[0].periodLimit).toBe(10_000_000);
  });

  /* Quando o rollover E a mudança de teto acontecem juntos (política mudou
   * desde o mês passado), o rollover vence: repõe o teto NOVO inteiro, não um
   * delta em cima de um saldo do mês anterior que nem devia mais existir. */
  it('rollover repõe o teto inteiro, não o delta, mesmo com o teto também tendo mudado', async () => {
    const { deps: d, writes } = deps({
      findPolicies: async () => ({ global: policy({ monthlyLimitUsd: 30 }) }),
      findBalance: async () => ({
        tokenCredits: 3_000_000,
        periodLimit: 25_000_000,
        lastPeriodReset: new Date('2026-07-05T10:00:00Z'),
      }),
    });
    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });
    expect(writes).toHaveLength(1);
    expect(writes[0].tokenCredits).toBe(30_000_000);
    expect(writes[0].periodLimit).toBe(30_000_000);
  });

  /* Balance legado, anterior a este campo: `periodLimit` nunca foi gravado.
   * Sem fallback, o delta seria calculado contra `undefined` (NaN) ou contra
   * zero (somando o teto novo inteiro ao saldo não rastreado — um windfall).
   * O fallback usa o próprio `tokenCredits` armazenado como "teto anterior",
   * o que zera o delta e materializa o teto novo inteiro — mesmo efeito de uma
   * primeira materialização, sem inventar gasto nem sobra. */
  it('balance legado sem periodLimit trata o tokenCredits atual como teto anterior (sem windfall)', async () => {
    const { deps: d, writes } = deps({
      findPolicies: async () => ({ global: policy({ monthlyLimitUsd: 25 }) }),
      findBalance: async () => ({
        tokenCredits: 15_000_000,
        lastPeriodReset: undefined,
      }),
    });
    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });
    expect(writes).toHaveLength(1);
    expect(writes[0].tokenCredits).toBe(25_000_000);
    expect(writes[0].periodLimit).toBe(25_000_000);
  });

  it('materializa teto zero como zero, não como ilimitado', async () => {
    const { deps: d, writes } = deps({
      findPolicies: async () => ({ global: policy({ monthlyLimitUsd: 0 }) }),
    });
    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });
    expect(writes[0].tokenCredits).toBe(0);
    expect(writes[0].periodLimit).toBe(0);
  });

  /* Idempotência de verdade: se o comparador de `lastPeriodReset` fosse removido
   * (por exemplo, comparando só `periodLimit`), esta chamada com o mesmo teto
   * no mesmo mês continuaria sem escrever — o que já é coberto acima — MAS
   * bastaria zerar `tokenCredits` manualmente (simulando gasto) para expor a
   * lacuna: sem comparar a data, o código não tem como saber que já repôs este
   * mês e um novo request reporia de novo. Este teste fixa que isso NÃO acontece. */
  it('não repõe de novo mesmo com saldo já gasto, se o reset já ocorreu neste mês', async () => {
    const { deps: d, writes } = deps({
      findBalance: async () => ({
        tokenCredits: 0,
        periodLimit: 25_000_000,
        lastPeriodReset: new Date('2026-08-02T10:00:00Z'),
      }),
    });
    await syncUserBudget(d, { userId: 'u1', now: new Date('2026-08-20T12:00:00Z') });
    expect(writes).toHaveLength(0);
  });
});

/**
 * A data de renovação é o que a mensagem de bloqueio promete ao usuário
 * ("renova em 1º de setembro"). Errar isso por um dia é errar em público.
 */
describe('nextPeriodStart', () => {
  const localDay = (d: Date, tz: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      // h23, não `hour12: false` — este último formata meia-noite como "24:00"
      // do dia anterior, escondendo a data correta atrás de um artefato de
      // formatação. Mesmo motivo do formatter em sync.ts.
      hourCycle: 'h23',
    }).format(d);

  it('devolve o 1º do mês seguinte, à meia-noite do fuso da política', () => {
    const tz = 'America/Sao_Paulo';
    expect(localDay(nextPeriodStart(new Date('2026-08-19T12:00:00Z'), tz), tz)).toBe(
      '2026-09-01, 00:00',
    );
  });

  it('vira o ano corretamente em dezembro', () => {
    const tz = 'America/Sao_Paulo';
    expect(localDay(nextPeriodStart(new Date('2026-12-31T23:00:00Z'), tz), tz)).toBe(
      '2027-01-01, 00:00',
    );
  });

  /* Mês curto: 32 dias a partir do dia 1º caem no dia 5 de março — dentro do
   * mês seguinte, que é tudo que a conta precisa. */
  it('funciona em fevereiro, inclusive bissexto', () => {
    const tz = 'America/Sao_Paulo';
    expect(localDay(nextPeriodStart(new Date('2028-02-10T12:00:00Z'), tz), tz)).toBe(
      '2028-03-01, 00:00',
    );
  });

  /* Fuso com horário de verão atravessando a virada: o resultado ainda é
   * meia-noite LOCAL do dia 1º, não meia-noite deslocada por uma hora. */
  it('respeita horário de verão do fuso da política', () => {
    const tz = 'America/New_York';
    /** Fevereiro (EST) → março (EDT começa dia 8/3/2026). */
    expect(localDay(nextPeriodStart(new Date('2026-02-15T12:00:00Z'), tz), tz)).toBe(
      '2026-03-01, 00:00',
    );
    /** Outubro (EDT) → novembro (EST volta dia 1/11/2026, 2h). */
    expect(localDay(nextPeriodStart(new Date('2026-10-15T12:00:00Z'), tz), tz)).toBe(
      '2026-11-01, 00:00',
    );
  });

  /* O fuso é o da POLÍTICA, não o do servidor: um usuário em São Paulo e um
   * em Tóquio com a mesma política veem a mesma data. */
  it('a data depende do fuso da política, não do relógio do servidor', () => {
    const sp = nextPeriodStart(new Date('2026-08-19T12:00:00Z'), 'America/Sao_Paulo');
    const tokyo = nextPeriodStart(new Date('2026-08-19T12:00:00Z'), 'Asia/Tokyo');
    expect(sp.toISOString()).not.toBe(tokyo.toISOString());
    expect(localDay(tokyo, 'Asia/Tokyo')).toBe('2026-09-01, 00:00');
  });
});
