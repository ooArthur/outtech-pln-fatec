/**
 * `preserveClientErrorMessage` — a regra que impede a lista do servidor de
 * apagar a mensagem de erro que só existe no cliente.
 *
 * Contexto: numa conversa nova, o bloqueio de orçamento é escrito no cache
 * pelo `errorHandler` e a aplicação navega em seguida para `/c/<id>` real.
 * A troca de chave dispara a busca (a `refetchOnMount: false` governa a
 * montagem, não a troca de chave) e a resposta do servidor substituía o cache
 * — o aviso piscava e sumia.
 */
import type { TMessage } from 'librechat-data-provider';
import { preserveClientErrorMessage } from './messages';

const user = { messageId: 'm1', parentMessageId: 'root', text: 'oi' } as TMessage;
const partial = { messageId: 'm1_', parentMessageId: 'm1', text: '' } as TMessage;
const clientError = {
  messageId: 'err',
  parentMessageId: 'm1',
  text: '{}',
  error: true,
} as TMessage;
const serverError = {
  messageId: 'srv-err',
  parentMessageId: 'm1',
  text: '{}',
  error: true,
} as TMessage;

describe('preserveClientErrorMessage', () => {
  it('mantém o cache quando o servidor ainda não tem nada gravado', () => {
    expect(preserveClientErrorMessage([], [user, clientError])).toEqual([user, clientError]);
  });

  it('mantém o cache quando o servidor só tem a mensagem do usuário', () => {
    expect(preserveClientErrorMessage([user], [user, clientError])).toEqual([user, clientError]);
  });

  it('mantém o cache quando o servidor tem uma resposta parcial sem erro', () => {
    expect(preserveClientErrorMessage([user, partial], [user, clientError])).toEqual([
      user,
      clientError,
    ]);
  });

  /* Quando o servidor gravou a própria resposta de erro, ela é a verdade —
   * manter também a do cliente duplicaria o aviso na tela. */
  it('adota a lista do servidor quando ela já traz erro para o mesmo pai', () => {
    expect(preserveClientErrorMessage([user, serverError], [user, clientError])).toEqual([
      user,
      serverError,
    ]);
  });

  it('não interfere quando a última mensagem em cache não é de erro', () => {
    expect(preserveClientErrorMessage([user, partial], [user])).toEqual([user, partial]);
  });

  it('não interfere quando o erro em cache não é o último (conversa seguiu)', () => {
    expect(preserveClientErrorMessage([user], [user, clientError, partial])).toEqual([user]);
  });

  it.each([
    ['cache indefinido', undefined],
    ['cache vazio', [] as TMessage[]],
  ])('não interfere com %s', (_label, cached) => {
    expect(preserveClientErrorMessage([user], cached)).toEqual([user]);
  });

  /* Um erro de OUTRO ramo da árvore não é o que acabou de ser mostrado. */
  it('exige que o erro do servidor seja do mesmo pai', () => {
    const outroRamo = { ...serverError, parentMessageId: 'outro' } as TMessage;
    expect(preserveClientErrorMessage([user, outroRamo], [user, clientError])).toEqual([
      user,
      clientError,
    ]);
  });
});
