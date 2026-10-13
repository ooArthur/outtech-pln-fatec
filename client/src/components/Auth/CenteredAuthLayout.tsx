import React from 'react';
import { BlinkAnimation } from './BlinkAnimation';
import { Banner } from '../Banners';

/**
 * Centered login variant (`branding.loginLayout = 'centered'`).
 *
 * Light, almost flat backdrop; wide brand logo on top; one white card with the
 * header, the form (when enabled) and the social buttons; mono footer below.
 * No brand cover, no theme selector and no `.brand-auth` scope — that scope
 * paints links/buttons with the brand color, which this layout must not do.
 * Styling for the shared SocialButton lives in `.login-centered` (style.css),
 * so the button component itself stays untouched.
 *
 * Always light (like the split white-label form panel): colors are fixed, not
 * theme tokens.
 */
export default function CenteredAuthLayout({
  children,
  header,
  isFetching,
  hasStartupConfigError,
  errorNode,
  socialBlock,
  logoSrc,
  alt,
  footer,
}: {
  children: React.ReactNode;
  header: React.ReactNode;
  isFetching: boolean;
  hasStartupConfigError: boolean;
  errorNode: React.ReactNode;
  socialBlock: React.ReactNode;
  logoSrc: string;
  alt: string;
  footer: string;
}) {
  return (
    <div
      data-testid="login-centered"
      className="login-centered flex min-h-screen flex-col items-center justify-center"
    >
      <div className="w-full max-w-[430px]">
        <BlinkAnimation active={isFetching}>
          <img
            src={logoSrc}
            className="mx-auto mb-9 block h-auto w-full max-w-[270px] object-contain"
            alt={alt}
          />
        </BlinkAnimation>

        <Banner />
        {errorNode}

        <div className="rounded-2xl border border-black/[0.06] bg-white px-8 pb-9 pt-8 shadow-[0_10px_32px_rgba(15,23,41,0.07)]">
          {!hasStartupConfigError && !isFetching && header != null && (
            <h2
              className="mb-5 text-center font-outfit text-[24px] font-bold leading-normal tracking-tight text-gray-900"
              style={{ userSelect: 'none' }}
            >
              {header}
            </h2>
          )}

          {/* mb-5 no título: as margens mt-2 aninhadas do bloco social colapsam
              em 8px — sem isso o botão cola no título (print aprovado: ~20px). */}
          {children}
          <div className="login-centered-social">{socialBlock}</div>
        </div>

        <p className="mt-7 text-center font-mono text-[11px] text-gray-400">{footer}</p>
      </div>
    </div>
  );
}
