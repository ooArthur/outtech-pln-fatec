import { render, screen } from '@testing-library/react';
import type { TModelSpec } from 'librechat-data-provider';
import SpecIcon from '../SpecIcon';

/**
 * O GroupIcon já infere a logo do provedor pelo nome do modelo; o SpecIcon não
 * fazia isso. Resultado: endpoint custom (Bedrock, LiteLLM e outros proxies)
 * caía sempre no ícone genérico, porque o provedor real só aparece no nome do
 * modelo — e é justamente nesses proxies que as specs são usadas.
 */
jest.mock('~/hooks/Endpoint/modelIcons', () => ({
  detectModelIcon: (...values: Array<string | null | undefined>) =>
    /claude/i.test(values.filter(Boolean).join(' ')) ? { type: 'component', name: 'Claude' } : null,
  ModelProviderIcon: ({ match }: { match: { name: string } }) => (
    <span data-testid="provider-icon">{match.name}</span>
  ),
}));

jest.mock('~/components/Endpoints/URLIcon', () => ({
  URLIcon: ({ iconURL }: { iconURL: string }) => <span data-testid="icone-url">{iconURL}</span>,
}));

const spec = (over: Partial<TModelSpec> = {}): TModelSpec =>
  ({
    name: 'claude-sonnet-5',
    label: 'Claude Sonnet 5',
    preset: { endpoint: 'Acme', model: 'tenante-claude-sonnet-5' },
    ...over,
  }) as TModelSpec;

describe('SpecIcon', () => {
  it('infere a logo do provedor pelo nome do modelo quando não há iconURL', () => {
    render(<SpecIcon currentSpec={spec()} endpointsConfig={{}} />);

    expect(screen.getByTestId('provider-icon')).toHaveTextContent('Claude');
  });

  it('respeita um provedor nomeado no ícone da spec', () => {
    render(<SpecIcon currentSpec={spec({ iconURL: 'anthropic' })} endpointsConfig={{}} />);

    expect(screen.getByRole('img', { name: 'Anthropic' })).toBeInTheDocument();
    expect(screen.queryByTestId('provider-icon')).not.toBeInTheDocument();
  });

  it('respeita uma URL de imagem', () => {
    render(
      <SpecIcon currentSpec={spec({ iconURL: 'https://exemplo/x.png' })} endpointsConfig={{}} />,
    );

    expect(screen.getByTestId('icone-url')).toHaveTextContent('https://exemplo/x.png');
  });

  /* O provedor do endpoint (nativo, ou resolvido pelo servidor) vale antes da inferência,
   * como a chave do mapa de ícones valia no v0.8.7. */
  it('respeita o provedor do endpoint nativo', () => {
    render(
      <SpecIcon
        currentSpec={spec({
          preset: { endpoint: 'bedrock', model: 'anthropic.claude-sonnet-5' },
        })}
        endpointsConfig={{}}
      />,
    );

    expect(screen.getByRole('img', { name: 'AWS Bedrock' })).toBeInTheDocument();
    expect(screen.queryByTestId('provider-icon')).not.toBeInTheDocument();
  });

  it('cai no genérico quando o provedor não é reconhecível', () => {
    render(
      <SpecIcon
        currentSpec={spec({
          name: 'x',
          label: 'Modelo X',
          preset: { endpoint: 'Acme', model: 'x' },
        })}
        endpointsConfig={{}}
      />,
    );

    expect(screen.getByRole('img', { name: 'Custom' })).toBeInTheDocument();
  });
});
