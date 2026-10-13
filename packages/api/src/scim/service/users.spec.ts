import { logger } from '@librechat/data-schemas';
import type { ScimUserRecord } from '../mappers/user';
import { createScimUserService } from './users';
import { ScimError } from '../errors';

const BASE = 'https://host/scim/v2';

function makeDeps(seed: Array<ScimUserRecord & { _id: string }> = []) {
  const store = new Map(seed.map((u) => [u._id, { ...u }]));
  let nextId = 100;
  const matches = (u: ScimUserRecord, q: Record<string, unknown>) =>
    Object.entries(q).every(([k, v]) => (u as unknown as Record<string, unknown>)[k] === v);
  return {
    store,
    deps: {
      findUsers: async (q: Record<string, unknown>, skip: number, limit: number) =>
        [...store.values()].filter((u) => matches(u, q)).slice(skip, skip + limit),
      countUsers: async (q: Record<string, unknown>) =>
        [...store.values()].filter((u) => matches(u, q)).length,
      findUserById: async (id: string) => store.get(id) ?? null,
      findOneUser: async (q: Record<string, unknown>) =>
        [...store.values()].find((u) => matches(u, q)) ?? null,
      createUser: async (data: Record<string, unknown>) => {
        const record = { _id: String(nextId++), ...data } as ScimUserRecord & { _id: string };
        store.set(record._id, record);
        return record;
      },
      updateUser: async (id: string, data: Record<string, unknown>) => {
        const cur = store.get(id);
        if (!cur) {
          return null;
        }
        const updated = { ...cur, ...data } as ScimUserRecord & { _id: string };
        store.set(id, updated);
        return updated;
      },
    },
  };
}

