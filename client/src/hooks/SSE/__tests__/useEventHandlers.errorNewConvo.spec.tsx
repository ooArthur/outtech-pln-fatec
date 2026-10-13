/**
 * Erro de um turno numa conversa NOVA.
 *
 * Comportamento em produção antes da correção: bloqueado numa conversa nova, o
 * usuário caía numa tela vazia. O caminho que produzia isso é o ramo "sem id
 * nenhum": ele inventa um `_<uuid>` e reconstrói a conversa, e `useNewConvo`
 * trata o prefixo `_` como conversa cancelada — reset completo.
 *
 * Desde a v0.8.8 o `errorHandler` delega a decisão a `resolveErrorTurn` (qual
 * conversa recebe o erro e se ela precisa ser reconstruída, `recover`) e monta
 * a transcrição com `mergeErrorMessages`; com `recover`, o handler chama
 * `newConversation` com o id devolvido. Aqui se fixa o contrato dos dois ramos
 * que importam:
 *   - COM id real (o que a correção do stream resumível entrega): erro na
 *     conversa real, mensagem do usuário preservada antes dele, e reconstrução
 *     nela quando ainda se está em `/c/new`;
 *   - SEM id nenhum (conversa que realmente nunca existiu): comportamento do
 *     upstream, com o id sintético.
 */
import type { EventSubmission } from 'librechat-data-provider';
import type { TResData } from '~/common';
import { mergeErrorMessages, resolveErrorTurn } from '~/hooks/SSE/useEventHandlers';

const REAL_CONVO_ID = '56736b8d-0000-4000-8000-000000000001';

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

const VIOLATION = JSON.stringify({
  type: 'token_balance',
  balance: 0,
  budgetMode: true,
  periodLimitUsd: 0,
});

/** O stream resumível entrega só o texto do erro, sem repetir o id da conversa. */
const violation = { text: VIOLATION } as unknown as TResData;

const resolve = (conversationId: string | null, isNewConversationRoute: boolean) => {
  const submission = buildSubmission(conversationId);
  return {
    submission,
    turn: resolveErrorTurn({
      data: violation,
      submission,
      getMessages: () => [],
      isNewConversationRoute,
    }),
  };
};

describe('erro numa conversa nova com id real', () => {
  it('põe o erro na conversa real, com a mensagem do usuário antes dele', () => {
    const { submission, turn } = resolve(REAL_CONVO_ID, true);

    expect(turn.conversationId).toBe(REAL_CONVO_ID);
    const written = mergeErrorMessages({ ...submission, errorMessage: turn.errorResponse });
    expect(written).toHaveLength(2);
    expect(written[0]).toMatchObject({ messageId: 'msg-1', text: 'oi', isCreatedByUser: true });
    expect(written[1]).toMatchObject({ error: true, text: VIOLATION });
  });

  /* A conversa já existe no servidor com a mensagem gravada. Ficar em
   * `/c/new` deixaria o usuário olhando para uma tela que não é a dele. */
  it('pede a reconstrução na conversa real quando ainda está em /c/new', () => {
    const { turn } = resolve(REAL_CONVO_ID, true);

    expect(turn.recover).toBe(true);
    expect(turn.conversationId).toBe(REAL_CONVO_ID);
  });

  it('não reconstrói quando já se está dentro da conversa', () => {
    const { turn } = resolve(REAL_CONVO_ID, false);

    expect(turn.recover).toBe(false);
  });

  /* Conversa que realmente nunca existiu (falha antes de qualquer id):
   * comportamento do upstream, com id sintético. Não é o caso do bloqueio. */
  it('sem id nenhum, mantém o caminho do id sintético', () => {
    const { turn } = resolve(null, true);

    expect(turn.recover).toBe(true);
    expect(turn.conversationId).toMatch(/^_/);
  });
});
