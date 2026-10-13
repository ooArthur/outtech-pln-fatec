import type { PresenceDeps, PresenceRedis } from './store';
import {
  presenceKey,
  recordHeartbeat,
  countOnline,
  countOnlineByTenant,
  getPresenceDeps,
  PRESENCE_TTL_MS,
} from './store';

/** Duplo de Redis com só os comandos de sorted set que usamos. */
function fakeRedis(): PresenceRedis & { data: Map<string, Map<string, number>> } {
  const data = new Map<string, Map<string, number>>();
  return {
    data,
    async zadd(...args: (string | number)[]) {
      const [key, score, member] = args as [string, number, string];
      const set = data.get(key) ?? new Map<string, number>();
      set.set(member, score);
      data.set(key, set);
      return 1;
    },
    async zremrangebyscore(key: string, _min: string | number, max: string | number) {
      const set = data.get(key);
      if (!set) return 0;
      for (const [member, score] of set) {
        if (score <= Number(max)) set.delete(member);
      }
      return 1;
    },
    async zcount(key: string, min: string | number, _max: string | number) {
      const set = data.get(key);
      if (!set) return 0;
      return [...set.values()].filter((score) => score >= Number(min)).length;
    },
  };
}

const deps = (client: PresenceRedis | null): PresenceDeps => ({ client, keyPrefix: 'test-prod' });

describe('presenceKey', () => {
  it('separa por empresa e respeita o prefixo do deploy', () => {
    expect(presenceKey('tnb', 'test-prod')).toBe('test-prod:presence:tnb');
  });

  it('usa um balde próprio para quem não tem empresa', () => {
    expect(presenceKey(null, 'test-prod')).toBe('test-prod:presence:__none__');
  });

  it('funciona sem prefixo', () => {
    expect(presenceKey('tnb', '')).toBe('presence:tnb');
  });
});

describe('recordHeartbeat e countOnline', () => {
  it('conta uma pessoa uma vez, mesmo com várias batidas', async () => {
    const redis = fakeRedis();
    const now = 1_000_000;
    await recordHeartbeat(deps(redis), { userId: 'u1', tenantId: 'tnb', now });
    await recordHeartbeat(deps(redis), { userId: 'u1', tenantId: 'tnb', now: now + 1000 });

    expect(await countOnline(deps(redis), { tenantId: 'tnb', now: now + 2000 })).toBe(1);
  });

  it('não conta quem parou de bater há mais que o TTL', async () => {
    const redis = fakeRedis();
    const now = 1_000_000;
    await recordHeartbeat(deps(redis), { userId: 'u1', tenantId: 'tnb', now });

    const later = now + PRESENCE_TTL_MS + 1;
    expect(await countOnline(deps(redis), { tenantId: 'tnb', now: later })).toBe(0);
  });

  it('não mistura empresas', async () => {
    const redis = fakeRedis();
    const now = 1_000_000;
    await recordHeartbeat(deps(redis), { userId: 'u1', tenantId: 'tnb', now });
    await recordHeartbeat(deps(redis), { userId: 'u2', tenantId: 'tna', now });

    expect(await countOnline(deps(redis), { tenantId: 'tnb', now })).toBe(1);
    expect(await countOnline(deps(redis), { tenantId: 'tna', now })).toBe(1);
  });

  /* Zero e "não sei" são coisas diferentes: sem Redis a leitura devolve null
   * para a UI poder dizer "indisponível" em vez de "ninguém online". */
  it('devolve null quando não há Redis', async () => {
    expect(await countOnline(deps(null), { tenantId: 'tnb', now: 1 })).toBeNull();
  });

  it('não estoura ao gravar sem Redis', async () => {
    await expect(
      recordHeartbeat(deps(null), { userId: 'u1', tenantId: 'tnb', now: 1 }),
    ).resolves.toBeUndefined();
  });

  it('agrega por empresa numa chamada só', async () => {
    const redis = fakeRedis();
    const now = 1_000_000;
    await recordHeartbeat(deps(redis), { userId: 'u1', tenantId: 'tnb', now });
    await recordHeartbeat(deps(redis), { userId: 'u2', tenantId: 'tnb', now });
    await recordHeartbeat(deps(redis), { userId: 'u3', tenantId: null, now });

    const result = await countOnlineByTenant(deps(redis), { tenantIds: ['tnb', 'tna', null], now });
    expect(result).toEqual({ tnb: 2, tna: 0, __none__: 1 });
  });

  it('não estoura quando zadd falha (transiente esperado)', async () => {
    const fakeClient: PresenceRedis = {
      async zadd() {
        throw new Error('Connection reset');
      },
      async zremrangebyscore() {
        return 0;
      },
      async zcount() {
        return 0;
      },
    };
    await expect(
      recordHeartbeat(deps(fakeClient), { userId: 'u1', tenantId: 'tnb', now: 1 }),
    ).resolves.toBeUndefined();
  });

  it('não estoura quando zremrangebyscore falha (transiente esperado)', async () => {
    const fakeClient: PresenceRedis = {
      async zadd() {
        return 1;
      },
      async zremrangebyscore() {
        throw new Error('Timeout');
      },
      async zcount() {
        return 0;
      },
    };
    await expect(
      recordHeartbeat(deps(fakeClient), { userId: 'u1', tenantId: 'tnb', now: 1 }),
    ).resolves.toBeUndefined();
  });
});

describe('getPresenceDeps', () => {
  /**
   * `ioredisClient` já é construído com `keyPrefix: '${REDIS_KEY_PREFIX}::'`
   * (redisClients.ts) — o client aplica o prefixo sozinho em toda chamada.
   * Se `getPresenceDeps` devolvesse `cacheConfig.REDIS_KEY_PREFIX` de novo
   * aqui, `presenceKey` prefixaria a chave DUAS vezes
   * (`prefix::prefix:presence:tnb`), e uma leitura numa chave errada faz
   * `zcount` sobre um set vazio — devolve `0`, não `null`, o "ninguém online"
   * confiante que o design proíbe.
   */
  it('não repassa REDIS_KEY_PREFIX de novo — quem prefixa é o client', () => {
    const deps = getPresenceDeps();
    expect(deps.keyPrefix).toBe('');
  });
});