describe('scim user service', () => {
  const originalProvider = process.env.SCIM_USER_PROVIDER;
  let warnSpy: jest.SpyInstance;
  let infoSpy: jest.SpyInstance;

  beforeEach(() => {
    // Silencia o transporte do winston no output do teste — e permite afirmar
    // sobre o aviso, que é a única pista quando um deploy erra o provider.
    warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => logger);
  });

  afterEach(() => {
    warnSpy.mockRestore();
    infoSpy.mockRestore();
    if (originalProvider === undefined) {
      delete process.env.SCIM_USER_PROVIDER;
    } else {
      process.env.SCIM_USER_PROVIDER = originalProvider;
    }
  });

  /**
   * O `provider` diz por qual método a pessoa AUTENTICA — e o SCIM não tem como
   * saber isso: o payload de provisionamento não carrega protocolo algum.
   * Fixá-lo em 'openid' quebrou um tenant que usa SAML: os usuários entravam no
   * banco como 'openid' e o samlStrategy os rejeitava com AUTH_FAILED, porque
   * ele exige `user.provider === 'saml'`.
   */
  it('create: stamps the provider configured for the deployment', async () => {
    process.env.SCIM_USER_PROVIDER = 'saml';
    const { deps, store } = makeDeps();
    const svc = createScimUserService(deps);

    const { resource } = await svc.create({ userName: 'ana@empresa.com' }, BASE);

    const stored = store.get(resource.id) as unknown as Record<string, unknown>;
    expect(stored.provider).toBe('saml');
  });

  it('create: falls back to openid when no provider is configured', async () => {
    delete process.env.SCIM_USER_PROVIDER;
    const { deps, store } = makeDeps();
    const svc = createScimUserService(deps);

    const { resource } = await svc.create({ userName: 'bob@empresa.com' }, BASE);

    const stored = store.get(resource.id) as unknown as Record<string, unknown>;
    expect(stored.provider).toBe('openid');
  });

  it('create: rejects a provider that no login strategy implements', async () => {
    process.env.SCIM_USER_PROVIDER = 'sam1'; // typo plausível de 'saml'
    const { deps, store } = makeDeps();
    const svc = createScimUserService(deps);

    const { resource } = await svc.create({ userName: 'carla@empresa.com' }, BASE);

    const stored = store.get(resource.id) as unknown as Record<string, unknown>;
    expect(stored.provider).toBe('openid');
    // Cair no default em silêncio é pior que o typo: o cliente ficaria sem
    // conseguir logar e nada no log apontaria para a variável mal escrita.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sam1'));
  });

  it('create: no match creates new user (201)', async () => {
    const { deps } = makeDeps();
    const svc = createScimUserService(deps);
    const { status, resource } = await svc.create(
      { userName: 'Ana@Empresa.com', externalId: 'oid-1', displayName: 'Ana' },
      BASE,
    );
    expect(status).toBe(201);
    expect(resource.userName).toBe('ana@empresa.com');
    expect(resource.externalId).toBe('oid-1');
  });

  it('create: matches existing by email and links externalId (200)', async () => {
    const { deps, store } = makeDeps([
      { _id: 'u1', email: 'ana@empresa.com', name: 'Ana', active: true },
    ]);
    const svc = createScimUserService(deps);
    const { status, resource } = await svc.create(
      { userName: 'ana@empresa.com', externalId: 'oid-1' },
      BASE,
    );
    expect(status).toBe(200);
    expect(resource.id).toBe('u1');
    expect(store.get('u1')?.idOnTheSource).toBe('oid-1');
  });

  /**
   * Ordem inversa da duplicata: a pessoa já entrou por SAML antes de ser
   * provisionada. A conta existente ficou com `email` = claim `mail` e
   * `samlId` = Name ID (o UPN). O SCIM chega com `userName` = UPN, não casa
   * nem por externalId nem por email, e criaria a segunda conta.
   */
  it('create: matches existing SAML account whose samlId equals the incoming userName (200)', async () => {
    const { deps, store } = makeDeps([
      {
        _id: 'saml-1',
        email: 'brunofeliciano@tnb.com.br',
        name: 'Bruno Feliciano',
        active: true,
        samlId: 'bfeliciano@tnb.com.br',
      } as ScimUserRecord & { _id: string },
    ]);
    const svc = createScimUserService(deps);
    const { status, resource } = await svc.create(
      { userName: 'bfeliciano@tnb.com.br', externalId: 'bfeliciano' },
      BASE,
    );
    expect(status).toBe(200);
    expect(resource.id).toBe('saml-1');
    expect(store.size).toBe(1);
  });

  it('create: conflicting email owned by different externalId → 409', async () => {
    const { deps } = makeDeps([
      { _id: 'u1', email: 'ana@empresa.com', idOnTheSource: 'other-oid', active: true },
    ]);
    const svc = createScimUserService(deps);
    await expect(
      svc.create({ userName: 'ana@empresa.com', externalId: 'oid-1' }, BASE),
    ).rejects.toMatchObject({ status: 409, scimType: 'uniqueness' });
  });

  it('create: USER_LIMIT_REACHED → SCIM 403', async () => {
    const { deps } = makeDeps();
    deps.createUser = async () => {
      const err = new Error('USER_LIMIT_REACHED') as Error & { code?: string };
      err.code = 'USER_LIMIT_REACHED';
      throw err;
    };
    const svc = createScimUserService(deps);
    await expect(svc.create({ userName: 'x@y.z' }, BASE)).rejects.toMatchObject({ status: 403 });
  });

  it('deactivate clears sessions and patch active=true reactivates', async () => {
    const { deps, store } = makeDeps([{ _id: 'u1', email: 'a@b.c', active: true }]);
    const svc = createScimUserService(deps);
    await svc.deactivate('u1');
    expect(store.get('u1')?.active).toBe(false);
    expect((store.get('u1') as { refreshToken?: unknown[] }).refreshToken).toEqual([]);
    const resource = await svc.patch(
      'u1',
      [{ op: 'replace', path: 'active', value: 'True' }],
      BASE,
    );
    expect(resource.active).toBe(true);
  });

  it('get: unknown id → 404', async () => {
    const svc = createScimUserService(makeDeps().deps);
    await expect(svc.get('nope', BASE)).rejects.toBeInstanceOf(ScimError);
  });

  it('list: filter userName eq + pagination 1-based', async () => {
    const { deps } = makeDeps([
      { _id: 'u1', email: 'a@b.c', active: true },
      { _id: 'u2', email: 'x@y.z', active: true },
    ]);
    const svc = createScimUserService(deps);
    const page = await svc.list({ filter: 'userName eq "x@y.z"', baseUrl: BASE });
    expect(page.totalResults).toBe(1);
    expect(page.Resources[0].id).toBe('u2');
    const all = await svc.list({ startIndex: 2, count: 1, baseUrl: BASE });
    expect(all.startIndex).toBe(2);
    expect(all.Resources).toHaveLength(1);
  });
});
