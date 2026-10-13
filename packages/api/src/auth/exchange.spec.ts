import crypto from 'crypto';
import { Keyv } from 'keyv';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const KeyvRedis = require('@keyv/redis').default as typeof import('@keyv/redis').default;
import type { IUser } from '@librechat/data-schemas';

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
  },
}));

import {
  exchangeAdminCode,
  generateAdminExchangeCode,
  verifyCodeChallenge,
  resolveAdminPanelUrl,
  isAdminPanelRedirect,
} from './exchange';

describe('resolveAdminPanelUrl (URL do painel que vale para o SSO do painel)', () => {
  const original = { url: process.env.ADMIN_PANEL_URL, env: process.env.NODE_ENV };

  afterEach(() => {
    if (original.url === undefined) {
      delete process.env.ADMIN_PANEL_URL;
    } else {
      process.env.ADMIN_PANEL_URL = original.url;
    }
    process.env.NODE_ENV = original.env;
  });

  it('em produção sem a variável, não há painel (nada de localhost)', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.ADMIN_PANEL_URL;
    expect(resolveAdminPanelUrl()).toBeUndefined();
  });

  it('em produção, variável só com espaços conta como ausente', () => {
    process.env.NODE_ENV = 'production';
    process.env.ADMIN_PANEL_URL = '   ';
    expect(resolveAdminPanelUrl()).toBeUndefined();
  });

  it('em produção com a variável, usa a variável', () => {
    process.env.NODE_ENV = 'production';
    process.env.ADMIN_PANEL_URL = 'https://painel.example.com';
    expect(resolveAdminPanelUrl()).toBe('https://painel.example.com');
  });

  it.each(['development', 'test'])('em %s sem a variável, mantém o default local', (env) => {
    process.env.NODE_ENV = env;
    delete process.env.ADMIN_PANEL_URL;
    expect(resolveAdminPanelUrl()).toBe('http://localhost:3000');
  });
});

describe('isAdminPanelRedirect', () => {
  it('é redirect do painel quando a origem é a do painel e não a do chat', () => {
    expect(
      isAdminPanelRedirect(
        'https://painel.example.com/auth/openid/callback',
        'https://painel.example.com',
        'https://chat.example.com',
      ),
    ).toBe(true);
  });

  it('não é quando o destino é o próprio chat', () => {
    expect(
      isAdminPanelRedirect(
        'https://chat.example.com',
        'https://painel.example.com',
        'https://chat.example.com',
      ),
    ).toBe(false);
  });
});

