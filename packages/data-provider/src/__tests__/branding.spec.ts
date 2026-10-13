// packages/data-provider/src/__tests__/branding.spec.ts
import { brandingSchema } from '../config';

describe('brandingSchema', () => {
  it('accepts a full valid branding object', () => {
    const r = brandingSchema.safeParse({
      title: 'Acme AI',
      subtitle: 'Welcome',
      logoUrl: 'https://x/y.png',
      primaryColor: '#438BD2',
      secondaryColor: '#80CC28',
      backgroundColor: '#0f1729',
      backgroundImageUrl: 'https://x/bg.jpg',
      footerText: 'Acme © 2026',
    });
    expect(r.success).toBe(true);
  });
  it('accepts an empty object (all optional)', () => {
    expect(brandingSchema.safeParse({}).success).toBe(true);
  });
  it('rejects a non-hex primaryColor', () => {
    expect(brandingSchema.safeParse({ primaryColor: 'blue' }).success).toBe(false);
  });
  it('accepts both loginLayout values', () => {
    expect(brandingSchema.safeParse({ loginLayout: 'split' }).success).toBe(true);
    expect(brandingSchema.safeParse({ loginLayout: 'centered' }).success).toBe(true);
  });
  it('rejects an unknown loginLayout', () => {
    expect(brandingSchema.safeParse({ loginLayout: 'stacked' }).success).toBe(false);
  });
  it('accepts loginWordmarkUrl as a string', () => {
    const r = brandingSchema.safeParse({ loginWordmarkUrl: '/api/branding/asset/wm' });
    expect(r.success).toBe(true);
    expect(r.success && r.data.loginWordmarkUrl).toBe('/api/branding/asset/wm');
  });
});
