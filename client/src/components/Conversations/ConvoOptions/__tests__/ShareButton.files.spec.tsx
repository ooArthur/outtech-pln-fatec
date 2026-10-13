/**
 * The share dialog's files switch (AI Hub on top of the upstream `snapshotFiles`):
 * shown only when the admin enabled file snapshots, immediate on an existing link
 * through the route that does NOT rotate it.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import English from '~/locales/en/translation.json';
import Portuguese from '~/locales/pt-BR/translation.json';
import ShareButton from '../ShareButton';

const mockShare = { current: undefined as Record<string, unknown> | undefined };
jest.mock('librechat-data-provider/react-query', () => ({
  useGetSharedLinkQuery: () => ({ data: mockShare.current, isLoading: false }),
}));

const mockSetFiles = jest.fn();
const mockStartup = {
  current: { sharedLinksSnapshotFilesEnabled: true } as Record<string, unknown>,
};
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup.current }),
  useSetSharedLinkFilesMutation: () => ({ mutateAsync: mockSetFiles, isLoading: false }),
}));

jest.mock('../SharedLinkButton', () => ({
  __esModule: true,
  default: ({ snapshotFiles }: { snapshotFiles?: boolean }) => (
    <output data-testid="create-snapshot-files">{String(snapshotFiles)}</output>
  ),
}));

jest.mock('../SharedLinkCopyButton', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('qrcode.react', () => ({ QRCodeSVG: () => null }));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

/* O ShareButton resolve a ponta do ramo para publicar; este teste só olha os arquivos. */
jest.mock('~/hooks/Messages/useLatestMessage', () => ({
  useLatestMessageId: () => null,
  useGetLatestMessage: () => () => null,
}));

const renderDialog = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot>
        <ShareButton conversationId="c1" open onOpenChange={jest.fn()} />
      </RecoilRoot>
    </QueryClientProvider>,
  );
const getSwitch = () => screen.getByRole('switch', { name: /com_ui_share_include_files/ });

beforeEach(() => {
  mockSetFiles.mockReset();
  mockShare.current = undefined;
  mockStartup.current = { sharedLinksSnapshotFilesEnabled: true };
});

it('a new link includes files by default, and the choice goes to the create call', () => {
  mockShare.current = { success: false, shareId: null };
  renderDialog();

  expect(getSwitch()).toHaveAttribute('aria-checked', 'true');
  expect(screen.getByTestId('create-snapshot-files')).toHaveTextContent('true');

  fireEvent.click(getSwitch());

  expect(screen.getByTestId('create-snapshot-files')).toHaveTextContent('false');
  expect(mockSetFiles).not.toHaveBeenCalled();
});

it('an existing link shows its stored choice and toggling keeps the link', async () => {
  mockShare.current = { success: true, shareId: 'share-1', snapshotFiles: false };
  mockSetFiles.mockResolvedValue({ shareId: 'share-1', snapshotFiles: true });
  renderDialog();

  expect(getSwitch()).toHaveAttribute('aria-checked', 'false');

  fireEvent.click(getSwitch());

  await waitFor(() => expect(getSwitch()).toHaveAttribute('aria-checked', 'true'));
  expect(mockSetFiles).toHaveBeenCalledWith({ shareId: 'share-1', snapshotFiles: true });
});

it('a legacy link (no stored choice) shows on, as the server still includes its files', () => {
  mockShare.current = { success: true, shareId: 'share-1' };
  renderDialog();
  expect(getSwitch()).toHaveAttribute('aria-checked', 'true');
});

it('after the link is deleted the switch goes back to the new-link default', () => {
  mockShare.current = { success: true, shareId: 'share-1', snapshotFiles: false };
  const { rerender } = renderDialog();
  expect(getSwitch()).toHaveAttribute('aria-checked', 'false');

  mockShare.current = { success: false, shareId: null };
  rerender(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot>
        <ShareButton conversationId="c1" open onOpenChange={jest.fn()} />
      </RecoilRoot>
    </QueryClientProvider>,
  );

  expect(getSwitch()).toHaveAttribute('aria-checked', 'true');
});

it('keeps the previous state when the update fails', async () => {
  mockShare.current = { success: true, shareId: 'share-1', snapshotFiles: true };
  mockSetFiles.mockRejectedValue(new Error('down'));
  renderDialog();

  fireEvent.click(getSwitch());

  await waitFor(() => expect(mockSetFiles).toHaveBeenCalled());
  expect(getSwitch()).toHaveAttribute('aria-checked', 'true');
});

/* A nota do upstream ("escolha e selecione Atualizar link") não vale aqui: o switch já aplica. */
it('does not tell the user to update the link to apply the choice', () => {
  mockShare.current = { success: true, shareId: 'share-1', snapshotFiles: true };
  renderDialog();

  expect(screen.getByLabelText('com_ui_share_include_files_description')).toBeInTheDocument();
  expect(document.body.textContent ?? '').not.toContain('com_ui_share_files_update_note');
  expect(screen.queryByLabelText(/com_ui_share_files_update_note/)).toBeNull();
});

it('hides the switch and sends no choice when the admin disabled file snapshots', () => {
  mockStartup.current = { sharedLinksSnapshotFilesEnabled: false };
  mockShare.current = { success: false, shareId: null };
  renderDialog();

  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.getByTestId('create-snapshot-files')).toHaveTextContent('undefined');
});

it('has the wording in pt-BR and en', () => {
  expect(Portuguese.com_ui_share_include_files).toBe('Incluir arquivos');
  expect(English.com_ui_share_include_files).toBe('Include files');
});
