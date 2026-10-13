/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { BrowserRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TStartupConfig } from 'librechat-data-provider';
import AuthLayout from '~/components/Auth/AuthLayout';

// Mock @librechat/client — importing the real package src breaks under jest
// (see AuthLayout.branding.spec.tsx). The ThemeSelector mock is detectable so
// the centered layout can assert it is NOT rendered.
jest.mock('@librechat/client', () => {
  const Icon = () => <svg />;
  return {
    ThemeSelector: () => <div data-testid="theme-selector" />,
    GoogleIcon: Icon,
    FacebookIcon: Icon,
    OpenIDIcon: Icon,
    GithubIcon: Icon,
    DiscordIcon: Icon,
    AppleIcon: Icon,
    SamlIcon: Icon,
    Alert: ({ children }: { children?: React.ReactNode }) => <div role="alert">{children}</div>,
  };
});

jest.mock('~/data-provider', () => ({
  useGetBannerQuery: jest.fn(() => ({ data: null, isLoading: false })),
  useGetStartupConfig: jest.fn(() => ({ data: null, isFetching: false, error: null })),
}));

jest.mock('~/hooks', () => ({
  useLocalize: jest.fn(() => (key: string) => key),
  TranslationKeys: {},
}));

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

/** Google-only startup config, like a tenant with ALLOW_EMAIL_LOGIN=false. */
function googleOnly(branding: Record<string, string>): TStartupConfig {
  return {
    branding,
    socialLogins: ['google'],
    googleLoginEnabled: true,
    socialLoginEnabled: true,
    emailLoginEnabled: false,
    serverDomain: 'https://chat.example.test',
  } as unknown as TStartupConfig;
}

const baseProps = {
  header: 'Bem-vindo',
  isFetching: false,
  startupConfigError: null,
  pathname: '/login',
  error: null,
  children: <div>form</div>,
};

const centered = {
  loginLayout: 'centered',
  title: 'Acme AI',
  logoUrl: '/api/branding/asset/icon',
  loginLogoUrl: '/api/branding/asset/white',
  loginWordmarkUrl: '/api/branding/asset/wordmark',
  footerText: 'Acme Footer',
  primaryColor: '#ED1B2F',
  backgroundColor: '#ED1B2F',
};

