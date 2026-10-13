import { toScimUser, fromScimUser, coerceScimBoolean } from './user';
import { toScimGroup, fromScimGroup } from './group';
import { ScimError } from '../errors';

const BASE = 'https://host/scim/v2';

describe('user mapper', () => {
  it('round-trips a user and never leaks sensitive fields', () => {
    const resource = toScimUser(
      {
        _id: '665f1',
        email: 'ana@empresa.com',
        name: 'Ana Souza',
        idOnTheSource: 'oid-123',
        active: true,
        // campos sensíveis presentes no doc não podem vazar:
        password: 'hash',
        totpSecret: 'x',
        refreshToken: [{ refreshToken: 'r' }],
      } as never,
      BASE,
    );
    expect(resource).toEqual({
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      id: '665f1',
      externalId: 'oid-123',
      userName: 'ana@empresa.com',
      displayName: 'Ana Souza',
      name: { formatted: 'Ana Souza' },
      emails: [{ value: 'ana@empresa.com', primary: true }],
      active: true,
      meta: expect.objectContaining({ resourceType: 'User', location: `${BASE}/Users/665f1` }),
    });
    expect(JSON.stringify(resource)).not.toContain('hash');
  });

  it('treats missing active as true (legacy users)', () => {
    const r = toScimUser({ _id: '1', email: 'a@b.c' }, BASE);
    expect(r.active).toBe(true);
  });

  it('fromScimUser normalizes Entra string booleans and lowercases userName', () => {
    const data = fromScimUser({
      userName: 'Ana@Empresa.COM',
      externalId: 'oid-1',
      displayName: 'Ana',
      active: 'False',
    });
    expect(data).toEqual({
      email: 'ana@empresa.com',
      name: 'Ana',
      idOnTheSource: 'oid-1',
      active: false,
    });
  });

  it('fromScimUser requires userName', () => {
    expect(() => fromScimUser({ active: true })).toThrow(ScimError);
  });

  it('coerceScimBoolean handles "True"/"False"/bool', () => {
    expect(coerceScimBoolean('True')).toBe(true);
    expect(coerceScimBoolean('False')).toBe(false);
    expect(coerceScimBoolean(true)).toBe(true);
  });
});

describe('group mapper', () => {
  it('maps group with members', () => {
    const r = toScimGroup(
      { _id: 'g1', name: 'Vendas', idOnTheSource: 'ext-g1' },
      [{ value: 'u1', display: 'Ana' }],
      BASE,
    );
    expect(r.displayName).toBe('Vendas');
    expect(r.members).toEqual([{ value: 'u1', display: 'Ana' }]);
    expect(r.meta.location).toBe(`${BASE}/Groups/g1`);
  });

  it('honors excludeMembers (Entra excludedAttributes=members)', () => {
    const r = toScimGroup({ _id: 'g1', name: 'V' }, [{ value: 'u1' }], BASE, {
      excludeMembers: true,
    });
    expect(r.members).toEqual([]);
  });

  it('fromScimGroup extracts member values and requires displayName', () => {
    expect(
      fromScimGroup({ displayName: 'V', members: [{ value: 'u1' }, { value: 'u2' }] }),
    ).toEqual({ name: 'V', idOnTheSource: undefined, memberValues: ['u1', 'u2'] });
    expect(() => fromScimGroup({ members: [] })).toThrow(ScimError);
  });
});
