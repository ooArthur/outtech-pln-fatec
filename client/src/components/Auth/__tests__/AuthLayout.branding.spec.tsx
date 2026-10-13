/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { BrowserRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AuthLayout from '~/components/Auth/AuthLayout';

// Mock @librechat/client — importing the real package src pulls components
// whose ~/svgs alias resolves against the app rootDir and breaks under jest.
jest.mock('@librechat/client', () => ({
  ThemeSelector: () => null,
}));

// Mock data-provider hooks used by Banner and other sub-components
jest.mock('~/data-provider', () => ({
  useGetBannerQuery: jest.fn(() => ({ data: null, isLoading: false })),
  useGetStartupConfig: jest.fn(() => ({ data: null, isFetching: false, error: null })),
}));

// Mock useLocalize — AuthLayout calls it directly
jest.mock('~/hooks', () => ({
  useLocalize: jest.fn(() => (key: string) => key),
  TranslationKeys: {},
}));

// Mock SocialLoginRender — not under test here
jest.mock('~/components/Auth/SocialLoginRender', () => {
  return function MockSocialLoginRender() {
    return null;
  };
});

function Wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient();
  return (
    <QueryClientProvider client={client}>
      <RecoilRoot>
        <BrowserRouter>{children}</BrowserRouter>
      </RecoilRoot>
    </QueryClientProvider>
  );
}

const baseProps = {
  header: <div>hdr</div>,
  isFetching: false,
  startupConfigError: null,
  pathname: '/login',
  error: null,
  children: <div>form</div>,
};

describe('AuthLayout branding', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('uses AIHub defaults when branding is undefined', () => {
    render(<AuthLayout {...baseProps} startupConfig={{ branding: undefined } as any} />, {
      wrapper: Wrapper,
    });
    expect(screen.getByRole('img')).toHaveAttribute('src', 'assets/logo-outtech.png');
  });

  it('renders cached branding immediately when startupConfig is null (FOUC prevention)', () => {
    localStorage.setItem(
      'lc_login_branding',
      JSON.stringify({ logoUrl: 'https://x/c.png', title: 'Cached Co' }),
    );
    render(<AuthLayout {...baseProps} startupConfig={null} />, { wrapper: Wrapper });
    // card logo (accessible) — the decorative cover logo is aria-hidden
    expect(screen.getByRole('img')).toHaveAttribute('src', 'https://x/c.png');
    expect(screen.getByRole('img')).toHaveAttribute('alt', 'Cached Co');
  });

  it('applies a custom logo from branding.logoUrl', () => {
    render(
      <AuthLayout
        {...baseProps}
        startupConfig={{ branding: { logoUrl: 'https://x/custom.png' } } as any}
      />,
      { wrapper: Wrapper },
    );
    expect(screen.getByRole('img')).toHaveAttribute('src', 'https://x/custom.png');
  });

  it('applies a custom logo and title from branding', () => {
    render(
      <AuthLayout
        {...baseProps}
        startupConfig={{ branding: { logoUrl: 'https://x/c.png', title: 'Acme AI' } } as any}
      />,
      { wrapper: Wrapper },
    );
    expect(screen.getByRole('img')).toHaveAttribute('src', 'https://x/c.png');
    expect(screen.getByRole('img')).toHaveAttribute('alt', 'Acme AI');
  });

  it('keeps the default AIHub decorative elements when branding is empty', () => {
    render(<AuthLayout {...baseProps} startupConfig={{ branding: {} } as any} />, {
      wrapper: Wrapper,
    });
    expect(
      screen.getByText((_, el) => el?.tagName === 'P' && el.textContent === 'OUTTECH'),
    ).toBeInTheDocument();
    expect(screen.getByText('Acesso Restrito')).toBeInTheDocument();
  });

  it('applies a gradient background when backgroundColor and backgroundGradientEnd are set', () => {
    const { container } = render(
      <AuthLayout
        {...baseProps}
        startupConfig={
          {
            branding: {
              backgroundColor: '#0f1b2d',
              backgroundGradientEnd: '#2563eb',
              backgroundGradientDirection: 'diagonal',
            },
          } as any
        }
      />,
      { wrapper: Wrapper },
    );
    const root = container.querySelector('[data-testid="brand-cover"]') as HTMLElement;
    expect(root.style.background).toBe('linear-gradient(135deg, #0f1b2d, #2563eb)');
  });

  it('applies a solid backgroundColor when set without a gradient end', () => {
    const { container } = render(
      <AuthLayout
        {...baseProps}
        startupConfig={{ branding: { backgroundColor: '#0f1b2d' } } as any}
      />,
      { wrapper: Wrapper },
    );
    const root = container.querySelector('[data-testid="brand-cover"]') as HTMLElement;
    expect(root.style.background).toContain('rgb(15, 27, 45)');
  });

  it('uses ONLY the background image (left/cover, no gradient) when backgroundImageUrl is set', () => {
    const { container } = render(
      <AuthLayout
        {...baseProps}
        startupConfig={
          {
            branding: {
              backgroundColor: '#0f1b2d',
              backgroundImageUrl: '/api/branding/asset/bg123',
            },
          } as any
        }
      />,
      { wrapper: Wrapper },
    );
    const root = container.querySelector('[data-testid="brand-cover"]') as HTMLElement;
    expect(root.style.backgroundImage).toBe('url("/api/branding/asset/bg123")');
    expect(root.style.backgroundSize).toBe('cover');
    expect(root.style.backgroundPosition).toBe('left center');
    // image owns the cover: no solid/gradient color layered underneath
    expect(root.style.backgroundColor).toBe('');
  });

  it('ignores unsafe backgroundImageUrl values', () => {
    const { container } = render(
      <AuthLayout
        {...baseProps}
        startupConfig={
          { branding: { backgroundColor: '#0f1b2d', backgroundImageUrl: 'javascript:x' } } as any
        }
      />,
      { wrapper: Wrapper },
    );
    const root = container.querySelector('[data-testid="brand-cover"]') as HTMLElement;
    expect(root.style.backgroundImage).toBe('');
  });

  it('hides the hardcoded AIHub decorative elements when custom branding is set', () => {
    render(<AuthLayout {...baseProps} startupConfig={{ branding: { title: 'Acme' } } as any} />, {
      wrapper: Wrapper,
    });
    expect(
      screen.queryByText((_, el) => el?.tagName === 'P' && el.textContent === 'OUTTECH'),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Plataforma Corporativa')).not.toBeInTheDocument();
    expect(screen.queryByText('Acesso Restrito')).not.toBeInTheDocument();
    expect(screen.queryByText(/uso interno/)).not.toBeInTheDocument();
    expect(screen.getByRole('img')).toHaveAttribute('alt', 'Acme');
  });
});

