/**
 * O aviso de bloqueio de orçamento numa conversa NOVA precisa FICAR na tela.
 *
 * Em produção ele aparecia e sumia sozinho, segundos depois. O caminho:
 * `errorHandler` escreve a mensagem de erro no cache
 * (`[QueryKeys.messages, <id real>]`) e, estando em `/c/new`, chama
 * `newConversation` para a conversa real. Essa navegação TROCA a chave
 * observada por `useGetMessagesByConvoId` — e uma troca de chave dispara
 * busca mesmo com `refetchOnMount: false`, porque a opção governa a montagem,
 * não a troca de chave. A lista do servidor então substitui o cache, e o erro
 * (que só existe no cliente) some com ela.
 *
 * A guarda que já existia na query cobria só a forma "servidor devolveu
 * exatamente 1 mensagem". Um bloqueio que deixe ZERO mensagens persistidas
 * (a gravação ainda não aconteceu) ou DUAS (usuário + resposta parcial
 * gravada) passava por ela e apagava o aviso.
 *
 * Este teste monta o fluxo de verdade — router, recoil, react-query, o
 * `errorHandler` real e o `useNewConvo` real — e olha o DOM depois que a
 * navegação e a busca assentam. O teste que existia
 * (`useEventHandlers.errorNewConvo.spec.tsx`) mocka `newConversation` e nunca
 * renderiza nada: ele prova que a navegação foi PEDIDA, não o que o usuário vê
 * depois dela.
 */
import React, { useRef } from 'react';
import { render, screen, act, waitFor } from '@testing-library/react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter, Routes, Route, useParams } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { EventSubmission } from 'librechat-data-provider';

const REAL_CONVO_ID = '56736b8d-0000-4000-8000-000000000001';

const mockGetMessagesByConvoId = jest.fn();

jest.mock('jspdf', () => ({ jsPDF: class {} }));

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getMessagesByConvoId: (...a: unknown[]) => mockGetMessagesByConvoId(...a),
    },
  };
});

jest.mock('~/data-provider', () => ({
  __esModule: true,
  useGetStartupConfig: () => ({ data: { balance: { enabled: true } } }),
  useGetEndpointsQuery: () => ({ data: { agents: {} } }),
  useAbortStreamMutation: () => ({ mutate: jest.fn(), mutateAsync: jest.fn() }),
  useDeleteFilesMutation: () => ({ mutateAsync: jest.fn() }),
  useReconcileConversationCodeEnvironmentMutation: () => ({
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
  }),
  startupConfigKey: () => ['startupConfig'],
  queueTitleGeneration: jest.fn(),
}));

jest.mock('librechat-data-provider/react-query', () => ({
  useGetModelsQuery: () => ({ data: { agents: ['x'] } }),
}));

jest.mock('~/hooks/Agents', () => ({
  useApplyAgentTemplate: () => jest.fn(),
  useApplyModelSpecEffects: () => jest.fn(),
}));
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ token: 't' }) }));
jest.mock('~/Providers', () => ({
  useLiveAnnouncer: () => ({ announcePolite: jest.fn() }),
  useFileMapContext: () => ({}),
  useAgentsMapContext: () => ({}),
}));
jest.mock('~/hooks/SSE/useContentHandler', () => ({
  __esModule: true,
  default: () => ({ contentHandler: jest.fn(), resetContentHandler: jest.fn() }),
}));
jest.mock('~/hooks/SSE/useStepHandler', () => ({
  __esModule: true,
  default: () => ({
    stepHandler: jest.fn(),
    clearStepMaps: jest.fn(),
    resetSubagentAtoms: jest.fn(),
    resetPtcAtoms: jest.fn(),
    syncStepMessage: jest.fn(),
  }),
}));
jest.mock('~/hooks/SSE/useAttachmentHandler', () => ({
  __esModule: true,
  default: () => jest.fn(),
}));
jest.mock('~/hooks/Assistants/useAssistantListMap', () => ({
  __esModule: true,
  default: () => ({}),
}));
jest.mock('~/hooks/useChatBadges', () => ({ useResetChatBadges: () => jest.fn() }));
jest.mock('~/hooks/Audio', () => ({
  usePauseGlobalAudio: () => ({ pauseGlobalAudio: jest.fn() }),
}));

