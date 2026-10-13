import English from '~/locales/en/translation.json';
import Portuguese from '~/locales/pt-BR/translation.json';

/* The routing tests mock `localize` to return the key, so the wording decided for the
 * code-download fallback is pinned here. */
describe('code-download fallback copy', () => {
  it('uses the decided pt-BR wording', () => {
    expect(Portuguese.com_ui_code_file_available_until).toBe('Disponível até {{0}}');
    expect(Portuguese.com_ui_code_file_expired).toBe(
      'Arquivo expirado — peça ao assistente para gerar de novo',
    );
  });

  it('has the English counterpart', () => {
    expect(English.com_ui_code_file_available_until).toBe('Available until {{0}}');
    expect(English.com_ui_code_file_expired).toBe(
      'File expired — ask the assistant to generate it again',
    );
  });
});
