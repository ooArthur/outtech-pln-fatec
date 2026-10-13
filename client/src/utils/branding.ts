import { LocalStorageKeys } from 'librechat-data-provider';
import type { TBrandingConfig } from 'librechat-data-provider';

function parseHex(hex: string): { r: number; g: number; b: number } | null {
  if (typeof hex !== 'string') {
    return null;
  }
  const value = hex.trim().replace(/^#/, '');
  const full = value.length === 3 ? value.replace(/(.)/g, '$1$1') : value;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    return null;
  }
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}

/** YIQ: whether a background needs a light foreground to stay readable. */
function needsLightForeground(rgb: { r: number; g: number; b: number }): boolean {
  return (rgb.r * 299 + rgb.g * 587 + rgb.b * 114) / 1000 < 128;
}

/** Pick a readable foreground (light or dark HSL channels) for a background hex, via YIQ. */
export function getContrastChannels(hex: string): string {
  const rgb = parseHex(hex);
  if (rgb == null) {
    return '0 0% 9%';
  }
  return needsLightForeground(rgb) ? '0 0% 98%' : '0 0% 9%';
}

const GRADIENT_ANGLES: Record<string, string> = {
  vertical: '180deg',
  horizontal: '90deg',
  diagonal: '135deg',
};

/**
 * Resolve the white-label login background CSS value:
 * gradient (backgroundColor → backgroundGradientEnd) > solid backgroundColor > primaryColor.
 */
export function resolveLoginBackground(branding: TBrandingConfig, fallback: string): string {
  const start = parseHex(branding.backgroundColor ?? '') != null ? branding.backgroundColor : null;
  const end =
    parseHex(branding.backgroundGradientEnd ?? '') != null ? branding.backgroundGradientEnd : null;
  if (start != null && end != null) {
    const angle = GRADIENT_ANGLES[branding.backgroundGradientDirection ?? ''] ?? '180deg';
    return `linear-gradient(${angle}, ${start}, ${end})`;
  }
  if (start != null) {
    return start;
  }
  return branding.primaryColor ?? fallback;
}

/**
 * Only same-origin paths and http(s) URLs are allowed — anything else
 * (javascript:, data:, quotes that could escape the CSS url()) is rejected.
 */
const SAFE_IMAGE_URL = /^(https?:\/\/[^\s)"']+|\/[^\s)"']*)$/;

/** Return `url` when it is a safe branding image URL, otherwise null. */
export function resolveBrandImageUrl(url: unknown): string | null {
  if (typeof url !== 'string' || url.length === 0) {
    return null;
  }
  return SAFE_IMAGE_URL.test(url) ? url : null;
}

/**
 * Resolve the white-label login background image URL (see `resolveBrandImageUrl`).
 */
export function resolveLoginBackgroundImage(branding: TBrandingConfig): string | null {
  return resolveBrandImageUrl(branding.backgroundImageUrl);
}

export type TLoginLayout = 'split' | 'centered';

/** Login variant from branding: 'centered' only for that exact value, else 'split'. */
export function resolveLoginLayout(branding: TBrandingConfig | null | undefined): TLoginLayout {
  return branding?.loginLayout === 'centered' ? 'centered' : 'split';
}

/** Read cached branding written on the previous session (avoids theme flash on boot). */
export function readCachedBranding(): TBrandingConfig {
  if (typeof window === 'undefined') {
    return {};
  }
  try {
    const raw = localStorage.getItem(LocalStorageKeys.LOGIN_BRANDING);
    return raw != null ? (JSON.parse(raw) as TBrandingConfig) : {};
  } catch {
    return {};
  }
}

/** Variáveis da cor de destaque da empresa no chat (cores `brand-accent*` do Tailwind). */
const BRAND_ACCENT_VAR = '--brand-accent';
const BRAND_ACCENT_FG_VAR = '--brand-accent-fg';

/**
 * Aplica a cor primária da empresa como destaque do chat (botão Enviar), em canais R G B como os
 * tokens do tema desde o v0.8.8 (`rgb(var(--x) / alfa)`). Sem cor válida as variáveis saem e vale
 * o neutro do upstream (fallback das cores `brand-accent*` no Tailwind).
 */
export function applyBrandingTheme(branding: TBrandingConfig): void {
  if (typeof document === 'undefined') {
    return;
  }
  const root = document.documentElement;
  const rgb = typeof branding.primaryColor === 'string' ? parseHex(branding.primaryColor) : null;
  if (rgb == null) {
    root.style.removeProperty(BRAND_ACCENT_VAR);
    root.style.removeProperty(BRAND_ACCENT_FG_VAR);
    return;
  }
  root.style.setProperty(BRAND_ACCENT_VAR, `${rgb.r} ${rgb.g} ${rgb.b}`);
  root.style.setProperty(
    BRAND_ACCENT_FG_VAR,
    needsLightForeground(rgb) ? '250 250 250' : '23 23 23',
  );
}
