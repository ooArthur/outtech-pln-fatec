import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderHook } from '@testing-library/react';
import type { NavLink } from '~/common';
import useUnifiedSidebarLinks from '../useUnifiedSidebarLinks';

/**
 * Botão "Painel Admin" da barra lateral. A mesma imagem vai para todos os clientes, então a URL
 * vem do servidor em runtime: `startupConfig.adminPanelURL`, que o `/api/config` só manda a quem
 * tem `access:admin` e quando `ADMIN_PANEL_URL` está definida. Sem ela o botão some — nunca abre
 * aba em branco nem `localhost` (decisão 32), e nenhuma URL vem assada no build.
 */

const mockStartupConfig: { data?: { adminPanelURL?: string } } = {};

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilValue: jest.fn(() => null),
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useUserKeyQuery: jest.fn(() => ({ data: { expiresAt: undefined } })),
}));
jest.mock('~/components/UnifiedSidebar/ConversationsSection', () => () => null);
jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: jest.fn(() => ({ data: {} })),
  useGetStartupConfig: jest.fn(() => mockStartupConfig),
  useInsightsAccessQuery: jest.fn(() => ({ data: undefined, isLoading: false })),
}));
jest.mock('~/hooks/Nav/useSideNavLinks', () => jest.fn(() => []));
jest.mock('~/hooks', () => ({
  useAuthContext: jest.fn(() => ({ user: { id: 'u-1', role: 'USER' } })),
}));
jest.mock('~/store', () => ({ conversationEndpointByIndex: jest.fn(() => ({})) }));

const wrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(MemoryRouter, null, children);

function adminLink(): NavLink | undefined {
  const { result, unmount } = renderHook(() => useUnifiedSidebarLinks(), { wrapper });
  const link = (result.current as NavLink[]).find((item) => item.id === 'admin-panel');
  unmount();
  return link;
}

afterEach(() => {
  mockStartupConfig.data = undefined;
});

describe('useUnifiedSidebarLinks: botão do painel admin', () => {
  it('abre a URL que o servidor mandou, em aba nova e sem `opener`', () => {
    mockStartupConfig.data = { adminPanelURL: 'https://painel.cliente.example' };
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);

    adminLink()?.onClick?.();

    expect(open).toHaveBeenCalledWith(
      'https://painel.cliente.example',
      '_blank',
      'noopener,noreferrer',
    );
    open.mockRestore();
  });

  /* O servidor decide pela capability, não o cliente pelo papel: admin delegado (sem o papel
   * ADMIN) que recebeu a URL vê o botão; quem não tem `access:admin` nem recebe a URL. */
  it('não depende do papel do usuário no cliente', () => {
    mockStartupConfig.data = { adminPanelURL: 'https://painel.cliente.example' };

    expect(adminLink()).toBeDefined();
  });

  it('sem `adminPanelURL` (sem acesso ou sem ADMIN_PANEL_URL), o botão some', () => {
    expect(adminLink()).toBeUndefined();
  });

  it('URL vazia não abre aba em branco: o botão some', () => {
    mockStartupConfig.data = { adminPanelURL: '' };

    expect(adminLink()).toBeUndefined();
  });
});
