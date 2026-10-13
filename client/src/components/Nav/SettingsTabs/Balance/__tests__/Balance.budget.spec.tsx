/**
 * Conta › Cobrança em modo orçamento (v0.8.7: a antiga aba Saldo virou a seção
 * `billing` do registro). O registro escolhe as entradas pelo `budgetMode` (ver
 * `Nav/Settings/__tests__/visibility.spec.ts`); aqui, o que cada uma renderiza.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import type { TBudgetState } from 'librechat-data-provider';
import ptBR from '~/locales/pt-BR/translation.json';
import { Budget, TokenCredits } from '~/components/Nav/Settings/BillingControls';

const localize = (key: string, values?: Record<string, unknown>) => {
  const template = (ptBR as Record<string, string>)[key];
  if (!template) {
    return key;
  }
  return template.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(values?.[name] ?? ''));
};

let mockBudget: TBudgetState | undefined;
let mockCostTracking: { currency: string; usdRate: number } | undefined;
let mockTokenCredits = 4_500_000;
let mockBalanceBody: unknown;

jest.mock('@librechat/client', () => ({
  Label: ({ children, ...rest }: { children: React.ReactNode }) => (
    <label {...rest}>{children}</label>
  ),
  InfoHoverCard: ({ text }: { text: string }) => <span data-testid="info" title={text} />,
  ESide: { Bottom: 'bottom' },
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => localize,
  useAuthContext: () => ({ isAuthenticated: true }),
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'pt-BR' } }),
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { balance: { enabled: true }, costTracking: mockCostTracking },
  }),
  useGetUserBalance: () => ({
    data:
      mockBalanceBody !== undefined
        ? mockBalanceBody
        : { tokenCredits: mockTokenCredits, autoRefillEnabled: false, budget: mockBudget },
  }),
}));
jest.mock('../AutoRefillSettings', () => ({ __esModule: true, default: () => null }));

const budget = (over: Partial<TBudgetState> = {}): TBudgetState => ({
  budgetMode: true,
  limitUsd: 25,
  usedUsd: 20.5,
  warnThresholdPct: 80,
  renewsAt: '2026-09-01T03:00:00.000Z',
  timezone: 'America/Sao_Paulo',
  source: 'tenant',
  ...over,
});

beforeEach(() => {
  mockBudget = undefined;
  mockCostTracking = undefined;
  mockTokenCredits = 4_500_000;
  mockBalanceBody = undefined;
});

describe('Conta › Cobrança em modo orçamento', () => {
  it('fala em dinheiro e em data de renovação, não em tokenCredits', () => {
    mockBudget = budget();
    render(<Budget />);
    expect(screen.getByText(/US\$ ?20,50 de US\$ ?25,00 utilizados este mês/)).toBeInTheDocument();
    expect(screen.getByText(/Renova em 1º de setembro/)).toBeInTheDocument();
    /* O número cru de créditos não pode sobrar no resumo. */
    expect(screen.queryByText(/4500000/)).not.toBeInTheDocument();
  });

  /**
   * O caso de 3.653 pessoas hoje. "US$ 0,00 de US$ 0,00 usados este mês" é uma
   * frase que não informa nada e ainda parece defeito.
   */
  it('orçamento zero: diz que ainda não foi configurado, não "0 de 0 utilizados"', () => {
    mockBudget = budget({ limitUsd: 0, usedUsd: 0 });
    render(<Budget />);
    expect(screen.getByTestId('budget-not-allocated')).toBeInTheDocument();
    expect(
      screen.getByText(/Seu orçamento mensal ainda não foi configurado pelo administrador/),
    ).toBeInTheDocument();
    /* Mesma voz do bloqueio no chat: "pausado", não "bloqueado". */
    expect(screen.getByText(/o envio de mensagens fica pausado/)).toBeInTheDocument();
    expect(screen.queryByText(/utilizados este mês/)).not.toBeInTheDocument();
  });

  /**
   * `null` = sem política = ilimitado: a seção mantém a renderização nativa do
   * upstream. Se `null` virasse `0`, quem não tem restrição nenhuma leria "nenhum
   * orçamento alocado".
   */
  it('sem orçamento (teto null): o resumo não aparece e os créditos nativos sim', () => {
    mockBudget = { budgetMode: false, limitUsd: null, usedUsd: null, source: 'none' };
    render(
      <>
        <Budget />
        <TokenCredits />
      </>,
    );
    expect(screen.queryByTestId('budget-summary')).not.toBeInTheDocument();
    expect(screen.queryByTestId('budget-not-allocated')).not.toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('4500000.00');
  });

  it('sem bloco de orçamento (deploy antigo): mantém a seção nativa', () => {
    render(
      <>
        <Budget />
        <TokenCredits />
      </>,
    );
    expect(screen.queryByTestId('budget-summary')).not.toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('4500000.00');
  });

  it('tolera o 204 do controller com saldo desligado (corpo vazio)', () => {
    mockBalanceBody = '';
    render(
      <>
        <Budget />
        <TokenCredits />
      </>,
    );
    expect(screen.queryByTestId('budget-summary')).not.toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('0.00');
  });

  it('converte para a moeda do deploy com a taxa do servidor', () => {
    mockBudget = budget();
    mockCostTracking = { currency: 'BRL', usdRate: 5.18 };
    render(<Budget />);
    expect(screen.getByText(/R\$ ?106,19 de R\$ ?129,50 utilizados este mês/)).toBeInTheDocument();
    expect(screen.queryByText(/R\$ ?20,50/)).not.toBeInTheDocument();
  });

  it('marca o consumo na barra de progresso', () => {
    mockBudget = budget();
    render(<Budget />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '82');
  });
});