jest.mock('~/hooks/Chat/useChatFunctions', () => ({
  __esModule: true,
  default: () => ({ ask: jest.fn(), regenerate: jest.fn() }),
}));

jest.mock('~/hooks', () => ({
  useHasAccess: () => true,
}));

/* `~/utils` e `~/hooks` arrastam a barrel inteira do cliente e estouram num
 * ciclo de import conhecido deste repo (SourceHovercard). Só o que estes
 * hooks realmente usam fica aqui. */
jest.mock('~/utils', () => ({
  /* A guarda sob teste é REAL — mocká-la faria a queryFn lançar, a query
   * ficar em erro, o cache sobreviver por acidente e o teste passar sem
   * exercitar nada. */
  preserveClientErrorMessage: jest.requireActual('~/utils/messages').preserveClientErrorMessage,
  logger: { log: jest.fn(), warn: jest.fn() },
  setDraft: jest.fn(),
  scrollToEnd: jest.fn(),
  requestChatFocus: jest.fn(),
  getMessageBranchSiblingParentIds:
    jest.requireActual('~/utils/messages').getMessageBranchSiblingParentIds,
  selectActiveBranchTail: jest.requireActual('~/utils/messages').selectActiveBranchTail,
  getAllContentText: jest.fn(() => ''),
  addConvoToAllQueries: jest.fn(),
  updateConvoInAllQueries: jest.fn(),
  removeConvoFromAllQueries: jest.fn(),
  findConversationInInfinite: jest.fn(),
  createDualMessageContent: jest.fn(),
  updateLastSelectedModel: jest.fn(),
  getLocalStorageItems: jest.fn(() => ({})),
  getDefaultModelSpec: jest.fn(() => undefined),
  getDefaultEndpoint: jest.fn(() => 'agents'),
  getModelSpecPreset: jest.fn(() => ({})),
  buildDefaultConvo: jest.fn(({ conversation }) => conversation),
  storeEndpointSettings: jest.fn(),
  clearModelForNonEphemeralAgent: jest.fn(),
  getConvoSwitchLogic: jest.fn(),
  removeUnavailableTools: jest.fn(),
  cn: jest.fn(),
}));

import useChatHelpers from '~/hooks/Chat/useChatHelpers';
import useEventHandlers from '~/hooks/SSE/useEventHandlers';
import { useGetMessagesByConvoId } from '~/data-provider/Messages/queries';

const VIOLATION = JSON.stringify({
  type: 'token_balance',
  balance: 0,
  budgetMode: true,
  periodLimitUsd: 25,
  usedUsd: 25,
});

const buildSubmission = (conversationId: string | null): EventSubmission =>
  ({
    conversation: { conversationId, endpoint: 'agents' },
    userMessage: {
      messageId: 'msg-1',
      conversationId,
      text: 'oi',
      isCreatedByUser: true,
      sender: 'User',
      parentMessageId: '00000000-0000-0000-0000-000000000000',
    },
    messages: [],
    initialResponse: {
      messageId: 'msg-1_',
      conversationId,
      text: '',
      isCreatedByUser: false,
      sender: 'Assistant',
    },
    endpointOption: { endpoint: 'agents' },
  }) as unknown as EventSubmission;

const errorHandlerRef: { current: ((a: unknown) => void) | null } = { current: null };

function Screen() {
  const { conversationId: paramId } = useParams();
  const chatHelpers = useChatHelpers(0, paramId);
  const setCompleted = useRef(jest.fn()).current;
  /* Desde a v0.8.6 o `useChatHelpers` não devolve mais o setter do botão de parar; o
   * `useResumableSSE` cria o dele. O teste não olha o botão. */
  const setShowStopButton = useRef(jest.fn()).current;
  const handlers = useEventHandlers({
    setMessages: chatHelpers.setMessages,
    getMessages: chatHelpers.getMessages,
    setCompleted: setCompleted as never,
    setConversation: chatHelpers.setConversation,
    setIsSubmitting: chatHelpers.setIsSubmitting,
    newConversation: chatHelpers.newConversation,
    setShowStopButton: setShowStopButton as never,
  } as never);
  errorHandlerRef.current = handlers.errorHandler as never;

  const { data: messages = [] } = useGetMessagesByConvoId(paramId ?? '');
  return (
    <div>
      <div data-testid="route">{paramId}</div>
      <div data-testid="title">{chatHelpers.conversation?.title}</div>
      <ul data-testid="messages">
        {(messages ?? []).map((m) => (
          <li key={m.messageId}>{m.error ? `ERRO:${m.text}` : `MSG:${m.text}`}</li>
        ))}
      </ul>
    </div>
  );
}

