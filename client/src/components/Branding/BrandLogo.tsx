import React from 'react';
import useBranding from '~/hooks/useBranding';

const DEFAULT_LOGO = 'assets/logo-outtech.png';
const DEFAULT_LOGO_DARK = 'assets/logo-outtech-dark.png';
const DEFAULT_ICON = 'assets/favicon.svg';

export default function BrandLogo({
  variant = 'full',
  className,
  alt = 'OutTech Chat',
}: {
  variant?: 'full' | 'icon';
  className?: string;
  alt?: string;
}) {
  const { logoUrl, iconUrl } = useBranding();
  const src = variant === 'icon' ? iconUrl : logoUrl;
  const fallback = variant === 'icon' ? DEFAULT_ICON : DEFAULT_LOGO;

  // Logo padrão (sem branding do tenant): navy no tema claro, branco no escuro.
  if (variant === 'full' && logoUrl === DEFAULT_LOGO) {
    return (
      <>
        <img src={DEFAULT_LOGO} alt={alt} className={`${className ?? ''} dark:hidden`} />
        <img src={DEFAULT_LOGO_DARK} alt={alt} className={`hidden ${className ?? ''} dark:block`} />
      </>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      className={className}
      onError={(e) => {
        const img = e.currentTarget;
        if (img.src.endsWith(fallback)) {
          return;
        }
        img.src = fallback;
      }}
    />
  );
}
