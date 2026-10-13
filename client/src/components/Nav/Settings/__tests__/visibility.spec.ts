/**
 * AI Hub — `interface.settingsTabs` on the v0.8.7 registry (per section, old ids
 * translated) and the budget-mode gating of Account › Billing.
 */
import { SettingsTabValues } from 'librechat-data-provider';
import type { SettingsContextValue, SettingsTab, TabMeta } from '../types';
import { secaoPermitida, abaPermitida, abaVisivel, SECOES_LEGADAS } from '../visibility';
import { filterSettings } from '../search';
import { registry } from '../registry';
import { TABS } from '../types';

const { GENERAL, CHAT, SPEECH, DATA, ACCOUNT, ABOUT } = SettingsTabValues;

const ctx: SettingsContextValue = {
  balanceEnabled: true,
  budgetMode: false,
  hasAnyPersonalizationFeature: true,
  hasMemoryOptOut: true,
  hasRemoteAgents: true,
  hasUserProvidedEndpoints: true,
  hasMultiConvo: true,
  hasPrompts: true,
  isLocalProvider: true,
  twoFactorEnabled: true,
  allowAccountDeletion: true,
  aboutEnabled: true,
  engineTTS: 'browser',
  hasStatefulCodeSessions: false,
  langfuseConnectionAccess: false,
  adminPanelURL: '',
};

const visibleTabs = (lista?: string[]) =>
  TABS.filter((t) => abaPermitida(lista, t.id)).map((t) => t.id);

describe('settingsTabs filter', () => {
  it('absent or empty list shows everything', () => {
    for (const lista of [undefined, []]) {
      expect(visibleTabs(lista)).toEqual(TABS.map((t) => t.id));
      for (const tab of TABS) {
        for (const section of tab.sections) {
          expect(secaoPermitida(lista, tab.id, section.id)).toBe(true);
        }
      }
    }
  });

  it('General is always visible, even when not listed', () => {
    expect(visibleTabs(['about'])).toEqual([GENERAL, ABOUT]);
    expect(secaoPermitida(['about'], GENERAL, 'appearance')).toBe(true);
  });

  it.each<[string, SettingsTab, string[]]>([
    ['chat', CHAT, ['sending', 'messages', 'conversations', 'prompts']],
    ['commands', CHAT, ['commands']],
    ['speech', SPEECH, ['stt', 'tts']],
    ['personalization', DATA, ['memory']],
    ['data', DATA, ['data', 'apiKeys', 'danger']],
    ['balance', ACCOUNT, ['billing']],
    ['account', ACCOUNT, ['profile', 'security', 'danger']],
    ['about', ABOUT, ['about']],
  ])('old id "%s" maps to the right sections', (id, tab, sections) => {
    const meta = TABS.find((t) => t.id === tab)!;
    const allowed = meta.sections.filter((s) => secaoPermitida([id], tab, s.id)).map((s) => s.id);
    expect(allowed).toEqual(sections);
    /* No other tab (besides General) leaks in. */
    expect(visibleTabs([id])).toEqual([GENERAL, tab]);
  });

  it('keeps the balance hidden for whoever listed only general and account', () => {
    expect(secaoPermitida(['general', 'account'], ACCOUNT, 'billing')).toBe(false);
    expect(secaoPermitida(['general', 'account'], ACCOUNT, 'profile')).toBe(true);
  });

  it('accepts the new "tab.section" form', () => {
    expect(secaoPermitida(['data.memory'], DATA, 'memory')).toBe(true);
    expect(secaoPermitida(['data.memory'], DATA, 'danger')).toBe(false);
    expect(visibleTabs(['data.memory'])).toEqual([GENERAL, DATA]);
  });

  it('ignores unknown ids', () => {
    expect(visibleTabs(['nope'])).toEqual([GENERAL]);
  });

  it('every old SettingsTabValues id of the dialog has a translation', () => {
    for (const id of [
      'general',
      'chat',
      'commands',
      'speech',
      'personalization',
      'data',
      'balance',
      'account',
      'about',
    ]) {
      expect(SECOES_LEGADAS[id]?.length).toBeGreaterThan(0);
    }
  });

  it('search does not surface a hidden section', () => {
    const localize = (key: string) => key;
    const ids = (lista?: string[]) =>
      filterSettings(registry, 'com_', { ...ctx, settingsTabs: lista }, localize).map(
        (r) => r.entry.id,
      );

    expect(ids(undefined)).toContain('atCommand');
    expect(ids(['general', 'chat'])).not.toContain('atCommand');
    expect(ids(['general', 'chat'])).toContain('autoScroll');
    expect(ids(['general', 'commands'])).toContain('atCommand');
    expect(ids(['general', 'account'])).not.toContain('tokenCredits');
    expect(ids(['general'])).toContain('theme');
  });
});