describe('admin OAuth code exchange', () => {
  const user = {
    _id: 'user123',
    email: 'admin@example.com',
    name: 'Admin User',
    username: 'admin',
    role: 'ADMIN',
    provider: 'openid',
  } as unknown as IUser;

  // PKCE is mandatory: every successful exchange needs a stored challenge and a
  // matching verifier. Shared across the origin/one-time-use suites below.
  const codeVerifier = crypto.randomBytes(32).toString('hex');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('hex');

  const createCache = () => ({ cache: new Keyv() });

  describe('origin binding', () => {
    it('exchanges code when request origin matches generated origin', async () => {
      const { cache } = createCache();
      const exchangeCode = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        'refresh-token',
        'https://admin.example.com',
        codeChallenge,
      );

      const result = await exchangeAdminCode(
        cache,
        exchangeCode,
        'https://admin.example.com',
        codeVerifier,
      );

      expect(result).not.toBeNull();
      expect(result!.token).toBe('jwt-token');
      expect(result!.refreshToken).toBe('refresh-token');
      expect(result!.user.email).toBe('admin@example.com');
    });

    it('rejects code exchange when request origin does not match generated origin', async () => {
      const { cache } = createCache();
      const exchangeCode = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        'refresh-token',
        'https://admin.example.com',
        codeChallenge,
      );

      const result = await exchangeAdminCode(
        cache,
        exchangeCode,
        'https://evil.example.com',
        codeVerifier,
      );

      expect(result).toBeNull();
      await expect(cache.get(exchangeCode)).resolves.toBeUndefined();
    });

    it('rejects code exchange when origin is stored but request has no origin', async () => {
      const { cache } = createCache();
      const exchangeCode = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        'refresh-token',
        'https://admin.example.com',
        codeChallenge,
      );

      const result = await exchangeAdminCode(cache, exchangeCode, undefined, codeVerifier);

      expect(result).toBeNull();
    });

    it('allows exchange when no origin was stored (backward compat)', async () => {
      const { cache } = createCache();
      const exchangeCode = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        'refresh-token',
        undefined,
        codeChallenge,
      );

      const result = await exchangeAdminCode(
        cache,
        exchangeCode,
        'https://any-origin.com',
        codeVerifier,
      );

      expect(result).not.toBeNull();
      expect(result!.token).toBe('jwt-token');
    });
  });

  describe('one-time use', () => {
    it('rejects code that has already been used', async () => {
      const { cache } = createCache();
      const exchangeCode = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        'refresh-token',
        'https://admin.example.com',
        codeChallenge,
      );

      const firstAttempt = await exchangeAdminCode(
        cache,
        exchangeCode,
        'https://admin.example.com',
        codeVerifier,
      );
      const secondAttempt = await exchangeAdminCode(
        cache,
        exchangeCode,
        'https://admin.example.com',
        codeVerifier,
      );

      expect(firstAttempt).not.toBeNull();
      expect(secondAttempt).toBeNull();
    });

    it('allows only one simultaneous exchange with the in-memory cache', async () => {
      const { cache } = createCache();
      const code = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        undefined,
        undefined,
        codeChallenge,
      );

      const results = await Promise.all([
        exchangeAdminCode(cache, code, undefined, codeVerifier),
        exchangeAdminCode(cache, code, undefined, codeVerifier),
      ]);

      expect(results.filter((result) => result?.token === 'jwt-token')).toHaveLength(1);
      expect(results.filter((result) => result === null)).toHaveLength(1);
    });

    it('rejects an entry whose Keyv TTL has expired before redemption', async () => {
      const cache = new Keyv({ ttl: 50 });
      const code = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        undefined,
        undefined,
        codeChallenge,
      );
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 100);
      try {
        await expect(exchangeAdminCode(cache, code, undefined, codeVerifier)).resolves.toBeNull();
      } finally {
        clock.mockRestore();
      }
      await expect(cache.get(code)).resolves.toBeUndefined();
    });

    const createRedisCache = () => {
      const values = new Map<string, string>();
      const client = {
        set: jest.fn(async (key: string, value: string) => {
          values.set(key, value);
          return 'OK';
        }),
        getDel: jest.fn(async (key: string) => {
          const value = values.get(key) ?? null;
          values.delete(key);
          return value;
        }),
      };
      const store = new KeyvRedis();
      Object.defineProperty(store, 'getClient', { value: async () => client });
      const cache = new Keyv(store, { namespace: 'ADMIN_OAUTH_EXCHANGE', ttl: 30_000 });
      store.namespace = 'deployment';
      store.keyPrefixSeparator = '::';
      const onError = jest.fn();
      cache.on('error', onError);
      return { cache, client, values, onError };
    };

    it('uses one prefixed GETDEL per attempt so concurrent Redis exchanges cannot replay', async () => {
      const { cache, client, values } = createRedisCache();
      const code = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        undefined,
        undefined,
        codeChallenge,
      );

      const results = await Promise.all([
        exchangeAdminCode(cache, code, undefined, codeVerifier),
        exchangeAdminCode(cache, code, undefined, codeVerifier),
      ]);

      expect(results.filter((result) => result?.token === 'jwt-token')).toHaveLength(1);
      expect(results.filter((result) => result === null)).toHaveLength(1);
      expect(client.getDel).toHaveBeenCalledTimes(2);
      expect(client.getDel).toHaveBeenCalledWith(`deployment::ADMIN_OAUTH_EXCHANGE:${code}`);
      expect(values.size).toBe(0);
    });

    it('fails closed when Redis cannot consume the code, allowing a later retry', async () => {
      const { cache, client, onError } = createRedisCache();
      const code = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        undefined,
        undefined,
        codeChallenge,
      );
      client.getDel.mockRejectedValueOnce(new Error('Redis unavailable'));

      await expect(exchangeAdminCode(cache, code, undefined, codeVerifier)).rejects.toThrow(
        'Redis unavailable',
      );
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Redis unavailable' }),
      );
      const retry = await exchangeAdminCode(cache, code, undefined, codeVerifier);
      expect(retry).toMatchObject({ token: 'jwt-token' });
      await expect(exchangeAdminCode(cache, code, undefined, codeVerifier)).resolves.toBeNull();
    });
  });

  describe('PKCE verification', () => {
    const codeVerifier = crypto.randomBytes(32).toString('hex');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('hex');

    it('verifyCodeChallenge returns true for matching verifier', () => {
      expect(verifyCodeChallenge(codeVerifier, codeChallenge)).toBe(true);
    });

    it('verifyCodeChallenge returns false for wrong verifier', () => {
      expect(verifyCodeChallenge('wrong-verifier', codeChallenge)).toBe(false);
    });

    it('verifyCodeChallenge handles hex case insensitively (input gate rejects uppercase)', () => {
      const uppercaseChallenge = codeChallenge.toUpperCase();
      // Buffer.from(hex) is case-insensitive, so verification passes at this layer.
      // Uppercase challenges are rejected earlier by PKCE_CHALLENGE_PATTERN (no /i flag).
      expect(verifyCodeChallenge(codeVerifier, uppercaseChallenge)).toBe(true);
    });

    it('exchanges code when valid code_verifier is provided', async () => {
      const { cache } = createCache();
      const exchangeCode = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        'refresh-token',
        'https://admin.example.com',
        codeChallenge,
      );

      const result = await exchangeAdminCode(
        cache,
        exchangeCode,
        'https://admin.example.com',
        codeVerifier,
      );

      expect(result).not.toBeNull();
      expect(result!.token).toBe('jwt-token');
    });

    it('rejects exchange when code_verifier does not match challenge', async () => {
      const { cache } = createCache();
      const exchangeCode = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        'refresh-token',
        'https://admin.example.com',
        codeChallenge,
      );

      const result = await exchangeAdminCode(
        cache,
        exchangeCode,
        'https://admin.example.com',
        'wrong-verifier',
      );

      expect(result).toBeNull();
    });

    it('rejects exchange when challenge stored but no verifier provided', async () => {
      const { cache } = createCache();
      const exchangeCode = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        'refresh-token',
        'https://admin.example.com',
        codeChallenge,
      );

      const result = await exchangeAdminCode(cache, exchangeCode, 'https://admin.example.com');

      expect(result).toBeNull();
    });

    it('rejects exchange when no challenge was stored (PKCE mandatory)', async () => {
      const { cache } = createCache();
      const exchangeCode = await generateAdminExchangeCode(
        cache,
        user,
        'jwt-token',
        'refresh-token',
        'https://admin.example.com',
      );

      // A code minted without a PKCE challenge must not be redeemable, even
      // with the correct origin — this is the interception-resistance guarantee.
      const result = await exchangeAdminCode(cache, exchangeCode, 'https://admin.example.com');

      expect(result).toBeNull();
    });
  });

  describe('isAdminPanelRedirect', () => {
    it('returns true for cross-origin admin callback redirects', () => {
      expect(
        isAdminPanelRedirect(
          'https://admin.example.com/auth/openid/callback',
          'https://admin.example.com',
          'https://chat.example.com',
        ),
      ).toBe(true);
    });

    it('returns true for same-origin callbacks under the admin subpath', () => {
      expect(
        isAdminPanelRedirect(
          'https://chat.example.com/admin/auth/openid/callback',
          'https://chat.example.com/admin',
          'https://chat.example.com',
        ),
      ).toBe(true);
    });

    it('returns false for same-origin callbacks outside the admin subpath', () => {
      expect(
        isAdminPanelRedirect(
          'https://chat.example.com/oauth/openid/callback',
          'https://chat.example.com/admin',
          'https://chat.example.com',
        ),
      ).toBe(false);
    });

    it('does not treat similarly prefixed paths as admin subpaths', () => {
      expect(
        isAdminPanelRedirect(
          'https://chat.example.com/administrator/auth/openid/callback',
          'https://chat.example.com/admin',
          'https://chat.example.com',
        ),
      ).toBe(false);
    });

    it('treats trailing slash variants of admin subpath as equivalent', () => {
      expect(
        isAdminPanelRedirect(
          'https://chat.example.com/admin/auth/openid/callback',
          'https://chat.example.com/admin/',
          'https://chat.example.com',
        ),
      ).toBe(true);
    });

    it('returns true when redirect path exactly matches admin subpath', () => {
      expect(
        isAdminPanelRedirect(
          'https://chat.example.com/admin',
          'https://chat.example.com/admin',
          'https://chat.example.com',
        ),
      ).toBe(true);
    });

    it('returns false for same-origin root admin URL', () => {
      expect(
        isAdminPanelRedirect(
          'https://chat.example.com/auth/openid/callback',
          'https://chat.example.com/',
          'https://chat.example.com',
        ),
      ).toBe(false);
    });
  });

  /**
   * Este payload É o usuário de sessão do painel: o painel grava o objeto como
   * veio e NUNCA o atualiza (`/api/admin/verify` devolve o documento inteiro, mas
   * o painel descarta o corpo e só renova `lastVerified`). Então o que falta aqui
   * falta na sessão para sempre, até o relogin.
   *
   * O defeito que estes testes travam: sem `tenantId`, todo login por SSO chegava
   * ao painel indistinguível de um admin global (`!user.tenantId`), e um admin de
   * empresa via as afordâncias que são só do global. O backend nunca se enganou
   * — ele deriva o ator do JWT — mas a tela sim, e de forma plausível.
   *
   * Critério de aceite: vermelho se qualquer um dos dois campos voltar a ser
   * omitido de `serializeUserForExchange`.
   */
  describe('escopo de empresa do ator', () => {
    const codeVerifier = crypto.randomBytes(32).toString('hex');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('hex');

    const roundTrip = async (actor: Partial<IUser>) => {
      const { cache } = createCache();
      const exchangeCode = await generateAdminExchangeCode(
        cache,
        { ...user, ...actor } as IUser,
        'jwt-token',
        undefined,
        'https://admin.example.com',
        codeChallenge,
      );
      const result = await exchangeAdminCode(
        cache,
        exchangeCode,
        'https://admin.example.com',
        codeVerifier,
      );
      expect(result).not.toBeNull();
      return result!.user;
    };

    it('preserva o `tenantId` do admin de empresa', async () => {
      const serialized = await roundTrip({ tenantId: 'empresa-a', crossTenantRead: false });

      expect(serialized.tenantId).toBe('empresa-a');
      expect(serialized.crossTenantRead).toBe(false);
    });

    it('preserva `crossTenantRead` do admin global pinado numa empresa', async () => {
      /* `tenantId` + `crossTenantRead: true` é o admin global do schema. Perder o
       * segundo campo o rebaixaria a admin de empresa na tela. */
      const serialized = await roundTrip({ tenantId: 'empresa-a', crossTenantRead: true });

      expect(serialized.tenantId).toBe('empresa-a');
      expect(serialized.crossTenantRead).toBe(true);
    });

    it('mantém o admin global sem empresa sem `tenantId`', async () => {
      const serialized = await roundTrip({ tenantId: undefined, crossTenantRead: false });

      expect(serialized.tenantId).toBeUndefined();
    });

    it('normaliza `crossTenantRead` ausente para `false`, não `undefined`', async () => {
      /* O painel testa `crossTenantRead === true`; normalizar aqui evita que a
       * ausência do campo no documento vire um terceiro estado na tela. */
      const serialized = await roundTrip({ tenantId: 'empresa-a', crossTenantRead: undefined });

      expect(serialized.crossTenantRead).toBe(false);
    });
  });
});
