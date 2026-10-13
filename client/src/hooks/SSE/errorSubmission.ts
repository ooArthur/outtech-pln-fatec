import type { EventSubmission, TMessage, TSubmission } from 'librechat-data-provider';

/**
 * Submissão com a conversa REAL amarrada, para o `errorHandler` de um erro que chega pelo
 * stream resumível.
 *
 * A submissão é o objeto congelado no momento do envio: numa conversa nova ela carrega
 * `conversationId: null`, porque o id só existe depois que o servidor responde. O
 * `errorHandler` decide o que fazer lendo `userMessage.conversationId` — recebendo `null` ele
 * conclui que a conversa nunca chegou a existir, inventa um id sintético `_<uuid>` e
 * reconstrói a conversa; e `useNewConvo` trata o prefixo `_` como "conversa cancelada":
 * reseta para `new` e limpa o estado. Resultado em produção: quem era bloqueado (orçamento)
 * numa conversa nova caía numa tela vazia, sem erro e sem a mensagem que digitou — enquanto
 * numa conversa já existente o mesmo erro aparecia normalmente.
 *
 * O id real tem duas fontes independentes: o `userMessage` atualizado pelo evento `created` e
 * o próprio `streamId` — no controlador resumível `streamId` É o `conversationId`
 * (`ResumableAgentController`, `request.js`). A segunda cobre o erro que estoura antes do
 * `created`.
 */
export function bindErrorSubmission(
  submission: TSubmission,
  userMessage: TMessage,
  streamId: string,
): EventSubmission {
  const conversationId =
    userMessage.conversationId ?? submission.conversation?.conversationId ?? streamId;
  return {
    ...submission,
    conversation: { ...submission.conversation, conversationId },
    userMessage: { ...userMessage, conversationId },
  } as EventSubmission;
}
