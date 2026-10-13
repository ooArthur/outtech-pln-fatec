import { logger } from '@librechat/data-schemas';
import { ioredisClient } from '../cache';

/** Três batidas perdidas (o chat bate a cada 30 s). */
export const PRESENCE_TTL_MS = 90_000;

/** Balde de quem não tem empresa — visível, nunca omitido. */
export const NO_TENANT_BUCKET = '__none__';

/** Só os comandos de sorted set que a presença usa. */
export interface PresenceRedis {
  zadd(...args: (string | number)[]): Promise<unknown>;
  zremrangebyscore(key: string, min: string | number, max: string | number): Promise<unknown>;
  zcount(key: string, min: string | number, max: string | number): Promise<number>;
}

export interface PresenceDeps {
  /** `null` quando o deploy não tem Redis — leitura vira "indisponível". */
  client: PresenceRedis | null;
  keyPrefix: string;
}

export function presenceKey(tenantId: string | null, prefix: string): string {
  const bucket = tenantId || NO_TENANT_BUCKET;
  return prefix ? `${prefix}:presence:${bucket}` : `presence:${bucket}`;
}

/**
 * Única fonte de `PresenceDeps` para as rotas de presença (`/api/presence` e
 * `/api/admin/presence`).
 *
 * `ioredisClient` já é construído com `keyPrefix: '${REDIS_KEY_PREFIX}::'`
 * (`packages/api/src/cache/redisClients.ts`) — o prefixo é aplicado
 * automaticamente pelo próprio client em toda chamada. Repassar
 * `cacheConfig.REDIS_KEY_PREFIX` aqui para `presenceKey` prefixaria a chave
 * DUAS vezes (`prefix::prefix:presence:empresa-a`). Uma leitura em uma chave com o
 * prefixo duplicado erroneamente dá `zcount` sobre um set inexistente e
 * devolve `0` — não `null` —, e o painel afirmaria "ninguém online" para uma
 * empresa que existe, exatamente o resultado que o design proíbe. Por isso
 * `keyPrefix` fica vazio aqui: quem prefixa é o client.
 *
 * Duas rotas montavam este objeto à mão; um único ponto evita que elas
 * divirjam de novo.
 */
export function getPresenceDeps(): PresenceDeps {
  // `ioredisClient` (ioredis `Redis | Cluster`) exposes zadd/zremrangebyscore/zcount
  // with the same runtime behaviour as `PresenceRedis`, but with richer overloads
  // (variadic callback signatures) than the narrow interface presence needs.
  return { client: ioredisClient as unknown as PresenceRedis | null, keyPrefix: '' };
}

/**
 * Grava a batida. O membro é o userId só para deduplicar abas simultâneas da
 * mesma pessoa — a identidade nunca sai daqui, a API expõe contagem.
 *
 * Sorted set em vez de uma chave SETEX por usuário para que a leitura seja
 * ZCOUNT (O(log n)) em vez de SCAN varrendo o keyspace: com 100 usuários dá na
 * mesma, com 10 mil não dá.
 *
 * Presença é telemetria: nunca deve lançar excepções ao chamador, mesmo que
 * Redis falhe (timeout, reset de conexão, failover). O erro é engolido — não
 * pode propagar —, mas registrado em `warn` (não `debug`): produção não liga
 * `DEBUG_LOGGING`, então uma escrita quebrada (réplica read-only pós-failover,
 * `MISCONF`, OOM) desapareceria de vez. Nesse cenário parcial (`ZADD` falha,
 * `ZCOUNT` continua respondendo) o painel mostraria "0 online" em vez de
 * "indisponível" e nada, em lugar nenhum, registraria a causa — `warn` é a
 * única forma de alguém achar esta linha num runbook via grep.
 */
export async function recordHeartbeat(
  deps: PresenceDeps,
  params: { userId: string; tenantId: string | null; now: number },
): Promise<void> {
  if (!deps.client) {
    return;
  }
  const key = presenceKey(params.tenantId, deps.keyPrefix);
  try {
    await deps.client.zadd(key, params.now, params.userId);
    await deps.client.zremrangebyscore(key, '-inf', params.now - PRESENCE_TTL_MS);
  } catch (error) {
    // Presença é telemetria e não pode falhar ao chamador. Redis transiente é esperado.
    logger.warn('[presence] Redis write failed (expected transient)', {
      userId: params.userId,
      tenantId: params.tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function countOnline(
  deps: PresenceDeps,
  params: { tenantId: string | null; now: number },
): Promise<number | null> {
  if (!deps.client) {
    return null;
  }
  const key = presenceKey(params.tenantId, deps.keyPrefix);
  return deps.client.zcount(key, params.now - PRESENCE_TTL_MS, '+inf');
}

export async function countOnlineByTenant(
  deps: PresenceDeps,
  params: { tenantIds: (string | null)[]; now: number },
): Promise<Record<string, number> | null> {
  if (!deps.client) {
    return null;
  }
  const entries = await Promise.all(
    params.tenantIds.map(async (tenantId) => {
      const count = await countOnline(deps, { tenantId, now: params.now });
      return [tenantId || NO_TENANT_BUCKET, count ?? 0] as const;
    }),
  );
  return Object.fromEntries(entries);
}
