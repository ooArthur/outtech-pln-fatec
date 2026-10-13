import { render, renderHook, screen } from '@testing-library/react';
import Footer, { useConfiguredFooter } from '~/components/Chat/Footer';
import { useGetStartupConfig } from '~/data-provider';

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: jest.fn(() => ({ data: { customFooter: 'AiHub - AI' } })),
}));
jest.mock('~/hooks', () => ({
  useLocalize: jest.fn(() => (key: string) => key),
}));
jest.mock('~/components/Branding/BrandLogo', () => ({
  __esModule: true,
  default: (props: { variant?: string }) => (
    <div data-testid="brand-logo" data-variant={props.variant ?? 'full'} />
  ),
}));

const mockUseGetStartupConfig = useGetStartupConfig as jest.Mock;

describe('Footer branding', () => {
  it('renders the brand icon logo', () => {
    render(<Footer />);
    const logo = screen.getByTestId('brand-logo');
    expect(logo).toBeInTheDocument();
    expect(logo).toHaveAttribute('data-variant', 'icon');
  });

  it('prefers the company footer text over the custom footer', () => {
    render(
      <Footer
        startupConfig={{ customFooter: 'Rodapé da instalação', branding: { footerText: 'Empresa X' } }}
      />,
    );
    expect(screen.getByText('Empresa X')).toBeInTheDocument();
    expect(screen.queryByText('Rodapé da instalação')).not.toBeInTheDocument();
  });

  it('falls back to the custom footer when the company footer text is blank', () => {
    render(
      <Footer
        startupConfig={{ customFooter: 'Rodapé da instalação', branding: { footerText: '   ' } }}
      />,
    );
    expect(screen.getByText('Rodapé da instalação')).toBeInTheDocument();
  });

  /** Na conversa (`configuredOnly`) o rodapé da empresa é conteúdo configurado: fica, com a logo. */
  it('keeps the company footer text and the logo in a conversation', () => {
    render(<Footer configuredOnly startupConfig={{ branding: { footerText: 'Empresa X' } }} />);
    expect(screen.getByText('Empresa X')).toBeInTheDocument();
    expect(screen.getByTestId('brand-logo')).toBeInTheDocument();
  });

  /** Sem nada configurado, a conversa não ganha barra (nem a logo sozinha). */
  it('renders nothing in a conversation without configured content', () => {
    const { container } = render(<Footer configuredOnly startupConfig={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('useConfiguredFooter', () => {
  it('counts the company footer text as configured content', () => {
    mockUseGetStartupConfig.mockReturnValueOnce({
      data: { branding: { footerText: 'Empresa X' } },
      isSuccess: true,
    });
    const { result } = renderHook(() => useConfiguredFooter());
    expect(result.current).toBe(true);
  });

  it('ignores a blank company footer text', () => {
    mockUseGetStartupConfig.mockReturnValueOnce({
      data: { branding: { footerText: '  ' } },
      isSuccess: true,
    });
    const { result } = renderHook(() => useConfiguredFooter());
    expect(result.current).toBe(false);
  });
});
