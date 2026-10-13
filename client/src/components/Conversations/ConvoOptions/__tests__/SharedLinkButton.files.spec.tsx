/** Creating a link sends the files choice made in the dialog (`snapshotFiles`). */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SharedLinkButton from '../SharedLinkButton';

const mockCreate = jest.fn(async () => ({ shareId: 'new-share' }));
jest.mock('~/data-provider', () => ({
  useCreateSharedLinkMutation: () => ({ mutateAsync: mockCreate, isLoading: false }),
  useUpdateSharedLinkMutation: () => ({ mutateAsync: jest.fn(), isLoading: false }),
  useDeleteSharedLinkMutation: () => ({ mutateAsync: jest.fn(), isLoading: false }),
}));
jest.mock('react-i18next', () => ({ Trans: () => null }));
jest.mock('@librechat/client', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Label: Pass,
    Button: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) => (
      <button onClick={onClick}>{children}</button>
    ),
    Spinner: () => null,
    useMediaQuery: () => false,
    OGDialog: Pass,
    OGDialogClose: Pass,
    TooltipAnchor: () => null,
    OGDialogTitle: Pass,
    OGDialogDescription: Pass,
    OGDialogHeader: Pass,
    OGDialogContent: Pass,
    useToastContext: () => ({ showToast: jest.fn() }),
  };
});
/* v0.8.7: the button also checks the shared-link ACL to offer "manage access". */
jest.mock('~/components/Sharing/GenericGrantAccessDialog', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/utils', () => ({ buildShareLinkUrl: (id: string) => `https://app/share/${id}` }));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => false,
  useResourcePermissions: () => ({ hasPermission: () => false, isLoading: false }),
}));

it.each([true, false, undefined])(
  'creates the link with snapshotFiles=%s',
  async (snapshotFiles) => {
    const setSharedLink = jest.fn();
    render(
      <SharedLinkButton
        share={{ shareId: null, success: false } as never}
        conversationId="c1"
        targetMessageId="m9"
        snapshotFiles={snapshotFiles}
        showQR={false}
        setShowQR={jest.fn()}
        sharedLink=""
        setSharedLink={setSharedLink}
      />,
    );

    fireEvent.click(screen.getByText('com_ui_create_link'));

    await waitFor(() => expect(setSharedLink).toHaveBeenCalledWith('https://app/share/new-share'));
    expect(mockCreate).toHaveBeenCalledWith({
      conversationId: 'c1',
      targetMessageId: 'm9',
      snapshotFiles,
    });
  },
);
