/** The shared view exposes its shareId, so files are renewed through the share route. */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import ShareView from '../ShareView';

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useParams: () => ({ shareId: 'share-xyz' }),
}));
jest.mock('librechat-data-provider/react-query', () => ({
  ...jest.requireActual('librechat-data-provider/react-query'),
  useGetSharedMessages: () => ({
    isLoading: false,
    isFetching: false,
    data: {
      title: 't',
      createdAt: '2026-10-01T00:00:00Z',
      hasConfiguredSender: true,
      messages: [
        {
          messageId: 'm1',
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          conversationId: 'c',
          text: 'x',
          isCreatedByUser: true,
        },
      ],
    },
  }),
}));
/* ShareView reads the share-scoped startup config (#13897) and can fork the share. */
jest.mock('~/data-provider', () => ({
  useGetSharedStartupConfig: () => ({ data: {} }),
  useForkSharedConvoMutation: () => ({ mutate: jest.fn(), isLoading: false }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ isAuthReady: true }),
  useDocumentTitle: jest.fn(),
}));
jest.mock('../ShareArtifacts', () => ({
  ShareArtifactsContainer: ({ mainContent }: { mainContent: React.ReactNode }) => (
    <>{mainContent}</>
  ),
}));
jest.mock('../ShareMessagesProvider', () => ({
  ShareMessagesProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('../MessagesView', () => ({
  __esModule: true,
  default: function Probe() {
    const { useShareContext } = jest.requireActual('~/Providers/ShareContext');
    const { isSharedConvo, shareId, hasConfiguredSender } = useShareContext();
    return (
      <output data-testid="share-context">{`${isSharedConvo}:${shareId}:${hasConfiguredSender}`}</output>
    );
  },
}));
jest.mock('~/components/Chat/Subagents/SharedSubagentActivityDialog', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../../Chat/Surface', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('../../Chat/Footer', () => ({ __esModule: true, default: () => null }));

it('provides isSharedConvo, the shareId and the sender flag to the messages', () => {
  render(
    <RecoilRoot>
      <MemoryRouter>
        <ShareView />
      </MemoryRouter>
    </RecoilRoot>,
  );
  expect(screen.getByTestId('share-context')).toHaveTextContent('true:share-xyz:true');
});
