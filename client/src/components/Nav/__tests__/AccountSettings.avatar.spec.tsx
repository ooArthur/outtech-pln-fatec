/**
 * The nav avatar must be wired to the signed-URL recovery; the balance line tolerates
 * the 204 (empty body) the Balance controller answers when balance is off (v0.8.7).
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { RecoilRoot } from 'recoil';
import AccountSettings from '../AccountSettings';

const mockRecover = jest.fn();
jest.mock('~/hooks/Files/useUserAvatarRecovery', () => ({
  __esModule: true,
  default: () => mockRecover,
}));

jest.mock('@librechat/client', () => ({
  DropdownMenuSeparator: () => null,
  Avatar: ({ onImageError }: { onImageError?: (src: string) => void }) => (
    <button type="button" data-testid="avatar" onClick={() => onImageError?.('signed-url')} />
  ),
}));

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({
    user: { id: 'u1', name: 'Ana', email: 'ana@example.com' },
    isAuthenticated: true,
    logout: jest.fn(),
  }),
}));
const mockBalance = { current: undefined as unknown };
const mockStartup = { current: {} as Record<string, unknown> };
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup.current }),
  useGetUserBalance: () => ({ data: mockBalance.current }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/components/Nav/SettingsTabs/General/ArchivedChatsModal', () => ({
  ArchivedChatsModal: () => null,
}));
jest.mock('../Settings', () => ({ __esModule: true, default: () => null }));

const renderMenu = () =>
  render(
    <RecoilRoot>
      <AccountSettings />
    </RecoilRoot>,
  );

beforeEach(() => {
  mockBalance.current = undefined;
  mockStartup.current = {};
});

it('hands the avatar error to the recovery hook', () => {
  renderMenu();
  fireEvent.click(screen.getByTestId('avatar'));
  expect(mockRecover).toHaveBeenCalledWith('signed-url');
});

it.each([
  ['an empty 204 body', ''],
  ['no data', undefined],
  ['a body without tokenCredits', {}],
])('does not render a broken balance line for %s', (_label, data) => {
  mockStartup.current = { balance: { enabled: true } };
  mockBalance.current = data;
  renderMenu();
  fireEvent.click(screen.getByTestId('nav-user'));
  expect(screen.queryByText(/com_nav_balance/)).toBeNull();
  expect(screen.queryByText(/NaN/)).toBeNull();
});
