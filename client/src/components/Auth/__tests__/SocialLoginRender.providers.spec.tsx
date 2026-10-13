// test/layout-test-utils transitively imports src/utils/pdf.ts -> jspdf, which
// requires `TextEncoder`/`TextDecoder` globals that jsdom's default test
// environment does not provide. Pre-existing test-infra gap (see
// ExportModal.pdf.test.tsx); mock the pdf util so this spec doesn't load jspdf.
jest.mock('~/utils/pdf', () => ({}));

// SourceHovercard calls cn() at module scope, which breaks under jest via a
// circular import chain (Markdown → Citation → SourceHovercard). Mock the whole
// module; Citation pulls all three named exports.
jest.mock('~/components/Web/SourceHovercard', () => ({
  __esModule: true,
  default: () => null,
  SourceHovercard: () => null,
  FaviconImage: () => null,
  getCleanDomain: () => '',
}));

// Importing the real @librechat/client pulls components whose ~/svgs alias
// resolves against the app rootDir and breaks under jest.
jest.mock('@librechat/client', () => ({
  GoogleIcon: () => null,
  FacebookIcon: () => null,
  OpenIDIcon: () => null,
  GithubIcon: () => null,
  DiscordIcon: () => null,
  AppleIcon: () => null,
  SamlIcon: () => null,
}));

import { render } from 'test/layout-test-utils';
import { screen } from '@testing-library/react';
import type { TStartupConfig } from 'librechat-data-provider';
import SocialLoginRender from '../SocialLoginRender';

const baseConfig = {
  serverDomain: 'https://chat.example.com',
  socialLoginEnabled: true,
  emailLoginEnabled: false,
  socialLogins: ['openid'],
  openidLoginEnabled: false,
  openidProviders: [
    { id: 'tnb', label: 'Entrar — TNB' },
    { id: 'tenante', label: 'Entrar — Tenante', imageUrl: 'https://img/l.png' },
  ],
} as unknown as TStartupConfig;

describe('SocialLoginRender — multiple OpenID providers', () => {
  it('renders one button per provider when HRD is disabled', () => {
    render(<SocialLoginRender startupConfig={baseConfig} />);
    expect(screen.getByTestId('openid-tnb')).toBeInTheDocument();
    expect(screen.getByTestId('openid-tenante')).toBeInTheDocument();
    expect(screen.queryByTestId('microsoft-hrd')).not.toBeInTheDocument();
  });

  it('renders a parameterized button when exactly one provider exists', () => {
    render(
      <SocialLoginRender
        startupConfig={
          {
            ...baseConfig,
            openidProviders: [{ id: 'tnb', label: 'Entrar — TNB' }],
          } as unknown as TStartupConfig
        }
      />,
    );
    expect(screen.getByTestId('openid-tnb')).toHaveAttribute(
      'href',
      'https://chat.example.com/oauth/openid/tnb',
    );
    expect(screen.getByText('Entrar — TNB')).toBeInTheDocument();
  });

  it('renders the Microsoft HRD button instead when openidHrdEnabled is true', () => {
    render(
      <SocialLoginRender
        startupConfig={{ ...baseConfig, openidHrdEnabled: true } as unknown as TStartupConfig}
      />,
    );
    expect(screen.getByTestId('microsoft-hrd')).toBeInTheDocument();
    expect(screen.queryByTestId('openid-tnb')).not.toBeInTheDocument();
  });

  it('falls back to the legacy single button when no provider list exists', () => {
    render(
      <SocialLoginRender
        startupConfig={
          {
            ...baseConfig,
            openidProviders: undefined,
            openidLoginEnabled: true,
            openidLabel: 'Continue with SSO',
          } as unknown as TStartupConfig
        }
      />,
    );
    expect(screen.getByTestId('openid')).toHaveAttribute(
      'href',
      'https://chat.example.com/oauth/openid',
    );
  });
});

describe('SocialLoginRender — multiple SAML providers', () => {
  it('renders one button per saml provider with parameterized oauth path', () => {
    const samlConfig = {
      serverDomain: 'https://chat.example.com',
      socialLoginEnabled: true,
      emailLoginEnabled: false,
      socialLogins: ['saml'],
      samlLoginEnabled: false,
      samlProviders: [
        { id: 'acme', label: 'Entrar Acme' },
        { id: 'beta', label: 'Entrar — Beta', imageUrl: 'https://x/logo.png' },
      ],
    } as unknown as TStartupConfig;

    render(<SocialLoginRender startupConfig={samlConfig} />);
    const acme = screen.getByTestId('saml-acme');
    const beta = screen.getByTestId('saml-beta');
    expect(acme).toHaveAttribute('href', 'https://chat.example.com/oauth/saml/acme');
    expect(beta).toHaveAttribute('href', 'https://chat.example.com/oauth/saml/beta');
    expect(screen.getByText('Entrar Acme')).toBeInTheDocument();
    expect(screen.getByText('Entrar — Beta')).toBeInTheDocument();
  });

  it('falls back to the single saml button when no provider list', () => {
    const legacySamlConfig = {
      serverDomain: 'https://chat.example.com',
      socialLoginEnabled: true,
      emailLoginEnabled: false,
      socialLogins: ['saml'],
      samlLoginEnabled: true,
      samlLabel: 'SSO Corp',
    } as unknown as TStartupConfig;

    render(<SocialLoginRender startupConfig={legacySamlConfig} />);
    expect(screen.getByTestId('saml')).toHaveAttribute(
      'href',
      'https://chat.example.com/oauth/saml',
    );
    expect(screen.getByText('SSO Corp')).toBeInTheDocument();
  });

  it('renders saml and openid provider buttons together', () => {
    const mixedConfig = {
      serverDomain: 'https://chat.example.com',
      socialLoginEnabled: true,
      emailLoginEnabled: false,
      socialLogins: ['openid', 'saml'],
      openidLoginEnabled: false,
      samlLoginEnabled: false,
      openidProviders: [{ id: 'oid1', label: 'AD 1' }],
      samlProviders: [
        { id: 'acme', label: 'Entrar Acme' },
        { id: 'beta', label: 'Entrar — Beta' },
      ],
    } as unknown as TStartupConfig;

    render(<SocialLoginRender startupConfig={mixedConfig} />);
    expect(screen.getByTestId('openid-oid1')).toBeInTheDocument();
    expect(screen.getByTestId('saml-acme')).toBeInTheDocument();
    expect(screen.getByTestId('saml-beta')).toBeInTheDocument();
  });
});
