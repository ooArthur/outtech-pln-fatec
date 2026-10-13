import { createStorageAtom } from './jotai-utils';

/** AI Hub: ligado por padrão (746e594c2) — quem nunca mexeu na opção abre a conversa já na
 *  última mensagem. Preferência salva (ligada ou desligada) continua valendo. */
const DEFAULT_AUTO_SCROLL = true;

/**
 * Whether opening a conversation lands the reader on its newest message.
 * Persisted under the same `autoScroll` key the Recoil atom used, so a stored
 * preference survives the migration.
 */
export const autoScrollAtom = createStorageAtom<boolean>('autoScroll', DEFAULT_AUTO_SCROLL);
