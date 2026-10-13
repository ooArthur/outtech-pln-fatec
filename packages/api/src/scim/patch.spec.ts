import { applyUserPatch, applyGroupPatch } from './patch';
import { ScimError } from './errors';

describe('applyUserPatch', () => {
  it('handles Entra deactivation: Replace path active value "False"', () => {
    expect(applyUserPatch([{ op: 'Replace', path: 'active', value: 'False' }])).toEqual({
      active: false,
    });
  });

  it('handles Okta pathless replace with object value', () => {
    expect(
      applyUserPatch([{ op: 'replace', value: { active: true, displayName: 'Ana S.' } }]),
    ).toEqual({ active: true, name: 'Ana S.' });
  });

  it('maps userName/externalId/name.formatted paths', () => {
    expect(
      applyUserPatch([
        { op: 'replace', path: 'userName', value: 'New@Mail.com' },
        { op: 'replace', path: 'externalId', value: 'ext-9' },
        { op: 'replace', path: 'name.formatted', value: 'Novo Nome' },
      ]),
    ).toEqual({ email: 'new@mail.com', idOnTheSource: 'ext-9', name: 'Novo Nome' });
  });

  it('rejects unsupported ops and sensitive paths', () => {
    expect(() => applyUserPatch([{ op: 'remove', path: 'userName' }])).toThrow(ScimError);
    expect(() => applyUserPatch([{ op: 'replace', path: 'password', value: 'x' }])).toThrow(
      ScimError,
    );
  });

  it('handles real Entra update payload: title ignored, given/family compose name', () => {
    // payload real capturado em prod (Provision on demand, update de usuário existente)
    expect(
      applyUserPatch([
        { op: 'Replace', path: 'title', value: 'Líder Técnico Cloud e Infraestrutura' },
        { op: 'Replace', path: 'name.givenName', value: 'Leonardo' },
        { op: 'Replace', path: 'name.familyName', value: 'Martins' },
        { op: 'Replace', path: 'externalId', value: 'leonardo.martins' },
      ]),
    ).toEqual({ name: 'Leonardo Martins', idOnTheSource: 'leonardo.martins' });
  });

  it('givenName alone does not clobber name; formatted/displayName win over given/family', () => {
    expect(applyUserPatch([{ op: 'replace', path: 'name.givenName', value: 'Ana' }])).toEqual({
      name: 'Ana',
    });
    expect(
      applyUserPatch([
        { op: 'replace', path: 'name.givenName', value: 'Ana' },
        { op: 'replace', path: 'name.familyName', value: 'Souza' },
        { op: 'replace', path: 'displayName', value: 'Ana S. Completa' },
      ]),
    ).toEqual({ name: 'Ana S. Completa' });
  });

  it('ignores benign unknown paths but still rejects sensitive ones', () => {
    expect(
      applyUserPatch([
        { op: 'replace', path: 'preferredLanguage', value: 'pt-BR' },
        { op: 'replace', path: 'phoneNumbers[type eq "work"].value', value: '+55...' },
        { op: 'replace', path: 'active', value: 'True' },
      ]),
    ).toEqual({ active: true });
    expect(() => applyUserPatch([{ op: 'replace', path: 'refreshToken', value: 'x' }])).toThrow(
      ScimError,
    );
    expect(() => applyUserPatch([{ op: 'replace', path: 'role', value: 'ADMIN' }])).toThrow(
      ScimError,
    );
  });

  it('pathless object value also tolerates unknown benign attrs', () => {
    expect(
      applyUserPatch([
        { op: 'replace', value: { title: 'CTO', displayName: 'Ana', nickName: 'aninha' } },
      ]),
    ).toEqual({ name: 'Ana' });
  });
});

describe('applyGroupPatch', () => {
  it('add members (Entra/Okta)', () => {
    expect(
      applyGroupPatch([{ op: 'add', path: 'members', value: [{ value: 'u1' }, { value: 'u2' }] }]),
    ).toEqual({ addMemberValues: ['u1', 'u2'], removeMemberValues: [] });
  });

  it('remove via filter path (Entra)', () => {
    expect(applyGroupPatch([{ op: 'remove', path: 'members[value eq "u1"]' }])).toEqual({
      addMemberValues: [],
      removeMemberValues: ['u1'],
    });
  });

  it('replace members full list (Okta)', () => {
    expect(applyGroupPatch([{ op: 'replace', path: 'members', value: [{ value: 'u3' }] }])).toEqual(
      { addMemberValues: [], removeMemberValues: [], replaceMemberValues: ['u3'] },
    );
  });

  it('replace displayName', () => {
    expect(applyGroupPatch([{ op: 'replace', path: 'displayName', value: 'Novo' }])).toEqual({
      displayName: 'Novo',
      addMemberValues: [],
      removeMemberValues: [],
    });
  });

  it('rejects unknown path', () => {
    expect(() => applyGroupPatch([{ op: 'replace', path: 'owner', value: 'x' }])).toThrow(
      ScimError,
    );
  });
});
