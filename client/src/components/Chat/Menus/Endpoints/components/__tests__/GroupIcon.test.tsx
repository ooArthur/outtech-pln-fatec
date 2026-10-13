import { fireEvent, render, screen } from '@testing-library/react';
import { EModelEndpoint } from 'librechat-data-provider';
import GroupIcon from '../GroupIcon';

describe('GroupIcon', () => {
  it('renders built-in endpoint icon keys', () => {
    render(<GroupIcon iconURL="openAI" groupName="OpenAI" />);

    expect(screen.getByRole('img', { name: 'OpenAI' })).toBeInTheDocument();
  });

  it('keeps the agents mark for an agents group icon', () => {
    const { container } = render(
      <GroupIcon iconURL={EModelEndpoint.agents} groupName="My Agents" />,
    );

    expect(screen.queryByRole('img', { name: 'Custom' })).not.toBeInTheDocument();
    expect(container.querySelector('svg')).toBeInTheDocument();
    expect(screen.getByTitle('My Agents')).toBeInTheDocument();
  });

  it('resolves known endpoint asset aliases case-insensitively', () => {
    render(<GroupIcon iconURL="OpenRouter" groupName="OpenRouter" />);

    const src = screen.getByRole('img', { name: 'OpenRouter' }).getAttribute('src');
    expect(src).toBeTruthy();
    expect(src).not.toBe('');
  });

  it('resolves known endpoint asset aliases to shipped file paths', () => {
    render(<GroupIcon iconURL="Helicone" groupName="Helicone" />);

    expect(screen.getByRole('img', { name: 'Helicone' })).toHaveAttribute('alt', 'Helicone');
  });

  it('renders known endpoint aliases backed by components', () => {
    render(<GroupIcon iconURL="Moonshot" groupName="Moonshot" />);

    expect(screen.getByRole('img', { name: 'Moonshot' })).toBeInTheDocument();
  });

  it('renders configured image URLs directly', () => {
    render(<GroupIcon iconURL="/assets/openrouter.png" groupName="OpenRouter" />);

    expect(screen.getByRole('img', { name: 'OpenRouter' })).toHaveAttribute(
      'src',
      '/assets/openrouter.png',
    );
  });

  /* AI Hub (decisão 4): sem provedor no registro, o logo vem do nome do grupo. Quando o
   * ícone nomeia um provedor (Moonshot, OpenRouter...), vale o registro do upstream, que
   * tem a mesma arte que a nossa detecção dava. */
  it('infers the provider logo from the group name when the registry knows no provider', () => {
    render(<GroupIcon iconURL="LiteLLM" groupName="Llama 3" />);

    expect(screen.getByRole('img', { name: 'Meta Icon' })).toHaveAttribute(
      'src',
      'assets/meta.svg',
    );
  });

  it('falls back to the name-detected logo when the group image fails to load', () => {
    render(<GroupIcon iconURL="https://cdn.example.com/broken.png" groupName="DeepSeek" />);

    fireEvent.error(screen.getByRole('img', { name: 'DeepSeek' }));

    expect(screen.getByRole('img', { name: 'DeepSeek Icon' })).toHaveAttribute(
      'src',
      'assets/deepseek.svg',
    );
  });

  it('keeps the generic mark when neither the registry nor the name identify the provider', () => {
    render(<GroupIcon iconURL="LiteLLM" groupName="Modelos internos" />);

    expect(screen.getByRole('img', { name: 'Custom' })).toBeInTheDocument();
  });
});
