/**
 * `getConvoTitle` (util local de `useEventHandlers.ts`, não confundir com o
 * método de mesmo nome em `packages/data-schemas`) decide se o título atual
 * ainda é o placeholder de conversa nova — e se for, tenta trocar por um
 * título de verdade já em cache antes de aceitar o placeholder na tela.
 *
 * O fallback de conversa nova virou "Novo Chat" (pt-BR), mas essa checagem
 * comparava com o literal em inglês ("new chat"). Sem cobrir os dois casos,
 * uma troca no texto do fallback quebraria silenciosamente esse mecanismo
 * para conversas novas — e não pegaria a regressão simétrica de esquecer o
 * caso legado ("New Chat" já persistido em conversas antigas).
 */
const mockSetQueryData = jest.fn();

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQueryClient: () => ({
    setQueryData: mockSetQueryData,
    getQueryData: jest.fn(),
    invalidateQueries: jest.fn(),
  }),
}));

jest.mock('react-router-dom', () => ({
  useParams: () => ({ conversationId: 'new' }),
  useNavigate: () => jest.fn(),
  useLocation: () => ({ pathname: '/c/new' }),
}));

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useSetRecoilState: () => jest.fn(),
}));

jest.mock('~/store', () => ({
  __esModule: true,
  default: { abortScroll: 'abortScroll' },
}));

jest.mock('~/utils', () => ({
  logger: { log: jest.fn(), warn: jest.fn() },
  setDraft: jest.fn(),
  scrollToEnd: jest.fn(),
  getAllContentText: jest.fn(() => ''),
  addConvoToAllQueries: jest.fn(),
  updateConvoInAllQueries: jest.fn(),
  removeConvoFromAllQueries: jest.fn(),
  findConversationInInfinite: jest.fn(),
}));

jest.mock('~/data-provider', () => ({
  startupConfigKey: () => ['startupConfig'],
  queueTitleGeneration: jest.fn(),
}));

jest.mock('~/hooks/Agents', () => ({ useApplyAgentTemplate: () => jest.fn() }));
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ token: 't' }) }));
jest.mock('~/Providers', () => ({ useLiveAnnouncer: () => ({ announcePolite: jest.fn() }) }));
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
    syncStepMessage: jest.fn(),
  }),
}));
jest.mock('~/hooks/SSE/useAttachmentHandler', () => ({
  __esModule: true,
  default: () => jest.fn(),
}));

import { QueryClient } from '@tanstack/react-query';
import { Constants, QueryKeys } from 'librechat-data-provider';
import { getConvoTitle } from '~/hooks/SSE/useEventHandlers';

describe('getConvoTitle — placeholder de conversa nova', () => {
  const conversationId = 'convo-1';

  const withCachedTitle = (title: string) => {
    const queryClient = new QueryClient();
    queryClient.setQueryData([QueryKeys.conversation, conversationId], { title });
    return queryClient;
  };

  it('troca "Novo Chat" pelo título em cache quando a conversa continua', () => {
    const queryClient = withCachedTitle('Resumo da conversa');

    const result = getConvoTitle({
      parentId: 'msg-1',
      queryClient,
      currentTitle: 'Novo Chat',
      conversationId,
    });

    expect(result).toBe('Resumo da conversa');
  });

  it('também troca o placeholder legado "New Chat" (conversas antigas)', () => {
    const queryClient = withCachedTitle('Resumo da conversa');

    const result = getConvoTitle({
      parentId: 'msg-1',
      queryClient,
      currentTitle: 'New Chat',
      conversationId,
    });

    expect(result).toBe('Resumo da conversa');
  });

  it('não mexe num título que já não é placeholder', () => {
    const queryClient = withCachedTitle('Resumo da conversa');

    const result = getConvoTitle({
      parentId: 'msg-1',
      queryClient,
      currentTitle: 'Título real do usuário',
      conversationId,
    });

    expect(result).toBe('Título real do usuário');
  });

  it('devolve o próprio placeholder quando é a primeira mensagem (sem pai)', () => {
    const queryClient = withCachedTitle('Resumo da conversa');

    const result = getConvoTitle({
      /* `Constants` tem membros calculados: o membro sai tipado como o enum, não string. */
      parentId: Constants.NO_PARENT as string,
      queryClient,
      currentTitle: 'Novo Chat',
      conversationId,
    });

    expect(result).toBe('Novo Chat');
  });
});
