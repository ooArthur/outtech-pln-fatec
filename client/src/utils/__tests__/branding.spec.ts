import {
  getContrastChannels,
  applyBrandingTheme,
  resolveLoginBackground,
  resolveLoginBackgroundImage,
  resolveBrandImageUrl,
  resolveLoginLayout,
} from '~/utils/branding';

describe('getContrastChannels', () => {
  it('returns light foreground for dark colors', () => {
    expect(getContrastChannels('#000000')).toBe('0 0% 98%');
    expect(getContrastChannels('#ff0000')).toBe('0 0% 98%');
  });
  it('returns dark foreground for light colors', () => {
    expect(getContrastChannels('#ffffff')).toBe('0 0% 9%');
  });
});

describe('resolveLoginBackground', () => {
  it('builds a vertical gradient by default when start and end colors are set', () => {
    expect(
      resolveLoginBackground(
        { backgroundColor: '#0f1b2d', backgroundGradientEnd: '#2563eb' },
        '#0088c2',
      ),
    ).toBe('linear-gradient(180deg, #0f1b2d, #2563eb)');
  });
  it('maps direction to the correct angle', () => {
    expect(
      resolveLoginBackground(
        {
          backgroundColor: '#0f1b2d',
          backgroundGradientEnd: '#2563eb',
          backgroundGradientDirection: 'horizontal',
        },
        '#0088c2',
      ),
    ).toBe('linear-gradient(90deg, #0f1b2d, #2563eb)');
    expect(
      resolveLoginBackground(
        {
          backgroundColor: '#0f1b2d',
          backgroundGradientEnd: '#2563eb',
          backgroundGradientDirection: 'diagonal',
        },
        '#0088c2',
      ),
    ).toBe('linear-gradient(135deg, #0f1b2d, #2563eb)');
  });
  it('returns solid backgroundColor when no gradient end is set', () => {
    expect(resolveLoginBackground({ backgroundColor: '#0f1b2d' }, '#0088c2')).toBe('#0f1b2d');
  });
  it('falls back to primaryColor, then to the provided fallback', () => {
    expect(resolveLoginBackground({ primaryColor: '#111111' }, '#0088c2')).toBe('#111111');
    expect(resolveLoginBackground({}, '#0088c2')).toBe('#0088c2');
  });
  it('ignores invalid hex values', () => {
    expect(
      resolveLoginBackground(
        { backgroundColor: 'red', backgroundGradientEnd: '#2563eb', primaryColor: '#111111' },
        '#0088c2',
      ),
    ).toBe('#111111');
    expect(
      resolveLoginBackground(
        { backgroundColor: '#0f1b2d', backgroundGradientEnd: 'url(x)' },
        '#0088c2',
      ),
    ).toBe('#0f1b2d');
  });
});

describe('resolveLoginBackgroundImage', () => {
  it('accepts same-origin asset paths', () => {
    expect(resolveLoginBackgroundImage({ backgroundImageUrl: '/api/branding/asset/abc123' })).toBe(
      '/api/branding/asset/abc123',
    );
  });
  it('accepts http(s) URLs', () => {
    expect(resolveLoginBackgroundImage({ backgroundImageUrl: 'https://cdn.x.com/bg.png' })).toBe(
      'https://cdn.x.com/bg.png',
    );
  });
  it('rejects unsafe or malformed values', () => {
    expect(resolveLoginBackgroundImage({})).toBeNull();
    expect(resolveLoginBackgroundImage({ backgroundImageUrl: '' })).toBeNull();
    expect(resolveLoginBackgroundImage({ backgroundImageUrl: 'javascript:alert(1)' })).toBeNull();
    expect(resolveLoginBackgroundImage({ backgroundImageUrl: '/a") no-repeat url("x' })).toBeNull();
  });
});

describe('applyBrandingTheme', () => {
  const accent = () => document.documentElement.style.getPropertyValue('--brand-accent');
  const accentFg = () => document.documentElement.style.getPropertyValue('--brand-accent-fg');

  afterEach(() => {
    document.documentElement.style.removeProperty('--brand-accent');
    document.documentElement.style.removeProperty('--brand-accent-fg');
  });
  it('sets the accent as R G B channels with a readable foreground', () => {
    applyBrandingTheme({ primaryColor: '#ff0000' });
    expect(accent()).toBe('255 0 0');
    expect(accentFg()).toBe('250 250 250');

    applyBrandingTheme({ primaryColor: '#f5d90a' });
    expect(accent()).toBe('245 217 10');
    expect(accentFg()).toBe('23 23 23');
  });
  it('supports 3-digit hex', () => {
    applyBrandingTheme({ primaryColor: '#0f0' });
    expect(accent()).toBe('0 255 0');
  });
  it('never writes the legacy HSL --primary tokens, which v0.8.8 no longer reads', () => {
    applyBrandingTheme({ primaryColor: '#ff0000' });
    expect(document.documentElement.style.getPropertyValue('--primary')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--primary-foreground')).toBe('');
  });
  it('clears a previous accent when the color is missing or invalid', () => {
    applyBrandingTheme({ primaryColor: '#0088c2' });
    applyBrandingTheme({});
    expect(accent()).toBe('');
    expect(accentFg()).toBe('');

    applyBrandingTheme({ primaryColor: '#0088c2' });
    applyBrandingTheme({ primaryColor: 'nope' });
    expect(accent()).toBe('');
    expect(accentFg()).toBe('');
  });
});

describe('resolveBrandImageUrl', () => {
  it('accepts same-origin paths and http(s) URLs', () => {
    expect(resolveBrandImageUrl('/api/branding/asset/wm')).toBe('/api/branding/asset/wm');
    expect(resolveBrandImageUrl('https://cdn.x.com/wm.png')).toBe('https://cdn.x.com/wm.png');
    expect(resolveBrandImageUrl('http://cdn.x.com/wm.png')).toBe('http://cdn.x.com/wm.png');
  });
  it('rejects unsafe or malformed values', () => {
    expect(resolveBrandImageUrl(undefined)).toBeNull();
    expect(resolveBrandImageUrl('')).toBeNull();
    expect(resolveBrandImageUrl(42)).toBeNull();
    expect(resolveBrandImageUrl('javascript:alert(1)')).toBeNull();
    expect(resolveBrandImageUrl('data:image/png;base64,AAAA')).toBeNull();
    expect(resolveBrandImageUrl('/a.png") ; x')).toBeNull();
    expect(resolveBrandImageUrl("/a'.png")).toBeNull();
  });
});

describe('resolveLoginLayout', () => {
  it("returns 'centered' only for the exact value", () => {
    expect(resolveLoginLayout({ loginLayout: 'centered' })).toBe('centered');
  });
  it("falls back to 'split' when absent, 'split' or unknown", () => {
    expect(resolveLoginLayout({})).toBe('split');
    expect(resolveLoginLayout(undefined)).toBe('split');
    expect(resolveLoginLayout(null)).toBe('split');
    expect(resolveLoginLayout({ loginLayout: 'split' })).toBe('split');
    expect(resolveLoginLayout({ loginLayout: 'Centered' } as never)).toBe('split');
    expect(resolveLoginLayout({ loginLayout: 'qualquer-coisa' } as never)).toBe('split');
  });
});
