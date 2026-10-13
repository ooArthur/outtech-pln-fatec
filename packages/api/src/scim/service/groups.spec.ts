import { createScimGroupService } from './groups';
import type { ScimGroupRecord } from '../mappers/group';
import { ScimError } from '../errors';

const BASE = 'https://host/scim/v2';

const USERS = [
  { _id: 'u1', name: 'Ana', email: 'ana@b.c', idOnTheSource: 'oid-1' },
  { _id: 'u2', name: 'Bia', email: 'bia@b.c' }, // sem idOnTheSource → memberIds usa _id
];

type StoredGroup = ScimGroupRecord & { _id: string; source?: string; memberIds: string[] };

function makeDeps(seed: Array<ScimGroupRecord & { _id: string; source?: string }> = []) {
  const store = new Map<string, StoredGroup>(
    seed.map((g) => [g._id, { ...g, memberIds: [...(g.memberIds ?? [])] }]),
  );
  let nextId = 500;
  const matches = (g: ScimGroupRecord, q: Record<string, unknown>) =>
    Object.entries(q).every(([k, v]) => (g as unknown as Record<string, unknown>)[k] === v);
  return {
    store,
    deps: {
      findGroups: async (q: Record<string, unknown>, skip: number, limit: number) =>
        [...store.values()].filter((g) => matches(g, q)).slice(skip, skip + limit),
      countGroups: async (q: Record<string, unknown>) =>
        [...store.values()].filter((g) => matches(g, q)).length,
      findGroupById: async (id: string) => store.get(id) ?? null,
      createGroup: async (data: Record<string, unknown>) => {
        const rec: StoredGroup = {
          _id: String(nextId++),
          memberIds: [],
          ...(data as Partial<StoredGroup>),
          name: String(data.name ?? ''),
        };
        store.set(rec._id, rec);
        return rec;
      },
      updateGroup: async (id: string, data: Record<string, unknown>) => {
        const cur = store.get(id);
        if (!cur) {
          return null;
        }
        const updated: StoredGroup = { ...cur, ...(data as Partial<StoredGroup>) };
        store.set(id, updated);
        return updated;
      },
      deleteGroup: async (id: string) => {
        store.delete(id);
      },
      findUsersByMemberIds: async (memberIds: string[]) =>
        USERS.filter((u) => memberIds.includes(u.idOnTheSource ?? '') || memberIds.includes(u._id)),
      findUserById: async (id: string) => USERS.find((u) => u._id === id) ?? null,
    },
  };
}

describe('scim group service', () => {
  it('create with members resolves memberIds convention (idOnTheSource || _id)', async () => {
    const { deps, store } = makeDeps();
    const svc = createScimGroupService(deps);
    const { resource } = await svc.create(
      { displayName: 'Vendas', externalId: 'ext-g1', members: [{ value: 'u1' }, { value: 'u2' }] },
      BASE,
    );
    const stored = store.get(resource.id)!;
    expect(stored.memberIds).toEqual(['oid-1', 'u2']);
    expect((stored as { source?: string }).source).toBe('scim');
    expect(resource.members).toEqual([
      { value: 'u1', display: 'Ana' },
      { value: 'u2', display: 'Bia' },
    ]);
  });

  it('patch add + remove members', async () => {
    const { deps, store } = makeDeps([
      { _id: 'g1', name: 'V', idOnTheSource: 'ext-g1', memberIds: ['oid-1'] },
    ]);
    const svc = createScimGroupService(deps);
    await svc.patch(
      'g1',
      [
        { op: 'add', path: 'members', value: [{ value: 'u2' }] },
        { op: 'remove', path: 'members[value eq "u1"]' },
      ],
      BASE,
    );
    expect(store.get('g1')!.memberIds).toEqual(['u2']);
  });

  it('patch replace members overwrites the list', async () => {
    const { deps, store } = makeDeps([{ _id: 'g1', name: 'V', memberIds: ['oid-1', 'u2'] }]);
    const svc = createScimGroupService(deps);
    await svc.patch('g1', [{ op: 'replace', path: 'members', value: [{ value: 'u1' }] }], BASE);
    expect(store.get('g1')!.memberIds).toEqual(['oid-1']);
  });

  it('patch só de displayName não reenvia memberIds como falsa mudança de membership', async () => {
    const { deps } = makeDeps([{ _id: 'g1', name: 'Antigo', memberIds: ['oid-1'] }]);
    const updateGroup = jest.spyOn(deps, 'updateGroup');
    const svc = createScimGroupService(deps);

    await svc.patch('g1', [{ op: 'replace', path: 'displayName', value: 'Novo' }], BASE);

    expect(updateGroup).toHaveBeenCalledWith('g1', { name: 'Novo' });
  });

  it('get honors excludeMembers', async () => {
    const { deps } = makeDeps([{ _id: 'g1', name: 'V', memberIds: ['oid-1'] }]);
    const svc = createScimGroupService(deps);
    const r = await svc.get('g1', BASE, { excludeMembers: true });
    expect(r.members).toEqual([]);
  });

  /**
   * O Entra guarda em cache o `id` SCIM de cada usuário e o reenvia na
   * sincronização de grupos. Qualquer conta removida depois disso — deprovisionamento
   * normal, fusão de duplicatas, limpeza — vira uma referência obsoleta que ele
   * repete para sempre. Rejeitar o lote inteiro por causa de uma referência morta
   * trava a sincronização do grupo indefinidamente: nenhum membro novo entra, e o
   * Entra fica em backoff eterno. Ignorar o desconhecido e aplicar o resto é o
   * único comportamento que converge.
   */
  it('membro desconhecido é ignorado e os demais são aplicados', async () => {
    const { deps, store } = makeDeps([{ _id: 'g1', name: 'V', memberIds: [] }]);
    const svc = createScimGroupService(deps);
    await svc.patch(
      'g1',
      [{ op: 'add', path: 'members', value: [{ value: 'u1' }, { value: 'fantasma' }] }],
      BASE,
    );
    expect(store.get('g1')!.memberIds).toEqual(['oid-1']);
  });

  it('remoção de membro que já não existe não derruba a operação', async () => {
    const { deps, store } = makeDeps([{ _id: 'g1', name: 'V', memberIds: ['oid-1'] }]);
    const svc = createScimGroupService(deps);
    await svc.patch('g1', [{ op: 'remove', path: 'members[value eq "fantasma"]' }], BASE);
    expect(store.get('g1')!.memberIds).toEqual(['oid-1']);
  });

  /**
   * Substitui o contrato anterior, que devolvia 400 aqui. Ver o comentário em
   * `toMemberIds`: rejeitar deixava o grupo inteiro travado no IdP.
   */
  it('add só com membro desconhecido não falha e deixa o grupo intacto', async () => {
    const { deps, store } = makeDeps([{ _id: 'g1', name: 'V', memberIds: ['oid-1'] }]);
    const svc = createScimGroupService(deps);
    await expect(
      svc.patch('g1', [{ op: 'add', path: 'members', value: [{ value: 'ghost' }] }], BASE),
    ).resolves.toBeDefined();
    expect(store.get('g1')!.memberIds).toEqual(['oid-1']);
  });

  it('remove deletes group; get after → 404', async () => {
    const { deps } = makeDeps([{ _id: 'g1', name: 'V', memberIds: [] }]);
    const svc = createScimGroupService(deps);
    await svc.remove('g1');
    await expect(svc.get('g1', BASE)).rejects.toBeInstanceOf(ScimError);
  });
});
