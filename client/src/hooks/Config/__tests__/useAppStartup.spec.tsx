import React from 'react';
import { RecoilRoot } from 'recoil';
import { renderHook } from '@testing-library/react';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import type { TUser } from 'librechat-data-provider';

type CloudFrontRetryOptions = { getAuthorizationHeader: () => string | undefined };

const mockUseHasAccess = jest.fn();
const mockUseMCPServersQuery = jest.fn();
const mockUseMCPToolsQuery = jest.fn();
const mockUseCatalogReady = jest.fn();
const mockInstallCloudFrontImageRetry = jest.fn(
  (_startupConfig: unknown, _options: CloudFrontRetryOptions): (() => void) =>
    () =>
      undefined,
);
const mockGetTokenHeader = jest.fn();

jest.mock('@librechat/client', () => ({
  installCloudFrontImageRetry: (startupConfig: unknown, options: CloudFrontRetryOptions) =>
    mockInstallCloudFrontImageRetry(startupConfig, options),
}));

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    getTokenHeader: () => mockGetTokenHeader(),
  };
});

jest.mock('~/hooks', () => ({
  useHasAccess: (args: unknown) => mockUseHasAccess(args),
  useCatalogReady: (id: unknown) => mockUseCatalogReady(id),
}));

jest.mock('~/data-provider', () => ({
  useMCPServersQuery: (config: unknown) => mockUseMCPServersQuery(config),
  useMCPToolsQuery: (config: unknown) => mockUseMCPToolsQuery(config),
}));

jest.mock('../useSpeechSettingsInit', () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock('~/utils/timestamps', () => ({
  cleanupTimestampedStorage: jest.fn(),
}));

jest.mock('react-gtm-module', () => ({
  __esModule: true,
  default: { initialize: jest.fn() },
}));

import useAppStartup from '../useAppStartup';

const mockUser = {
  id: 'user-123',
  username: 'testuser',
  email: 'test@example.com',
  name: 'Test User',
  avatar: '',
  role: 'USER',
  provider: 'local',
  emailVerified: true,
  createdAt: '2023-01-01T00:00:00.000Z',
  updatedAt: '2023-01-01T00:00:00.000Z',
} as TUser;

const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <RecoilRoot>{children}</RecoilRoot>
);
describe('useAppStartup: MCP permission gating', () => {
  beforeEach(() => {
    mockInstallCloudFrontImageRetry.mockClear();
    mockUseMCPServersQuery.mockReturnValue({ data: undefined, isLoading: false });
    mockUseCatalogReady.mockReturnValue(true);
  });

  it('checks the MCP_SERVERS.USE permission via useHasAccess', () => {
    mockUseHasAccess.mockReturnValue(false);

    renderHook(() => useAppStartup({ startupConfig: undefined, user: mockUser }), {
      wrapper,
    });

    expect(mockUseHasAccess).toHaveBeenCalledWith({
      permissionType: PermissionTypes.MCP_SERVERS,
      permission: Permissions.USE,
    });
  });

  it('suppresses the MCP server query when user lacks MCP_SERVERS.USE', () => {
    mockUseHasAccess.mockReturnValue(false);

    renderHook(() => useAppStartup({ startupConfig: undefined, user: mockUser }), { wrapper });

    expect(mockUseMCPServersQuery).toHaveBeenCalledWith({ enabled: false });
  });

  it('suppresses server metadata warmup until the catalog is released', () => {
    mockUseHasAccess.mockReturnValue(true);
    mockUseCatalogReady.mockReturnValue(false);

    renderHook(() => useAppStartup({ startupConfig: undefined, user: mockUser }), { wrapper });

    expect(mockUseCatalogReady).toHaveBeenCalledWith('mcpServers');
    expect(mockUseMCPServersQuery).toHaveBeenCalledWith({ enabled: false });
  });

  it('warms server metadata without discovering MCP tools during app startup', () => {
    mockUseHasAccess.mockReturnValue(true);

    renderHook(() => useAppStartup({ startupConfig: undefined, user: mockUser }), { wrapper });

    expect(mockUseMCPServersQuery).toHaveBeenCalledWith({ enabled: true });
    expect(mockUseMCPToolsQuery).not.toHaveBeenCalled();
  });

  it('installs CloudFront image retry from startup config', () => {
    mockUseHasAccess.mockReturnValue(false);
    const startupConfig = {
      cloudFront: {
        cookieRefresh: {
          endpoint: '/api/auth/cloudfront/refresh',
          domain: 'https://cdn.example.com',
        },
      },
    } as never;

    renderHook(() => useAppStartup({ startupConfig, user: mockUser }), {
      wrapper,
    });

    expect(mockInstallCloudFrontImageRetry).toHaveBeenCalledWith(startupConfig, {
      getAuthorizationHeader: expect.any(Function),
    });
    const [, options] = mockInstallCloudFrontImageRetry.mock.calls[0];
    mockGetTokenHeader.mockReturnValue('Bearer app-token');

    expect(options.getAuthorizationHeader()).toBe('Bearer app-token');
    expect(mockGetTokenHeader).toHaveBeenCalledTimes(1);
  });
});

/**
 * O <link rel="icon"> do index.html é estático e aponta para o favicon embutido
 * na imagem — o da AIHub. Num deploy white-label a aba do navegador continuava
 * exibindo a marca errada mesmo com todo o resto trocado.
 */
describe('useAppStartup — favicon a partir do branding', () => {
  beforeEach(() => {
    mockUseHasAccess.mockReturnValue(false);
    mockUseMCPServersQuery.mockReturnValue({ data: undefined, isLoading: false });
    mockUseMCPToolsQuery.mockReturnValue({ data: undefined, isLoading: false });
    document.head.innerHTML = '<link rel="icon" type="image/svg+xml" href="assets/favicon.svg" />';
    localStorage.clear();
  });

  it('aponta o favicon para o logo do cliente', () => {
    const startupConfig = {
      appTitle: 'Acme',
      branding: { logoUrl: '/api/branding/asset/abc123' },
    } as never;

    renderHook(() => useAppStartup({ startupConfig, user: mockUser }), { wrapper });

    const link = document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
    expect(link?.getAttribute('href')).toBe('/api/branding/asset/abc123');
  });

  it('não mexe no favicon quando não há branding', () => {
    const startupConfig = { appTitle: 'AiHub' } as never;

    renderHook(() => useAppStartup({ startupConfig, user: mockUser }), { wrapper });

    const link = document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
    expect(link?.getAttribute('href')).toBe('assets/favicon.svg');
  });

  it('cria o link quando o documento não tem nenhum', () => {
    document.head.innerHTML = '';
    const startupConfig = { branding: { logoUrl: '/api/branding/asset/xyz' } } as never;

    renderHook(() => useAppStartup({ startupConfig, user: mockUser }), { wrapper });

    const link = document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
    expect(link?.getAttribute('href')).toBe('/api/branding/asset/xyz');
  });
});
