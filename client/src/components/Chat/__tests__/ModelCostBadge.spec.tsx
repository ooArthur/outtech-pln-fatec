import { render, screen, fireEvent } from '@testing-library/react';
import type { ModelCostInfo } from '~/hooks/useModelCostInfo';
import ModelCostBadge from '../ModelCostBadge';

jest.mock('recoil', () => ({
  useRecoilValue: jest.fn(() => 'pt-BR'),
}));

jest.mock('~/store', () => ({
  __esModule: true,
  default: { lang: 'lang-atom' },
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('@librechat/client', () => ({
  OGDialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  OGDialogTemplate: ({ title, main }: { title: string; main: React.ReactNode }) => (
    <div>
      <h2>{title}</h2>
      {main}
    </div>
  ),
}));

const base: ModelCostInfo = {
  endpoint: 'AcmeAI',
  modelId: 'tenante-claude-sonnet-5',
  tier: 'high',
  inputCostPer1MUsd: 3,
  outputCostPer1MUsd: 15,
};

/** `Intl` separa moeda e valor com espaço não-quebrável. */
const nbsp = (value: string) => value.replace(/\u00a0/g, ' ');

const openDetails = () => fireEvent.click(screen.getByText('com_ui_model_cost_details'));

describe('ModelCostBadge', () => {
  it('mostra só a faixa e o botão na tela inicial, sem o preço', () => {
    render(<ModelCostBadge info={base} />);

    expect(screen.getByText('com_ui_model_cost_tier_high')).toBeInTheDocument();
    expect(screen.getByText('com_ui_model_cost_details')).toBeInTheDocument();
    /** O número por 1M só aparece no modal — é isso que a simplificação pede. */
    expect(screen.queryByText(/US\$/)).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each([
    ['high', 'com_ui_model_cost_tier_high'],
    ['medium', 'com_ui_model_cost_tier_medium'],
    ['low', 'com_ui_model_cost_tier_low'],
  ] as const)('usa a mensagem da faixa %s', (tier, key) => {
    render(<ModelCostBadge info={{ ...base, tier }} />);

    expect(screen.getByText(key)).toBeInTheDocument();
  });

  it('revela o preço por 1M de tokens só depois de abrir os detalhes', () => {
    render(<ModelCostBadge info={base} />);

    openDetails();

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('tenante-claude-sonnet-5')).toBeInTheDocument();
    expect(nbsp(screen.getByText(/3,00/).textContent ?? '')).toBe('US$ 3,00');
    expect(nbsp(screen.getByText(/15,00/).textContent ?? '')).toBe('US$ 15,00');
  });

  it('mostra a orientação cadastrada pelo admin no modal', () => {
    render(<ModelCostBadge info={{ ...base, usageGuidance: 'Bom para análise longa.' }} />);

    openDetails();

    expect(screen.getByText('Bom para análise longa.')).toBeInTheDocument();
  });

  it('sem faixa, ainda oferece os detalhes — mas não inventa semáforo', () => {
    render(<ModelCostBadge info={{ ...base, tier: null }} />);

    expect(screen.queryByText('com_ui_model_cost_tier_high')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_model_cost_details')).toBeInTheDocument();

    openDetails();
    expect(screen.getByText(/3,00/)).toBeInTheDocument();
  });

  it('não renderiza nada quando não há faixa nem preço', () => {
    const { container } = render(
      <ModelCostBadge info={{ endpoint: 'AcmeAI', modelId: 'vazio', tier: null }} />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it('mostra só o preço que existe quando um dos dois falta', () => {
    render(<ModelCostBadge info={{ ...base, outputCostPer1MUsd: undefined }} />);

    openDetails();

    expect(screen.getByText('com_ui_model_cost_input_label')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_model_cost_output_label')).not.toBeInTheDocument();
  });
});

/**
 * Medido ao vivo em 2026-09-13: a LiteLLM conhece 81 dos 96 modelos da TNA e informa
 * provedor, contexto e capacidade sem cadastro. É informação factual — não precisa ser
 * gerada por LLM, e por isso não corre risco de alucinação.
 */
describe('ModelCostBadge — fatos vindos do gateway', () => {
  const comFatos: ModelCostInfo = {
    ...base,
    priceSource: 'litellm',
    provider: 'bedrock',
    maxInputTokens: 1000000,
    supportsVision: true,
    supportsFunctionCalling: false,
  };

  it('mostra provedor, contexto e capacidades no modal', () => {
    render(<ModelCostBadge info={comFatos} />);

    openDetails();

    expect(screen.getByText('bedrock')).toBeInTheDocument();
    expect(screen.getByText('1.000.000')).toBeInTheDocument();
    expect(screen.getByText('com_ui_model_cost_vision')).toBeInTheDocument();
    expect(screen.getByText('com_ui_model_cost_tools')).toBeInTheDocument();
  });

  it('diz que o preço veio do gateway quando não houve cadastro manual', () => {
    render(<ModelCostBadge info={comFatos} />);

    openDetails();

    expect(screen.getByText('com_ui_model_cost_note_litellm')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_model_cost_note_manual')).not.toBeInTheDocument();
  });

  it('diz que o preço é do administrador quando foi cadastrado à mão', () => {
    render(<ModelCostBadge info={{ ...comFatos, priceSource: 'manual' }} />);

    openDetails();

    expect(screen.getByText('com_ui_model_cost_note_manual')).toBeInTheDocument();
  });

  it('não inventa bloco de fatos quando o gateway não informou nada', () => {
    render(<ModelCostBadge info={base} />);

    openDetails();

    expect(screen.queryByText('com_ui_model_cost_provider')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_model_cost_context')).not.toBeInTheDocument();
  });
});
