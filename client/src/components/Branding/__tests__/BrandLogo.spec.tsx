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

  it('renders the default logo in light and dark variants', () => {
    mocked.mockReturnValue({ logoUrl: 'assets/logo-outtech.png', iconUrl: 'assets/favicon.svg' });
    render(<BrandLogo />);
    const imgs = screen.getAllByRole('img');
    expect(imgs).toHaveLength(2);
    expect(imgs[0]).toHaveAttribute('src', 'assets/logo-outtech.png');
    expect(imgs[0]).toHaveClass('dark:hidden');
    expect(imgs[1]).toHaveAttribute('src', 'assets/logo-outtech-dark.png');
    expect(imgs[1]).toHaveClass('dark:block');
  });

  it('renders the tenant logo as a single image', () => {
    mocked.mockReturnValue({ logoUrl: 'https://x/co.png', iconUrl: 'https://x/co.png' });
    render(<BrandLogo />);
    expect(screen.getByRole('img')).toHaveAttribute('src', 'https://x/co.png');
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
    expect(img.getAttribute('src')).toContain('assets/logo-outtech.png');
  });

  it('does not loop when the default asset itself fails to load', () => {
    mocked.mockReturnValue({ logoUrl: 'broken.png', iconUrl: 'assets/favicon.svg' });
    render(<BrandLogo />);
    const img = screen.getByRole('img') as HTMLImageElement;
    fireEvent.error(img); // swaps to the default fallback
    const afterFirst = img.getAttribute('src');
    expect(afterFirst).toContain('assets/logo-outtech.png');
    fireEvent.error(img); // default also errors — guard must stop here, no further change
    expect(img.getAttribute('src')).toBe(afterFirst);
  });
});
