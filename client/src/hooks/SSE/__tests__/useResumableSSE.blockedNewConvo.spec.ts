/**
 * Regressão do bloqueio numa CONVERSA NOVA.
 *
 * Em produção, quem estourava o teto numa conversa nova não via erro nenhum:
 * a aplicação abria outra conversa vazia e a mensagem digitada sumia. Numa
 * conversa já existente o mesmo bloqueio aparecia normalmente — é justamente
 * por isso que o defeito passou despercebido.
 *
 * A causa: o stream resumível entregava ao `errorHandler` a submissão
 * CONGELADA do envio, cujo `conversationId` é `null` numa conversa nova (o id
 * só nasce na resposta do servidor). Sem id, o `errorHandler` conclui que a
 * conversa nunca existiu, inventa `_<uuid>` e o `useNewConvo` trata o prefixo
 * `_` como conversa cancelada, resetando tudo para `new`.
 *
 * Desde a v0.8.8 a amarração fica em `bindErrorSubmission` (o hook de 4,8 mil
 * linhas não sobe mais com os mocks enxutos que este arquivo usava); o hook a
 * chama no ramo de erro enviado pelo servidor — o caso de ponta a ponta está
 * no `useResumableSSE.spec.ts` ("AI Hub — erro do stream numa conversa nova").
 */
import type { TMessage, TSubmission } from 'librechat-data-provider';
import { bindErrorSubmission } from '../errorSubmission';

/** O servidor devolve `streamId === conversationId` (ResumableAgentController). */
const REAL_CONVO_ID = '56736b8d-0000-4000-8000-000000000001';

/** Numa conversa nova o id ainda não existe no cliente: tudo vem `null`. */
const newConvoSubmission = (): TSubmission =>
  ({
    conversation: { conversationId: null },
    userMessage: {
      messageId: 'msg-1',
      conversationId: null,
      text: 'oi',
      isCreatedByUser: true,
      sender: 'User',
      parentMessageId: '00000000-0000-0000-0000-000000000000',
    },
    messages: [],
    isTemporary: false,
    initialResponse: {
      messageId: 'msg-1_',
      conversationId: null,
      text: '',
      isCreatedByUser: false,
      sender: 'Assistant',
    },
    endpointOption: { endpoint: 'agents' },
  }) as unknown as TSubmission;

describe('bindErrorSubmission — bloqueio de saldo numa conversa nova', () => {
  it('entrega ao errorHandler a conversa REAL (o streamId), nunca null', () => {
    const submission = newConvoSubmission();
    const bound = bindErrorSubmission(submission, submission.userMessage, REAL_CONVO_ID);

    /* Sem isto o errorHandler inventa `_<uuid>`, o useNewConvo trata como
     * conversa cancelada e a pessoa cai numa tela vazia. */
    expect(bound.userMessage.conversationId).toBe(REAL_CONVO_ID);
    expect(bound.conversation.conversationId).toBe(REAL_CONVO_ID);
  });

  it('preserva a mensagem que a pessoa digitou', () => {
    const submission = newConvoSubmission();
    const bound = bindErrorSubmission(submission, submission.userMessage, REAL_CONVO_ID);

    expect(bound.userMessage.text).toBe('oi');
    expect(bound.userMessage.messageId).toBe('msg-1');
  });

  it('usa o id vindo do evento created quando ele já chegou', () => {
    const submission = newConvoSubmission();
    const created = { ...submission.userMessage, conversationId: 'id-do-created' } as TMessage;

    const bound = bindErrorSubmission(submission, created, REAL_CONVO_ID);

    expect(bound.userMessage.conversationId).toBe('id-do-created');
    expect(bound.conversation.conversationId).toBe('id-do-created');
  });

  it('conversa já existente continua com o próprio id', () => {
    const existing = newConvoSubmission() as unknown as {
      conversation: { conversationId: string | null };
      userMessage: { conversationId: string | null };
    };
    existing.conversation.conversationId = 'convo-antiga';
    existing.userMessage.conversationId = 'convo-antiga';
    const submission = existing as unknown as TSubmission;

    const bound = bindErrorSubmission(submission, submission.userMessage, REAL_CONVO_ID);

    expect(bound.userMessage.conversationId).toBe('convo-antiga');
  });

  it('não altera a submissão original (é a congelada do envio)', () => {
    const submission = newConvoSubmission();
    bindErrorSubmission(submission, submission.userMessage, REAL_CONVO_ID);

    expect(submission.userMessage.conversationId).toBeNull();
    expect(submission.conversation.conversationId).toBeNull();
  });
});
