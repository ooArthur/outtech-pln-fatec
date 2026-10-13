/**
 * "Renderizar mensagens do usuário como markdown" (com_nav_user_msg_markdown) foi
 * removido do painel a pedido do product owner (e01ed062b). Na v0.8.7 o painel Geral
 * virou o registro de configurações (`Nav/Settings/registry.tsx`); este teste garante
 * que o toggle não volta ao registro e que os demais toggles da antiga aba Geral
 * continuam presentes — sem a segunda asserção, uma remoção que apagasse a lista
 * inteira passaria despercebida.
 */
import { registry } from '~/components/Nav/Settings/registry';

describe('registro de configurações — remoção do toggle enableUserMsgMarkdown', () => {
  const ids = registry.map((entry) => entry.id);

  it('não tem mais o toggle de markdown em mensagens do usuário', () => {
    expect(ids).not.toContain('enableUserMsgMarkdown');
    expect(
      registry.some((entry) => entry.labelKey === ('com_nav_user_msg_markdown' as never)),
    ).toBe(false);
  });

  it('mantém os demais toggles da antiga aba Geral', () => {
    expect(ids).toEqual(
      expect.arrayContaining(['autoScroll', 'keepScreenAwake', 'newChatSwitchToHistory']),
    );
  });
});