function setup() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <RecoilRoot>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/c/new']}>
          <Routes>
            <Route path="/c/:conversationId" element={<Screen />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  return { queryClient };
}

/** O que o servidor tem persistido quando o cliente vai buscar. */
let SERVER_MESSAGES: unknown[] = [];

const USER_MESSAGE = {
  messageId: 'msg-1',
  conversationId: REAL_CONVO_ID,
  text: 'oi',
  isCreatedByUser: true,
  parentMessageId: '00000000-0000-0000-0000-000000000000',
};

const PARTIAL_RESPONSE = {
  messageId: 'msg-1_',
  conversationId: REAL_CONVO_ID,
  text: '',
  isCreatedByUser: false,
  parentMessageId: 'msg-1',
};

/** A resposta de erro que o próprio servidor grava via `sendError`. */
const SERVER_ERROR_MESSAGE = {
  ...PARTIAL_RESPONSE,
  text: VIOLATION,
  error: true,
};

async function blockOnNewConversation() {
  setup();
  await waitFor(() => expect(screen.getByTestId('route')).toHaveTextContent('new'));

  act(() => {
    errorHandlerRef.current?.({
      data: { text: VIOLATION },
      submission: buildSubmission(REAL_CONVO_ID),
    });
  });

  /* O aviso tem de aparecer — se esta expectativa cair, o defeito é outro
   * (o erro nunca chegou à tela), e não o piscar. */
  expect(screen.getByTestId('messages')).toHaveTextContent('ERRO:');

  /* Deixa a navegação e a busca de mensagens assentarem. */
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
}

describe('bloqueio de orçamento numa conversa nova', () => {
  beforeEach(() => {
    SERVER_MESSAGES = [USER_MESSAGE];
    mockGetMessagesByConvoId.mockImplementation(async () => SERVER_MESSAGES);
  });

  it.each([
    ['nada persistido ainda', [] as unknown[]],
    ['só a mensagem do usuário', [USER_MESSAGE]],
    ['usuário + resposta parcial gravada', [USER_MESSAGE, PARTIAL_RESPONSE]],
  ])('o aviso continua na tela quando o servidor tem %s', async (_label, server) => {
    SERVER_MESSAGES = server;
    await blockOnNewConversation();

    expect(screen.getByTestId('route')).toHaveTextContent(REAL_CONVO_ID);
    expect(screen.getByTestId('messages')).toHaveTextContent('ERRO:');
    expect(screen.getByTestId('messages')).toHaveTextContent('MSG:oi');
    /* A conversa criada por `useNewConvo` (real, não mockado, neste teste)
     * para essa tentativa bloqueada fica com o título placeholder em pt-BR —
     * é exatamente o cenário das conversas "New Chat" travadas em produção
     * por envios bloqueados sob orçamento zerado. */
    expect(screen.getByTestId('title')).toHaveTextContent('Novo Chat');
  });

  /* Quando o próprio servidor gravou a resposta de erro, a lista dele é a
   * verdade: nada de duplicar o aviso mantendo também o do cliente. */
  it('adota a resposta de erro do servidor quando ela existe, sem duplicar o aviso', async () => {
    SERVER_MESSAGES = [USER_MESSAGE, SERVER_ERROR_MESSAGE];
    await blockOnNewConversation();

    const rendered = screen.getByTestId('messages').textContent ?? '';
    expect(rendered).toContain('ERRO:');
    expect(rendered.match(/ERRO:/g)).toHaveLength(1);
  });
});
