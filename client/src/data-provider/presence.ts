import { useEffect, useRef } from 'react';
import { request, apiBaseUrl } from 'librechat-data-provider';

export const PRESENCE_INTERVAL_MS = 30_000;

/**
 * Bate presença enquanto a aba está visível.
 *
 * Só com a aba visível de propósito: uma aba esquecida no navegador contaria
 * como pessoa online por dias, e o número perderia sentido.
 *
 * Usa `request.post` (de `librechat-data-provider`) em vez de `fetch` cru:
 * este chat autentica via Bearer token injetado por um interceptor axios, não
 * por cookie — um `fetch` sem esse interceptor chegaria sem Authorization e
 * `requireJwtAuth` rejeitaria com 401, sem ninguém perceber.
 *
 * É fire-and-forget — falha nunca chega ao usuário nem bloqueia o chat.
 */
export function usePresenceHeartbeat(isAuthenticated = false): void {
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!isAuthenticated) {
      return;
    }

    const beat = () => {
      if (document.visibilityState !== 'visible') {
        return;
      }
      // Sem corpo: o usuário sai sempre do JWT no backend, nunca de payload do cliente.
      request.post(`${apiBaseUrl()}/api/presence`).catch(() => undefined);
    };

    beat();
    intervalRef.current = setInterval(beat, PRESENCE_INTERVAL_MS);

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  }, [isAuthenticated]);
}
