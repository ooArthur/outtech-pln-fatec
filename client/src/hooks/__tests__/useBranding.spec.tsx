import { renderHook } from '@testing-library/react';
import useBranding from '~/hooks/useBranding';

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: jest.fn(),
}));

import { useGetStartupConfig } from '~/data-provider';

const mockedStartup = useGetStartupConfig as unknown as jest.Mock;

describe('useBranding', () => {
  beforeEach(() => {
    localStorage.clear();
    mockedStartup.mockReset();
  });

  it('returns default branding when branding is undefined', () => {
    mockedStartup.mockReturnValue({ data: { branding: undefined } });
    const { result } = renderHook(() => useBranding());
    expect(result.current.isCustom).toBe(false);
    expect(result.current.logoUrl).toBe('assets/logo-outtech.png');
    expect(result.current.iconUrl).toBe('assets/favicon.svg');
  });

  it('uses config branding when present (icon reuses logoUrl)', () => {
    mockedStartup.mockReturnValue({ data: { branding: { logoUrl: 'https://x/co.png' } } });
    const { result } = renderHook(() => useBranding());
    expect(result.current.isCustom).toBe(true);
    expect(result.current.logoUrl).toBe('https://x/co.png');
    expect(result.current.iconUrl).toBe('https://x/co.png');
  });

  it('falls back to cached branding when startupConfig has none', () => {
    localStorage.setItem('lc_login_branding', JSON.stringify({ logoUrl: 'assets/cached.svg' }));
    mockedStartup.mockReturnValue({ data: null });
    const { result } = renderHook(() => useBranding());
    expect(result.current.logoUrl).toBe('assets/cached.svg');
    expect(result.current.isCustom).toBe(true);
  });
});
