/**
 * AI Hub: o memo do ConvoOptions mantinha as props velhas quando só `promptPrefix` ou
 * `tags` mudavam — o diálogo "System Prompt" (ou o de Pastas) reabria com o valor de
 * antes de salvar.
 */
import { convoOptionsPropsEqual } from '../ConvoOptions';

type Props = Parameters<typeof convoOptionsPropsEqual>[0];

const base = {
  conversationId: 'c1',
  title: 'Título',
  chatProjectId: null,
  isPinned: false,
  retainView: () => undefined,
  renameHandler: () => undefined,
  isPopoverActive: false,
  setIsPopoverActive: () => undefined,
  isActiveConvo: true,
  isShiftHeld: false,
  promptPrefix: 'Seja breve.',
  tags: ['a', 'b'],
} as unknown as Props;

describe('convoOptionsPropsEqual', () => {
  it('mesmas props (tags em array novo) não re-renderizam', () => {
    expect(convoOptionsPropsEqual(base, { ...base, tags: ['a', 'b'] })).toBe(true);
  });

  it('System Prompt novo re-renderiza', () => {
    expect(convoOptionsPropsEqual(base, { ...base, promptPrefix: 'Seja formal.' })).toBe(false);
  });

  it('pastas novas re-renderizam', () => {
    expect(convoOptionsPropsEqual(base, { ...base, tags: ['a'] })).toBe(false);
    expect(convoOptionsPropsEqual(base, { ...base, tags: ['a', 'c'] })).toBe(false);
  });

  it('o resto da comparação continua valendo', () => {
    expect(convoOptionsPropsEqual(base, { ...base, title: 'Outro' })).toBe(false);
    expect(convoOptionsPropsEqual(base, { ...base, isPinned: true })).toBe(false);
  });
});