/**
 * A logo da capa é posicionada de forma absoluta com altura fixa, e o bloco de
 * texto é centrado verticalmente E deslocado para baixo. Em telas baixas
 * (notebook de 768px, janela não maximizada, projetor) as duas faixas se
 * sobrepõem e a logo "quebra" por cima do título.
 *
 * A altura precisa ceder com a viewport em vez de ser fixa.
 */
describe('AuthLayout — capa em telas baixas', () => {
  const comCapa = {
    branding: { backgroundColor: '#0f1b2d', loginLogoUrl: '/api/branding/asset/strip' },
  } as never;

  it('limita a altura da logo pela altura da viewport', () => {
    const { container } = render(<AuthLayout {...baseProps} startupConfig={comCapa} />, {
      wrapper: Wrapper,
    });

    const cover = container.querySelector('[data-testid="brand-cover"]') as HTMLElement;
    const logo = cover.querySelector('img') as HTMLImageElement;

    expect(logo.className).toMatch(/h-\[min\(/);
    expect(logo.className).toContain('vh');
    expect(logo.className).not.toMatch(/\bh-72\b/);
  });

  /**
   * O deslocamento empurra o texto para BAIXO — é ele que afasta o texto da
   * logo. Encolhê-lo em tela baixa piora a sobreposição, então ele fica fixo e
   * só o teto da logo cede. Medido: com o deslocamento intacto, 32vh mantém
   * folga de 600 a 768px de altura.
   */
  it('mantém o deslocamento do texto fixo, para não aproximá-lo da logo', () => {
    const { container } = render(<AuthLayout {...baseProps} startupConfig={comCapa} />, {
      wrapper: Wrapper,
    });

    const cover = container.querySelector('[data-testid="brand-cover"]') as HTMLElement;
    const copy = cover.querySelector('.my-auto') as HTMLElement;

    expect(copy.className).toMatch(/\btranslate-y-16\b/);
    expect(copy.className).not.toContain('vh');
  });
});
