/**
 * Deleting a chat also deletes the files it generated: the dialog says so, like the large
 * assistants do, and tells the user that uploads stay in "My Files".
 */
import { render, screen } from '@testing-library/react';
import English from '~/locales/en/translation.json';
import Portuguese from '~/locales/pt-BR/translation.json';
import { DeleteConversationDialog } from '../DeleteButton';

jest.mock('react-i18next', () => ({ Trans: () => null }));
jest.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ setQueryData: jest.fn() }) }));
jest.mock('react-router-dom', () => ({ useParams: () => ({}), useNavigate: () => jest.fn() }));
jest.mock('@librechat/client', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Button: ({ children }: { children?: React.ReactNode }) => <button>{children}</button>,
    Spinner: () => null,
    OGDialog: Pass,
    OGDialogClose: Pass,
    OGDialogTitle: Pass,
    OGDialogHeader: Pass,
    OGDialogContent: Pass,
    useToastContext: () => ({ showToast: jest.fn() }),
  };
});
jest.mock('~/data-provider', () => ({
  useDeleteConversationMutation: () => ({ mutate: jest.fn(), isLoading: false }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useNewConvo: () => ({ newConversation: jest.fn() }),
}));

it('tells the user that generated files go with the chat', () => {
  render(
    <DeleteConversationDialog
      setShowDeleteDialog={jest.fn()}
      conversationId="c1"
      retainView={jest.fn()}
      title="Chat"
    />,
  );

  expect(screen.getByText('com_ui_delete_conversation_files_note')).toBeInTheDocument();
});

it('uses the wording decided for the notice (pt-BR and en)', () => {
  expect(Portuguese.com_ui_delete_conversation_files_note).toBe(
    'Imagens e arquivos gerados nesta conversa também serão apagados. Os arquivos que você enviou continuam em Meus Arquivos.',
  );
  expect(Portuguese.com_nav_clear_conversation_files_note).toContain('nessas conversas');
  expect(English.com_ui_delete_conversation_files_note).toContain('stay in My Files');
  expect(English.com_nav_clear_conversation_files_note).toContain('these chats');
});