describe('AuthLayout — loginLayout ausente/inválido mantém o layout dividido', () => {
  beforeEach(() => localStorage.clear());

  it('branding customizado SEM loginLayout continua com brand-cover', () => {
    const { container } = render(
      <AuthLayout
        {...baseProps}
        startupConfig={googleOnly({ title: 'Acme', backgroundColor: '#0f1b2d' })}
      />,
      { wrapper: Wrapper },
    );
    expect(screen.getByTestId('brand-cover')).toBeInTheDocument();
    expect(container.querySelector('.brand-auth')).not.toBeNull();
    expect(screen.queryByTestId('login-centered')).not.toBeInTheDocument();
  });

  it('loginWordmarkUrl sozinho não liga o layout centralizado nem troca o logo', () => {
    render(
      <AuthLayout
        {...baseProps}
        startupConfig={googleOnly({
          logoUrl: 'https://x/c.png',
          loginWordmarkUrl: '/api/branding/asset/wordmark',
        })}
      />,
      { wrapper: Wrapper },
    );
    expect(screen.getByTestId('brand-cover')).toBeInTheDocument();
    expect(screen.getByRole('img')).toHaveAttribute('src', 'https://x/c.png');
  });

  it.each(['qualquer-coisa', 'split', 'Centered', ''])("loginLayout '%s' cai em split", (v) => {
    render(
      <AuthLayout {...baseProps} startupConfig={googleOnly({ ...centered, loginLayout: v })} />,
      { wrapper: Wrapper },
    );
    expect(screen.getByTestId('brand-cover')).toBeInTheDocument();
    expect(screen.queryByTestId('login-centered')).not.toBeInTheDocument();
  });

  it('sem branding nenhum continua no padrão AIHub', () => {
    render(<AuthLayout {...baseProps} startupConfig={googleOnly({})} />, { wrapper: Wrapper });
    expect(
      screen.getByText((_, el) => el?.tagName === 'P' && el.textContent === 'OUTTECH'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('login-centered')).not.toBeInTheDocument();
  });
});

describe("AuthLayout — loginLayout 'centered'", () => {
  beforeEach(() => localStorage.clear());

  it('renderiza logo, título, botão do Google e rodapé, sem capa nem seletor de tema', () => {
    const { container } = render(
      <AuthLayout {...baseProps} startupConfig={googleOnly(centered)} />,
      { wrapper: Wrapper },
    );

    expect(screen.getByTestId('login-centered')).toBeInTheDocument();
    expect(screen.queryByTestId('brand-cover')).not.toBeInTheDocument();
    expect(screen.queryByTestId('theme-selector')).not.toBeInTheDocument();
    expect(container.querySelector('.brand-auth')).toBeNull();
    expect(container.querySelector('.app-login')).toBeNull();

    // único logo da tela: o wordmark, com alt do título
    const imgs = screen.getAllByRole('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toHaveAttribute('src', '/api/branding/asset/wordmark');
    expect(imgs[0]).toHaveAttribute('alt', 'Acme AI');

    expect(screen.getByRole('heading', { level: 2, name: 'Bem-vindo' })).toBeInTheDocument();

    const google = screen.getByTestId('google');
    expect(google).toHaveAttribute('href', 'https://chat.example.test/oauth/google');
    expect(google).toHaveTextContent('com_auth_google_login');
    // o botão fica dentro do escopo de estilo neutro, não no da cor da marca
    expect(google.closest('.login-centered-social')).not.toBeNull();

    expect(screen.getByText('Acme Footer')).toBeInTheDocument();
    expect(screen.getByText('form')).toBeInTheDocument();
  });

  it('sem loginWordmarkUrl usa o logoUrl', () => {
    const { loginWordmarkUrl: _omit, ...semWordmark } = centered;
    render(<AuthLayout {...baseProps} startupConfig={googleOnly(semWordmark)} />, {
      wrapper: Wrapper,
    });
    expect(screen.getByTestId('login-centered')).toBeInTheDocument();
    expect(screen.getByRole('img')).toHaveAttribute('src', '/api/branding/asset/icon');
  });

  it.each(['javascript:alert(1)', 'data:image/png;base64,AAAA', '/x".png'])(
    'loginWordmarkUrl inseguro (%s) é ignorado e cai no logoUrl',
    (url) => {
      render(
        <AuthLayout
          {...baseProps}
          startupConfig={googleOnly({ ...centered, loginWordmarkUrl: url })}
        />,
        { wrapper: Wrapper },
      );
      expect(screen.getByTestId('login-centered')).toBeInTheDocument();
      expect(screen.getByRole('img')).toHaveAttribute('src', '/api/branding/asset/icon');
    },
  );

  it('branding só do cache (sem startupConfig) já renderiza o centralizado, sem flash', () => {
    localStorage.setItem('lc_login_branding', JSON.stringify(centered));
    render(<AuthLayout {...baseProps} startupConfig={null} />, { wrapper: Wrapper });
    expect(screen.getByTestId('login-centered')).toBeInTheDocument();
    expect(screen.queryByTestId('brand-cover')).not.toBeInTheDocument();
    expect(screen.getByRole('img')).toHaveAttribute('src', '/api/branding/asset/wordmark');
  });

  it('erro de login aparece acima do card', () => {
    render(
      <AuthLayout
        {...baseProps}
        error={'com_auth_error_login' as never}
        startupConfig={googleOnly(centered)}
      />,
      { wrapper: Wrapper },
    );
    expect(screen.getByTestId('login-centered')).toBeInTheDocument();
    const msg = screen.getByText('com_auth_error_login');
    const heading = screen.getByRole('heading', { level: 2 });
    // DOCUMENT_POSITION_FOLLOWING: o título vem DEPOIS da mensagem de erro
    expect(msg.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('erro de configuração esconde o título e mostra a mensagem do servidor', () => {
    render(
      <AuthLayout
        {...baseProps}
        startupConfigError={new Error('boom')}
        startupConfig={googleOnly(centered)}
      />,
      { wrapper: Wrapper },
    );
    expect(screen.getByTestId('login-centered')).toBeInTheDocument();
    expect(screen.getByText('com_auth_error_login_server')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 2 })).not.toBeInTheDocument();
  });

  it('carregando: esconde o título', () => {
    render(<AuthLayout {...baseProps} isFetching startupConfig={googleOnly(centered)} />, {
      wrapper: Wrapper,
    });
    expect(screen.getByTestId('login-centered')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 2 })).not.toBeInTheDocument();
  });
});
