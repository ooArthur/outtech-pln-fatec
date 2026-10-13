import type { TBrandingConfig } from 'librechat-data-provider';
import { readCachedBranding } from '~/utils/branding';
import { useGetStartupConfig } from '~/data-provider';

const DEFAULT_LOGO = 'assets/logo-outtech.png';
const DEFAULT_ICON = 'assets/favicon.svg';

export interface ResolvedBranding {
  branding: TBrandingConfig;
  isCustom: boolean;
  logoUrl: string;
  iconUrl: string;
  title?: string;
  subtitle?: string;
  footerText?: string;
}

/** Resolve branding: startupConfig.branding → localStorage cache → OutTech default. */
export default function useBranding(): ResolvedBranding {
  const { data: startupConfig } = useGetStartupConfig();
  const branding: TBrandingConfig = startupConfig?.branding ?? readCachedBranding();
  const isCustom = Object.keys(branding).length > 0;
  const logoUrl = branding.logoUrl ?? DEFAULT_LOGO;
  const iconUrl = branding.logoUrl ?? DEFAULT_ICON;
  return {
    branding,
    isCustom,
    logoUrl,
    iconUrl,
    title: branding.title,
    subtitle: branding.subtitle,
    footerText: branding.footerText,
  };
}
