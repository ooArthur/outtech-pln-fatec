const { buildBrandingConfig } = require('../config');

describe('buildBrandingConfig', () => {
  it('returns only known fields, dropping unknown keys', () => {
    const out = buildBrandingConfig({
      branding: { title: 'Acme', primaryColor: '#fff', evil: 'x', logoUrl: '/a.png' },
    });
    expect(out).toEqual({ title: 'Acme', primaryColor: '#fff', logoUrl: '/a.png' });
  });
  it('returns undefined when no branding present', () => {
    expect(buildBrandingConfig({})).toBeUndefined();
    expect(buildBrandingConfig(undefined)).toBeUndefined();
  });
  it('drops empty-string fields', () => {
    const out = buildBrandingConfig({
      branding: { title: '', logoUrl: '/a.png' },
    });
    expect(out).toEqual({ logoUrl: '/a.png' });
  });
  it('passes through gradient fields', () => {
    const out = buildBrandingConfig({
      branding: {
        backgroundColor: '#0f1b2d',
        backgroundGradientEnd: '#2563eb',
        backgroundGradientDirection: 'diagonal',
      },
    });
    expect(out).toEqual({
      backgroundColor: '#0f1b2d',
      backgroundGradientEnd: '#2563eb',
      backgroundGradientDirection: 'diagonal',
    });
  });
  it('passes through loginLayout and loginWordmarkUrl when present', () => {
    const out = buildBrandingConfig({
      branding: { loginLayout: 'centered', loginWordmarkUrl: '/api/branding/asset/wm' },
    });
    expect(out).toEqual({ loginLayout: 'centered', loginWordmarkUrl: '/api/branding/asset/wm' });
  });
  it('omits loginLayout and loginWordmarkUrl when absent', () => {
    const out = buildBrandingConfig({ branding: { title: 'Acme' } });
    expect(out).toEqual({ title: 'Acme' });
    expect(out).not.toHaveProperty('loginLayout');
    expect(out).not.toHaveProperty('loginWordmarkUrl');
  });
  it('drops non-string field values', () => {
    const out = buildBrandingConfig({
      branding: { title: 42, primaryColor: '#fff' },
    });
    expect(out).toEqual({ primaryColor: '#fff' });
  });
});
