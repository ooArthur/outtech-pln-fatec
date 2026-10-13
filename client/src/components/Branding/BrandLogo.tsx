import React from 'react';
import useBranding from '~/hooks/useBranding';

const DEFAULT_LOGO = 'assets/logo.svg';
const DEFAULT_ICON = 'assets/favicon.svg';

export default function BrandLogo({
  variant = 'full',
  className,
  alt = 'AI Hub',
}: {
  variant?: 'full' | 'icon';
  className?: string;
  alt?: string;
}) {
  const { logoUrl, iconUrl } = useBranding();
  const src = variant === 'icon' ? iconUrl : logoUrl;
  const fallback = variant === 'icon' ? DEFAULT_ICON : DEFAULT_LOGO;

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
