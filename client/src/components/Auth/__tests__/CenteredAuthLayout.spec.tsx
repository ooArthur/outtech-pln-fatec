/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { render as rtlRender, screen } from '@testing-library/react';
import { RecoilRoot } from 'recoil';
import CenteredAuthLayout from '~/components/Auth/CenteredAuthLayout';

jest.mock('~/data-provider', () => ({
  useGetBannerQuery: jest.fn(() => ({ data: null, isLoading: false })),
}));

jest.mock('~/hooks', () => ({
  useLocalize: jest.fn(() => (key: string) => key),
}));

// Banner (inside the layout) reads Recoil state.
const render = (ui: React.ReactElement) => rtlRender(ui, { wrapper: RecoilRoot });

const props = {
  header: 'Bem-vindo',
  isFetching: false,
  hasStartupConfigError: false,
  errorNode: <p>erro-x</p>,
  socialBlock: <a href="/oauth/google">google</a>,
  logoSrc: '/api/branding/asset/wordmark',
  alt: 'Acme AI',
  footer: 'Acme Footer',
};

describe('CenteredAuthLayout', () => {
  it('ordena logo → erro → card (título, form, social) → rodapé', () => {
    const { container } = render(
      <CenteredAuthLayout {...props}>
        <div>form</div>
      </CenteredAuthLayout>,
    );
    const text = container.textContent ?? '';
    const order = ['erro-x', 'Bem-vindo', 'form', 'google', 'Acme Footer'].map((t) =>
      text.indexOf(t),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);

    const img = screen.getByRole('img');
    expect(img).toHaveAttribute('src', props.logoSrc);
    expect(img).toHaveAttribute('alt', 'Acme AI');
    expect(img.className).toContain('w-full');
    expect(img.className).toMatch(/max-w-\[\d+px\]/);
  });

  it('o card limita a largura da coluna e o rodapé é mono', () => {
    const { container } = render(
      <CenteredAuthLayout {...props}>
        <div>form</div>
      </CenteredAuthLayout>,
    );
    expect(container.querySelector('.max-w-\\[430px\\]')).not.toBeNull();
    expect(screen.getByText('Acme Footer').className).toContain('font-mono');
  });

  it('não renderiza o título sem header, com erro de config ou carregando', () => {
    const cases = [
      { header: null },
      { hasStartupConfigError: true },
      { isFetching: true },
    ] as const;
    for (const c of cases) {
      const { unmount } = render(
        <CenteredAuthLayout {...props} {...c}>
          <div>form</div>
        </CenteredAuthLayout>,
      );
      expect(screen.queryByRole('heading')).not.toBeInTheDocument();
      unmount();
    }
  });
});
