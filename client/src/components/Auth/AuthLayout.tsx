/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { ThemeSelector } from '@librechat/client';
import type { TStartupConfig, TBrandingConfig } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  getContrastChannels,
  resolveLoginBackground,
  resolveLoginBackgroundImage,
  resolveBrandImageUrl,
  resolveLoginLayout,
} from '~/utils/branding';
import { ErrorMessage } from '~/components/Auth/ErrorMessage';
import CenteredAuthLayout from './CenteredAuthLayout';
import SocialLoginRender from './SocialLoginRender';
import { BlinkAnimation } from './BlinkAnimation';
import { useLocalize } from '~/hooks';
import { Banner } from '../Banners';

const LOGIN_BRANDING_KEY = 'lc_login_branding';

function readCachedBranding(): TBrandingConfig {
  if (typeof window === 'undefined') {
    return {};
  }
  try {
    const raw = localStorage.getItem(LOGIN_BRANDING_KEY);
    return raw != null ? (JSON.parse(raw) as TBrandingConfig) : {};
  } catch {
    return {};
  }
}

function writeCachedBranding(branding: TBrandingConfig | undefined): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    if (branding && Object.keys(branding).length > 0) {
      localStorage.setItem(LOGIN_BRANDING_KEY, JSON.stringify(branding));
    } else {
      localStorage.removeItem(LOGIN_BRANDING_KEY);
    }
  } catch {
    /* ignore quota/serialization errors */
  }
}

// Default (non-white-label) brand stripe.
const DEFAULT_RAINBOW = 'linear-gradient(90deg, #00223c 0%, #00b0ef 50%, #e7b86c 100%)';
const NAVY = '#00223c';
const COVER_SUB = 'Sua plataforma corporativa de inteligência artificial.';

function BrandCover({
  primary,
  accent,
  titleText,
  subtitleText,
}: {
  primary: string;
  accent: string;
  titleText: string;
  subtitleText: string;
}) {
  const year = new Date().getFullYear();
  const titleLines = titleText.split('\n');
  return (
    <div
      className="relative hidden flex-col overflow-hidden border-r border-white/5 lg:flex"
      style={{ flex: '1.1', background: NAVY, padding: '64px 60px 48px' }}
    >
      <div
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(circle at 18% 22%, rgba(0, 136, 194,0.22), transparent 55%), radial-gradient(circle at 82% 78%, rgba(216, 168, 93,0.10), transparent 60%)',
        }}
      />
      <p className="relative z-10 font-outfit text-[13px] font-black uppercase tracking-[0.16em] text-white">
        OUT<span style={{ color: primary }}>TECH</span>
      </p>
      <div className="relative z-10 my-auto">
        <p
          className="mb-[18px] font-mono text-[11px] uppercase tracking-[3px]"
          style={{ color: primary }}
        >
          Plataforma Corporativa
        </p>
        <h1
          className="font-outfit font-black leading-none tracking-tight text-white"
          style={{ fontSize: 'clamp(48px, 7vw, 76px)' }}
        >
          {titleLines.map((line, i) => (
            <React.Fragment key={i}>
              {line}
              {i < titleLines.length - 1 && <br />}
            </React.Fragment>
          ))}
        </h1>
        <div className="my-6 h-[3px] w-36 rounded-sm" style={{ background: accent }} />
        <p className="text-lg font-light leading-relaxed text-white/70">{subtitleText}</p>
      </div>
      <div className="relative z-10 flex items-center justify-between border-t border-white/10 pt-5 font-mono text-[11px] text-white/50">
        <span>OUTTECH · {year}</span>
        <span>uso interno</span>
      </div>
    </div>
  );
}

