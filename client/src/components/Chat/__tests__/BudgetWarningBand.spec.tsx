import { render, screen, fireEvent } from '@testing-library/react';
import type { TBudgetState } from 'librechat-data-provider';
import ptBR from '~/locales/pt-BR/translation.json';
import BudgetWarningBand, { BUDGET_WARN_DISMISS_KEY } from '../BudgetWarningBand';

const localize = (key: string, values?: Record<string, unknown>) => {
  const template = (ptBR as Record<string, string>)[key];
  if (!template) {
    return key;
  }
  return template.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(values?.[name] ?? ''));
};

let mockBudget: TBudgetState | undefined;
let mockCostTracking: { currency: string; usdRate: number } | undefined;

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
  useGetUserBalance: () => ({ data: { tokenCredits: 0, budget: mockBudget } }),
}));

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
  localStorage.clear();
  mockBudget = undefined;
  mockCostTracking = undefined;
});

describe('Faixa de aviso de orçamento', () => {
  it('aparece ao cruzar o limiar, com percentual e os dois valores', () => {
    mockBudget = budget();
    render(<BudgetWarningBand />);
    expect(screen.getByTestId('budget-warning-band')).toBeInTheDocument();
    expect(
      screen.getByText(
        /Você já utilizou 82% do seu orçamento mensal \(US\$ ?20,50 de US\$ ?25,00\)/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Quando o limite for atingido, o envio de mensagens será pausado automaticamente/,
      ),
    ).toBeInTheDocument();
  });

  /**
   * O `80` do texto aprovado é o limiar de disparo, que é configurável — e o
   * número que a pessoa precisa ler é o CONSUMO dela. Alguém em 92% não pode
   * ver "80%".
   */
  it('mostra o consumo real, não o limiar que disparou a faixa', () => {
    mockBudget = budget({ usedUsd: 23, warnThresholdPct: 80 });
    render(<BudgetWarningBand />);
    expect(screen.getByText(/Você já utilizou 92% do seu orçamento mensal/)).toBeInTheDocument();
    expect(screen.queryByText(/utilizou 80%/)).not.toBeInTheDocument();
  });

  it('respeita um limiar configurado diferente do padrão', () => {
    mockBudget = budget({ usedUsd: 15, warnThresholdPct: 50 });
    render(<BudgetWarningBand />);
    expect(screen.getByText(/Você já utilizou 60% do seu orçamento mensal/)).toBeInTheDocument();
  });

  /* Os `$X,XX` / `$Y,YY` do texto aprovado são ilustrativos. */
  it('interpola os valores reais, nunca os placeholders do texto aprovado', () => {
    mockBudget = budget();
    render(<BudgetWarningBand />);
    const text = document.body.textContent ?? '';
    expect(text).toContain('20,50');
    expect(text).toContain('25,00');
    expect(text).not.toMatch(/X,XX/);
    expect(text).not.toMatch(/Y,YY/);
    expect(text).not.toMatch(/\{\{\d\}\}/);
  });

  /* Mesmo arredondamento honesto da mensagem de bloqueio: quem está em 99,6%
   * ainda pode mandar mensagem e não pode ler "100%". */
  it('não arredonda para cima até 100% quem ainda não chegou lá', () => {
    mockBudget = budget({ usedUsd: 24.9 });
    render(<BudgetWarningBand />);
    expect(screen.getByText(/99,6%/)).toBeInTheDocument();
    expect(screen.queryByText(/100%/)).not.toBeInTheDocument();
  });

  it('mostra 100% para quem consumiu o teto inteiro', () => {
    mockBudget = budget({ usedUsd: 25 });
    render(<BudgetWarningBand />);
    expect(screen.getByText(/100%/)).toBeInTheDocument();
  });

  it('não aparece abaixo do limiar', () => {
    mockBudget = budget({ usedUsd: 10 });
    render(<BudgetWarningBand />);
    expect(screen.queryByTestId('budget-warning-band')).not.toBeInTheDocument();
  });

  /**
   * Sem orçamento a pessoa é ILIMITADA. Se `null` fosse lido como `0`, o
   * percentual viraria 100% e todo mundo sem política receberia um aviso de
   * que está estourando um limite que não existe.
   */
  it('nunca aparece para quem não tem teto (null = ilimitado)', () => {
    mockBudget = { budgetMode: false, limitUsd: null, usedUsd: null, source: 'none' };
    render(<BudgetWarningBand />);
    expect(screen.queryByTestId('budget-warning-band')).not.toBeInTheDocument();
  });

  /* Quem não tem teto GASTA — e gasta bastante. Se o `null` for lido como 0,
   * o percentual vira Infinity e essa pessoa passa a receber um aviso de que
   * estourou um limite que ela não tem. */
  it('teto null com gasto real não vira aviso de 100%', () => {
    mockBudget = {
      budgetMode: false,
      limitUsd: null,
      usedUsd: 12.34,
      warnThresholdPct: 80,
      source: 'none',
    };
    render(<BudgetWarningBand />);
    expect(screen.queryByTestId('budget-warning-band')).not.toBeInTheDocument();
  });

  it('não aparece sem bloco de orçamento na resposta', () => {
    mockBudget = undefined;
    render(<BudgetWarningBand />);
    expect(screen.queryByTestId('budget-warning-band')).not.toBeInTheDocument();
  });

  /**
   * Teto zero é bloqueio, não "chegando perto". Quem fala com essa pessoa é a
   * mensagem de bloqueio; a faixa diria "0% (US$ 0,00 de US$ 0,00)".
   */
  it('não aparece com teto zero — quem explica esse caso é o bloqueio', () => {
    mockBudget = budget({ limitUsd: 0, usedUsd: 0 });
    render(<BudgetWarningBand />);
    expect(screen.queryByTestId('budget-warning-band')).not.toBeInTheDocument();
  });

  it('converte para a moeda do deploy com a taxa do servidor', () => {
    mockBudget = budget();
    mockCostTracking = { currency: 'BRL', usdRate: 5.18 };
    render(<BudgetWarningBand />);
    expect(screen.getByText(/R\$ ?106,19 de R\$ ?129,50/)).toBeInTheDocument();
    expect(screen.queryByText(/R\$ ?20,50/)).not.toBeInTheDocument();
  });

  describe('dispensa', () => {
    it('some ao ser dispensada e não volta na mesma faixa de consumo', () => {
      mockBudget = budget();
      const { unmount } = render(<BudgetWarningBand />);
      fireEvent.click(screen.getByRole('button'));
      expect(screen.queryByTestId('budget-warning-band')).not.toBeInTheDocument();

      /* Nova montagem = nova mensagem enviada. A faixa não pode voltar. */
      unmount();
      mockBudget = budget({ usedUsd: 21.5 });
      render(<BudgetWarningBand />);
      expect(screen.queryByTestId('budget-warning-band')).not.toBeInTheDocument();
    });

    it('volta ao cruzar a faixa seguinte (90%), porque a situação mudou', () => {
      mockBudget = budget();
      const { unmount } = render(<BudgetWarningBand />);
      fireEvent.click(screen.getByRole('button'));
      unmount();

      mockBudget = budget({ usedUsd: 23 });
      render(<BudgetWarningBand />);
      expect(screen.getByTestId('budget-warning-band')).toBeInTheDocument();
      expect(screen.getByText(/92%/)).toBeInTheDocument();
    });

    /* A chave carrega a data de renovação: o rollover mensal limpa a dispensa
     * sozinho, sem job e sem prazo de validade. */
    it('volta no período seguinte mesmo na mesma faixa', () => {
      localStorage.setItem(
        BUDGET_WARN_DISMISS_KEY,
        JSON.stringify({ period: '2026-08-01T03:00:00.000Z', bucket: 80 }),
      );
      mockBudget = budget();
      render(<BudgetWarningBand />);
      expect(screen.getByTestId('budget-warning-band')).toBeInTheDocument();
    });

    it('ignora registro corrompido no localStorage', () => {
      localStorage.setItem(BUDGET_WARN_DISMISS_KEY, 'não é json');
      mockBudget = budget();
      render(<BudgetWarningBand />);
      expect(screen.getByTestId('budget-warning-band')).toBeInTheDocument();
    });
  });
});