describe('Account › Billing in budget mode', () => {
  const billing = (over: Partial<SettingsContextValue>) =>
    registry
      .filter((e) => e.tab === ACCOUNT && e.section === 'billing')
      .filter((e) => !e.show || e.show({ ...ctx, ...over }))
      .map((e) => e.id);

  it('budget mode: only the budget summary (no credits, no auto-refill)', () => {
    expect(billing({ budgetMode: true })).toEqual(['budget']);
  });

  it('no budget: the upstream credits and auto-refill', () => {
    expect(billing({ budgetMode: false })).toEqual(['tokenCredits', 'autoRefill']);
    expect(billing({ budgetMode: undefined })).toEqual(['tokenCredits', 'autoRefill']);
  });

  it('balance off: nothing', () => {
    expect(billing({ balanceEnabled: false, budgetMode: true })).toEqual([]);
  });
});

/* AI Hub: aba sem nenhuma entrada visível não aparece (antes, `['balance']` com o saldo
 * desligado deixava a aba Conta vazia na barra lateral). */
describe('abaVisivel', () => {
  const meta = (id: SettingsTab) => TABS.find((t) => t.id === id)!;
  const ctxCom = (over: Partial<SettingsContextValue>): SettingsContextValue => ({
    ...ctx,
    ...over,
  });

  it("['balance'] com o saldo desligado: a aba Conta some", () => {
    const semSaldo = ctxCom({ balanceEnabled: false, settingsTabs: ['balance'] });
    expect(abaVisivel(meta(ACCOUNT), semSaldo, registry)).toBe(false);
  });

  it("['balance'] com o saldo ligado: a aba Conta aparece", () => {
    const comSaldo = ctxCom({ balanceEnabled: true, settingsTabs: ['balance'] });
    expect(abaVisivel(meta(ACCOUNT), comSaldo, registry)).toBe(true);
  });

  it('Geral aparece sempre', () => {
    expect(abaVisivel(meta(GENERAL), ctxCom({ settingsTabs: ['about'] }), registry)).toBe(true);
  });

  it('o `show` da própria aba continua valendo', () => {
    expect(abaVisivel(meta(ABOUT), ctxCom({ aboutEnabled: false }), registry)).toBe(false);
  });

  it('sem lista configurada, toda aba com entrada visível aparece', () => {
    /** A aba Langfuse (v0.8.8) só existe para quem pode gerir a conexão. */
    const tudo = ctxCom({ settingsTabs: undefined, langfuseConnectionAccess: true });
    expect(TABS.filter((t) => abaVisivel(t, tudo, registry)).map((t) => t.id)).toEqual(
      TABS.map((t) => t.id),
    );
  });

  it('sem acesso à conexão do Langfuse, a aba Langfuse não aparece', () => {
    const semAcesso = ctxCom({ settingsTabs: undefined, langfuseConnectionAccess: false });
    const visiveis = TABS.filter((t) => abaVisivel(t, semAcesso, registry)).map((t) => t.id);
    expect(visiveis).not.toContain('langfuse');
    expect(visiveis).toContain('general');
  });

  it('com lista configurada, a aba Langfuse só aparece se a lista a nomear', () => {
    const base = { langfuseConnectionAccess: true };
    const langfuse = TABS.find((t) => t.id === 'langfuse') as TabMeta;
    expect(
      abaVisivel(langfuse, ctxCom({ ...base, settingsTabs: ['general', 'chat'] }), registry),
    ).toBe(false);
    expect(
      abaVisivel(
        langfuse,
        ctxCom({ ...base, settingsTabs: ['general', 'langfuse.langfuse'] }),
        registry,
      ),
    ).toBe(true);
  });
});