function AuthLayout({
  children,
  header,
  isFetching,
  startupConfig,
  startupConfigError,
  pathname,
  error,
}: {
  children: React.ReactNode;
  header: React.ReactNode;
  isFetching: boolean;
  startupConfig: TStartupConfig | null | undefined;
  startupConfigError: unknown | null | undefined;
  pathname: string;
  error: TranslationKeys | null;
}) {
  const localize = useLocalize();
  const year = new Date().getFullYear();
  const hasStartupConfigError = startupConfigError !== null && startupConfigError !== undefined;

  const cachedBranding = readCachedBranding();
  const b = startupConfig?.branding ?? cachedBranding;
  const isCustom = Object.keys(b).length > 0;

  // Persist branding once the login config resolves so the next paint hydrates
  // the correct brand synchronously — no flash of the default brand.
  React.useEffect(() => {
    if (startupConfig != null) {
      writeCachedBranding(startupConfig.branding);
    }
  }, [startupConfig]);

  const primary = b.primaryColor ?? '#0088c2';
  const loginBackground = resolveLoginBackground(b, '#0088c2');
  // Cor sólida da capa (sem o gradiente): base do contraste dos textos sobre ela.
  const solidBg = b.backgroundColor ?? primary;
  const bgImage = resolveLoginBackgroundImage(b);
  // The white-label login renders the logo inside a WHITE card, so prefer the
  // colored logoUrl; loginLogoUrl (white variant, meant for dark surfaces like
  // the admin cover) is only a fallback.
  const logoSrc = b.logoUrl ?? b.loginLogoUrl ?? 'assets/logo-outtech.png';
  const titleText = b.title ?? 'OutTech Chat';
  const subtitleText = b.subtitle ?? 'Sua plataforma corporativa de inteligência artificial.';
  const footer = b.footerText ?? `OutTech © ${year}`;

  const DisplayError = () => {
    if (hasStartupConfigError) {
      return <ErrorMessage>{localize('com_auth_error_login_server')}</ErrorMessage>;
    }
    if (error === 'com_auth_error_invalid_reset_token') {
      return (
        <ErrorMessage>
          {localize('com_auth_error_invalid_reset_token')}{' '}
          <a
            className="font-semibold hover:underline"
            style={{ color: primary }}
            href="/forgot-password"
          >
            {localize('com_auth_click_here')}
          </a>{' '}
          {localize('com_auth_to_try_again')}
        </ErrorMessage>
      );
    }
    if (error != null) {
      return <ErrorMessage>{localize(error)}</ErrorMessage>;
    }
    return null;
  };

  const socialBlock = !pathname.includes('2fa') &&
    (pathname.includes('login') || pathname.includes('register')) && (
      <SocialLoginRender startupConfig={startupConfig} />
    );

  if (isCustom && resolveLoginLayout(b) === 'centered') {
    return (
      <CenteredAuthLayout
        header={header}
        isFetching={isFetching}
        hasStartupConfigError={hasStartupConfigError}
        errorNode={<DisplayError />}
        socialBlock={socialBlock}
        logoSrc={resolveBrandImageUrl(b.loginWordmarkUrl) ?? logoSrc}
        alt={titleText.replace('\n', ' ')}
        footer={footer}
      >
        {children}
      </CenteredAuthLayout>
    );
  }

  // ── White-label (custom brand): split layout (admin-style) ──
  // Dark brand cover on the left (background image or gradient, client logo top
  // corner, no marketing copy) + light form panel on the right with the white
  // card. On <lg the cover collapses and only the form column shows.
  if (isCustom) {
    // loginLogoUrl is the white variant meant for this dark cover; adminLogoUrl
    // (admin console cover) is only a fallback so the two screens can differ.
    const coverLogo = b.loginLogoUrl ?? b.adminLogoUrl ?? logoSrc;
    return (
      <div
        className="brand-auth flex min-h-screen"
        style={{
          ['--brand-primary' as string]: primary,
          ['--brand-primary-fg' as string]: `hsl(${getContrastChannels(primary)})`,
        }}
      >
        <aside
          data-testid="brand-cover"
          className="relative hidden flex-col justify-between overflow-hidden p-10 lg:flex"
          style={{
            flex: '1.1',
            // When a background image is configured it fully owns the cover —
            // equivalent to `background: url(...) left center / cover` — with
            // no gradient/solid underlay. The wide art is anchored LEFT so the
            // client's own content (e.g. a strip with the group's company logos) stays visible
            // in the tall column crop.
            ...(bgImage != null
              ? {
                  backgroundImage: `url("${bgImage}")`,
                  backgroundPosition: 'left center',
                  backgroundSize: 'cover',
                }
              : { background: loginBackground }),
          }}
        >
          {/* Absolutely positioned so a tall logo doesn't push the centered copy
              block down — a capa mantém o layout.

              ⚠️ A altura CEDE com a viewport. Com altura fixa (h-72 = 288px a
              partir de top-10) a logo ocupava até 328px; como o bloco de texto é
              centrado verticalmente e ainda deslocado para baixo, em telas de
              menos de ~800px as duas faixas se sobrepunham e a logo aparecia por
              cima do título — verificado em 680px: sobreposição de 73px, com o
              logo de uma empresa em cima do texto.

              `min()` mantém os 18rem em telas altas (≥ ~900px) e reduz
              proporcionalmente abaixo disso. 32vh foi medido: deixa folga em
              toda a faixa de 600 a 768px (11px no pior caso) e mantém a faixa
              grande o bastante para os nomes das empresas continuarem legíveis.
              A 34vh a folga cai para 1px em 600px; a 36vh volta a sobrepor. */}
          <img
            src={coverLogo}
            className="absolute left-10 top-10 h-[min(18rem,32vh)] w-auto object-contain"
            alt=""
            aria-hidden="true"
          />
          {/* Mirrors the admin login cover copy: eyebrow + title + divider + sub. */}
          {/* translate-y nudges the copy below optical center (tall corner logo above).
              ⚠️ NÃO reduzir em tela baixa: o deslocamento empurra o texto para
              BAIXO, ou seja, é ele que AFASTA o texto da logo. Encolhê-lo piora
              a sobreposição em vez de resolver. */}
          <div className="relative my-auto max-w-[540px] translate-y-16">
            <p
              className="mb-5 font-mono text-[12px] uppercase tracking-[3px]"
              style={{ color: `hsl(${getContrastChannels(solidBg)} / 0.75)` }}
            >
              {subtitleText}
            </p>
            <h1
              className="font-outfit font-black leading-none tracking-tight"
              style={{
                fontSize: 'clamp(44px, 6vw, 68px)',
                color: `hsl(${getContrastChannels(solidBg)})`,
              }}
            >
              {titleText.replace('\n', ' ')}
            </h1>
            <div className="mt-7 h-[3px] w-36 rounded-sm" style={{ background: primary }} />
            <p
              className="mt-6 text-lg font-light leading-relaxed"
              style={{ color: `hsl(${getContrastChannels(solidBg)} / 0.72)` }}
            >
              {COVER_SUB}
            </p>
          </div>
          <div>
            <div className="mb-4 h-[3px] w-36 rounded-sm" style={{ background: primary }} />
            <p
              className="font-mono text-[11px]"
              style={{ color: `hsl(${getContrastChannels(solidBg)} / 0.8)` }}
            >
              {footer}
            </p>
          </div>
        </aside>

        <div
          className="relative flex flex-1 items-center justify-center"
          style={{
            background: 'linear-gradient(180deg, #ffffff 0%, #f4f6f8 100%)',
            padding: '56px 28px',
          }}
        >
          <div className="w-full max-w-[440px]">
            <BlinkAnimation active={isFetching}>
              <img
                src={logoSrc}
                className="mx-auto mb-6 h-24 w-auto max-w-[280px] rounded-xl object-contain"
                alt={titleText.replace('\n', ' ')}
              />
            </BlinkAnimation>

            <Banner />
            <DisplayError />

            <div className="rounded-3xl border border-black/[0.07] bg-white p-8 shadow-[0_24px_60px_rgba(15,23,41,0.12)]">
              {!hasStartupConfigError && !isFetching && header != null && (
                <h2
                  className="mb-1 text-center font-outfit text-[24px] font-bold leading-tight tracking-tight text-gray-900"
                  style={{ userSelect: 'none' }}
                >
                  {header}
                </h2>
              )}

              {children}
              {socialBlock}
            </div>

            <p className="mt-6 text-center font-mono text-[11px] text-slate-400">{footer}</p>
          </div>

          <div className="absolute bottom-4 left-4">
            <ThemeSelector />
          </div>
        </div>
      </div>
    );
  }

  // ── Default brand: split navy cover + light form panel ──
  return (
    <div className="app-login flex min-h-screen">
      <div
        className="fixed left-0 right-0 top-0 z-50 h-[6px]"
        style={{ background: DEFAULT_RAINBOW }}
      />

      <BrandCover
        primary={primary}
        accent={DEFAULT_RAINBOW}
        titleText={titleText}
        subtitleText={subtitleText}
      />

      <div
        className="relative flex flex-1 items-center justify-center"
        style={{
          background: 'linear-gradient(180deg, #ffffff 0%, #f4f6f8 100%)',
          padding: '56px 28px',
        }}
      >
        <div className="w-full max-w-[420px]">
          <BlinkAnimation active={isFetching}>
            <img src={logoSrc} className="mx-auto mb-6 h-10 w-auto object-contain" alt="OutTech" />
          </BlinkAnimation>

          <Banner />
          <DisplayError />

          <div className="rounded-3xl border border-black/[0.07] bg-white p-8 shadow-[0_24px_60px_rgba(15,23,41,0.12)]">
            <p
              className="mb-3 flex items-center gap-3 font-outfit text-[11px] font-bold uppercase tracking-[3px]"
              style={{ color: primary }}
            >
              <span
                className="h-[3px] w-6 shrink-0 rounded-sm"
                style={{ background: DEFAULT_RAINBOW }}
              />
              Acesso Restrito
            </p>

            {!hasStartupConfigError && !isFetching && header != null && (
              <h2
                className="mb-1 font-outfit font-bold leading-tight tracking-tight"
                style={{ fontSize: 'clamp(24px, 2.6vw, 30px)', color: NAVY, userSelect: 'none' }}
              >
                {header}
              </h2>
            )}

            {children}
            {socialBlock}
          </div>

          <p className="mt-5 text-center font-mono text-[11px] text-slate-400">{footer}</p>
        </div>

        <div className="absolute bottom-4 left-4 lg:hidden">
          <ThemeSelector />
        </div>
      </div>
    </div>
  );
}

export default AuthLayout;
