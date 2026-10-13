import { resolveBudget, usdToTokenCredits, USD_TO_TOKEN_CREDITS } from './resolve';
import type { BudgetPolicyLike } from './resolve';

const p = (over: Partial<BudgetPolicyLike> & { monthlyLimitUsd: number }): BudgetPolicyLike => ({
  scope: 'global',
  warnThresholdPct: 80,
  timezone: 'America/Sao_Paulo',
  enabled: true,
  ...over,
});

describe('resolveBudget', () => {
  it('a política do usuário vence a da empresa e a global', () => {
    const r = resolveBudget({
      user: p({ scope: 'user', monthlyLimitUsd: 10 }),
      tenant: p({ scope: 'tenant', monthlyLimitUsd: 50 }),
      global: p({ monthlyLimitUsd: 25 }),
    });
    expect(r).toEqual({
      limitUsd: 10,
      unlimited: false,
      warnThresholdPct: 80,
      timezone: 'America/Sao_Paulo',
      source: 'user',
    });
  });

  it('a da empresa vence a global quando não há a do usuário', () => {
    const r = resolveBudget({
      tenant: p({ scope: 'tenant', monthlyLimitUsd: 50 }),
      global: p({ monthlyLimitUsd: 25 }),
    });
    expect(r.limitUsd).toBe(50);
    expect(r.source).toBe('tenant');
  });

  it('cai na global quando é a única', () => {
    const r = resolveBudget({ global: p({ monthlyLimitUsd: 25 }) });
    expect(r.limitUsd).toBe(25);
    expect(r.source).toBe('global');
  });

  /* Nível de GRUPO entre usuário e empresa. */
  it('a política do usuário vence a do grupo', () => {
    const r = resolveBudget({
      user: p({ scope: 'user', monthlyLimitUsd: 10 }),
      group: p({ scope: 'group', monthlyLimitUsd: 40 }),
      tenant: p({ scope: 'tenant', monthlyLimitUsd: 50 }),
    });
    expect(r.limitUsd).toBe(10);
    expect(r.source).toBe('user');
  });

  it('o grupo vence a empresa e a global quando não há a do usuário', () => {
    const r = resolveBudget({
      group: p({ scope: 'group', monthlyLimitUsd: 40 }),
      tenant: p({ scope: 'tenant', monthlyLimitUsd: 50 }),
      global: p({ monthlyLimitUsd: 25 }),
    });
    expect(r.limitUsd).toBe(40);
    expect(r.source).toBe('group');
  });

  it('grupo unlimited resolve como ilimitado explícito', () => {
    const r = resolveBudget({
      group: p({ scope: 'group', monthlyLimitUsd: 0, unlimited: true }),
      tenant: p({ scope: 'tenant', monthlyLimitUsd: 50 }),
    });
    expect(r.limitUsd).toBeNull();
    expect(r.unlimited).toBe(true);
    expect(r.source).toBe('group');
  });

  it('grupo desabilitado cai para a empresa', () => {
    const r = resolveBudget({
      group: p({ scope: 'group', monthlyLimitUsd: 40, enabled: false }),
      tenant: p({ scope: 'tenant', monthlyLimitUsd: 50 }),
    });
    expect(r.limitUsd).toBe(50);
    expect(r.source).toBe('tenant');
  });

  /* Falha FECHADA (invertido de propósito): ausência de política é teto EFETIVO
   * 0 (bloqueado), nunca ilimitado. O padrão do produto é "todo mundo começa
   * bloqueado até receber teto ou liberação explícita". */
  it('devolve teto 0 (bloqueado, fail-closed) quando não há política nenhuma', () => {
    const r = resolveBudget({});
    expect(r.limitUsd).toBe(0);
    expect(r.unlimited).toBe(false);
    expect(r.source).toBe('none');
  });

  /* Uma política desabilitada é como se não existisse — mas não anula os níveis
   * abaixo, senão desligar a global desligaria o teto de todo mundo. */
  it('ignora política desabilitada e cai para o próximo nível', () => {
    const r = resolveBudget({
      user: p({ scope: 'user', monthlyLimitUsd: 10, enabled: false }),
      global: p({ monthlyLimitUsd: 25 }),
    });
    expect(r.limitUsd).toBe(25);
    expect(r.source).toBe('global');
  });

  it('devolve teto 0 (bloqueado) quando todas estão desabilitadas', () => {
    const r = resolveBudget({ global: p({ monthlyLimitUsd: 25, enabled: false }) });
    expect(r.limitUsd).toBe(0);
    expect(r.unlimited).toBe(false);
    expect(r.source).toBe('none');
  });

  /* Zero é teto legítimo e NÃO pode ser confundido com "sem política". */
  it('preserva o teto zero em vez de tratá-lo como ausente', () => {
    const r = resolveBudget({ user: p({ scope: 'user', monthlyLimitUsd: 0 }) });
    expect(r.limitUsd).toBe(0);
    expect(r.source).toBe('user');
  });

  /* Liberação explícita (Opção B): unlimited vence o teto e é o ÚNICO jeito de
   * limitUsd sair null. Nunca bloqueia. */
  it('política unlimited do usuário resolve como ilimitado explícito (limitUsd null)', () => {
    const r = resolveBudget({
      user: p({ scope: 'user', monthlyLimitUsd: 0, unlimited: true }),
    });
    expect(r.limitUsd).toBeNull();
    expect(r.unlimited).toBe(true);
    expect(r.source).toBe('user');
  });

  it('unlimited do usuário vence uma global com teto numérico', () => {
    const r = resolveBudget({
      user: p({ scope: 'user', monthlyLimitUsd: 0, unlimited: true }),
      global: p({ monthlyLimitUsd: 25 }),
    });
    expect(r.limitUsd).toBeNull();
    expect(r.unlimited).toBe(true);
    expect(r.source).toBe('user');
  });

  it('unlimited do usuário vence uma global de teto 0 (libera apesar do piso)', () => {
    const r = resolveBudget({
      user: p({ scope: 'user', monthlyLimitUsd: 0, unlimited: true }),
      global: p({ monthlyLimitUsd: 0 }),
    });
    expect(r.limitUsd).toBeNull();
    expect(r.unlimited).toBe(true);
  });

  /* Uma política unlimited DESABILITADA não libera — cai para o próximo nível
   * (aqui, sem política => fail-closed 0). */
  it('unlimited desabilitado não libera; cai para fail-closed', () => {
    const r = resolveBudget({
      user: p({ scope: 'user', monthlyLimitUsd: 0, unlimited: true, enabled: false }),
    });
    expect(r.limitUsd).toBe(0);
    expect(r.unlimited).toBe(false);
    expect(r.source).toBe('none');
  });

  it('herda limiar e timezone da política que venceu', () => {
    const r = resolveBudget({
      tenant: p({ scope: 'tenant', monthlyLimitUsd: 50, warnThresholdPct: 90, timezone: 'UTC' }),
      global: p({ monthlyLimitUsd: 25, warnThresholdPct: 70 }),
    });
    expect(r.warnThresholdPct).toBe(90);
    expect(r.timezone).toBe('UTC');
  });
});

describe('usdToTokenCredits', () => {
  it('converte pela taxa canônica', () => {
    expect(USD_TO_TOKEN_CREDITS).toBe(1_000_000);
    expect(usdToTokenCredits(25)).toBe(25_000_000);
  });

  it('arredonda 0.5 centavos para 1 token', () => {
    expect(usdToTokenCredits(0.0000005)).toBe(1);
  });

  it('converte zero em zero', () => {
    expect(usdToTokenCredits(0)).toBe(0);
  });
});
