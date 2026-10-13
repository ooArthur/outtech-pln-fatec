/**
 * AI Hub — `interface.settingsTabs` (white-label) on top of the upstream settings
 * registry (v0.8.7).
 *
 * Before v0.8.7 the dialog had one tab per area and `settingsTabs` listed the tabs to
 * show. Upstream turned Commands, Personalization and Balance into SECTIONS of other
 * tabs, so the filter is now applied per section and the old ids are translated:
 * whoever had `['general', 'account']` still does not see the balance (it used to be a
 * tab of its own), and `['general', 'commands']` shows only Chat › Commands.
 *
 * Rules: absent/empty list = everything (default of any deploy that does not configure
 * it); General is always visible (initial tab: without it the dialog would open empty);
 * besides the old ids, `tab.section` (e.g. `chat.commands`) is accepted.
 */
import { SettingsTabValues } from 'librechat-data-provider';
import type { SectionId, SettingEntry, SettingsContextValue, SettingsTab, TabMeta } from './types';
import { TABS } from './types';

const { GENERAL, CHAT, SPEECH, DATA, ACCOUNT, ABOUT } = SettingsTabValues;

type Grant = [SettingsTab, SectionId | '*'];

/** Old `interface.settingsTabs` ids → sections of the new registry. */
export const SECOES_LEGADAS: Record<string, Grant[]> = {
  [SettingsTabValues.GENERAL]: [[GENERAL, '*']],
  [SettingsTabValues.CHAT]: [
    [CHAT, 'sending'],
    [CHAT, 'messages'],
    [CHAT, 'conversations'],
    [CHAT, 'prompts'],
  ],
  [SettingsTabValues.COMMANDS]: [[CHAT, 'commands']],
  [SettingsTabValues.SPEECH]: [[SPEECH, '*']],
  [SettingsTabValues.PERSONALIZATION]: [[DATA, 'memory']],
  [SettingsTabValues.DATA]: [
    [DATA, 'data'],
    [DATA, 'apiKeys'],
    [DATA, 'danger'],
  ],
  [SettingsTabValues.BALANCE]: [[ACCOUNT, 'billing']],
  [SettingsTabValues.ACCOUNT]: [
    [ACCOUNT, 'profile'],
    [ACCOUNT, 'security'],
    [ACCOUNT, 'danger'],
  ],
  [SettingsTabValues.ABOUT]: [[ABOUT, '*']],
};

function grantsOf(item: string): Grant[] {
  const legacy = SECOES_LEGADAS[item];
  if (legacy) {
    return legacy;
  }
  const dot = item.indexOf('.');
  if (dot > 0) {
    return [[item.slice(0, dot) as SettingsTab, item.slice(dot + 1) as SectionId]];
  }
  return [];
}

/** May `section` of `tab` be shown under the configured `settingsTabs`? */
export function secaoPermitida(
  lista: string[] | undefined,
  tab: SettingsTab,
  section: SectionId,
): boolean {
  if (!lista?.length || tab === GENERAL) {
    return true;
  }
  return lista.some((item) =>
    grantsOf(item).some(([t, s]) => t === tab && (s === '*' || s === section)),
  );
}

/** A tab is shown when at least one of its sections is allowed. */
export function abaPermitida(lista: string[] | undefined, tab: SettingsTab): boolean {
  if (!lista?.length || tab === GENERAL) {
    return true;
  }
  const meta = TABS.find((t) => t.id === tab);
  return (meta?.sections ?? []).some((section) => secaoPermitida(lista, tab, section.id));
}

/**
 * A aba aparece na barra lateral? Além do `show` da própria aba e do `settingsTabs`,
 * exige ao menos UMA entrada visível numa seção permitida: `['balance']` com o saldo
 * desligado, por exemplo, permitia a aba Conta sem nada para mostrar dentro (no desenho
 * antigo a aba Saldo simplesmente sumia). Geral fica sempre: é a aba inicial.
 */
export function abaVisivel(
  tab: TabMeta,
  ctx: SettingsContextValue,
  entries: readonly SettingEntry[],
): boolean {
  if (tab.show && !tab.show(ctx)) {
    return false;
  }
  if (tab.id === GENERAL) {
    return true;
  }
  if (!abaPermitida(ctx.settingsTabs, tab.id)) {
    return false;
  }
  return entries.some(
    (entry) =>
      entry.tab === tab.id &&
      secaoPermitida(ctx.settingsTabs, tab.id, entry.section) &&
      (!entry.show || entry.show(ctx)),
  );
}
