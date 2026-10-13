import { render, screen, fireEvent } from '@testing-library/react';
import BrandLogo from '~/components/Branding/BrandLogo';

jest.mock('~/hooks/useBranding', () => ({
  __esModule: true,
  default: jest.fn(),
}));

import useBranding from '~/hooks/useBranding';

const mocked = useBranding as unknown as jest.Mock;

describe('BrandLogo', () => {
  beforeEach(() => mocked.mockReset());

  it('renders full logo by default', () => {
    mocked.mockReturnValue({ logoUrl: 'assets/logo.svg', iconUrl: 'assets/favicon.svg' });
    render(<BrandLogo />);
    expect(screen.getByRole('img')).toHaveAttribute('src', 'assets/logo.svg');
  });

  it('renders icon variant', () => {
    mocked.mockReturnValue({ logoUrl: 'x.png', iconUrl: 'assets/favicon.svg' });
    render(<BrandLogo variant="icon" />);
    expect(screen.getByRole('img')).toHaveAttribute('src', 'assets/favicon.svg');
  });

  it('falls back to default asset on load error', () => {
    mocked.mockReturnValue({ logoUrl: 'broken.png', iconUrl: 'assets/favicon.svg' });
    render(<BrandLogo />);
    const img = screen.getByRole('img') as HTMLImageElement;
    fireEvent.error(img);
    expect(img.getAttribute('src')).toContain('assets/logo.svg');
  });

  it('does not loop when the default asset itself fails to load', () => {
    mocked.mockReturnValue({ logoUrl: 'broken.png', iconUrl: 'assets/favicon.svg' });
    render(<BrandLogo />);
    const img = screen.getByRole('img') as HTMLImageElement;
    fireEvent.error(img); // swaps to the default fallback
    const afterFirst = img.getAttribute('src');
    expect(afterFirst).toContain('assets/logo.svg');
    fireEvent.error(img); // default also errors — guard must stop here, no further change
    expect(img.getAttribute('src')).toBe(afterFirst);
  });
});
