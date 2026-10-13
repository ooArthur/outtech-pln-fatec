import { evaluateSpendAlerts } from './spendAlerts';

describe('evaluateSpendAlerts (D10)', () => {
  it('alerta quem gastou mais da metade do teto mensal em 24 h', () => {
    expect(evaluateSpendAlerts([{ user: 'u1', spendUsd: 2.01, periodLimitUsd: 4 }])).toEqual([
      { user: 'u1', spendUsd: 2.01, periodLimitUsd: 4, rule: 'cap_share' },
    ]);
  });

  it('metade exata ainda não é alerta', () => {
    expect(evaluateSpendAlerts([{ user: 'u1', spendUsd: 2, periodLimitUsd: 4 }])).toEqual([]);
  });

  it('acima de US$ 10 em 24 h alerta mesmo quem é ilimitado', () => {
    expect(
      evaluateSpendAlerts([
        { user: 'u1', spendUsd: 10.5, unlimited: true, periodLimitUsd: 4 },
        { user: 'u2', spendUsd: 9.99, unlimited: true },
      ]),
    ).toEqual([{ user: 'u1', spendUsd: 10.5, rule: 'absolute' }]);
  });

  it('teto zero não transforma centavo em alerta; a regra absoluta continua', () => {
    expect(
      evaluateSpendAlerts([
        { user: 'u1', spendUsd: 0.01, periodLimitUsd: 0 },
        { user: 'u2', spendUsd: 12, periodLimitUsd: 0 },
      ]),
    ).toEqual([{ user: 'u2', spendUsd: 12, rule: 'absolute' }]);
  });

  it('um alerta por usuário, com a regra do teto na frente', () => {
    expect(evaluateSpendAlerts([{ user: 'u1', spendUsd: 50, periodLimitUsd: 4 }])).toEqual([
      { user: 'u1', spendUsd: 50, periodLimitUsd: 4, rule: 'cap_share' },
    ]);
  });
});
