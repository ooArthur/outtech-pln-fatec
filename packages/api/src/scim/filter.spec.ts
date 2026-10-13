import { parseScimFilter, USER_ATTR_MAP, GROUP_ATTR_MAP } from './filter';
import { ScimError } from './errors';

describe('parseScimFilter', () => {
  it('maps userName eq to lowercased email query (Entra style)', () => {
    expect(parseScimFilter('userName eq "John.Doe@Empresa.COM"', USER_ATTR_MAP)).toEqual({
      email: 'john.doe@empresa.com',
    });
  });

  it('maps externalId eq (Okta style)', () => {
    expect(parseScimFilter('externalId eq "00u1abcd"', USER_ATTR_MAP)).toEqual({
      idOnTheSource: '00u1abcd',
    });
  });

  it('maps displayName eq for groups', () => {
    expect(parseScimFilter('displayName eq "Vendas"', GROUP_ATTR_MAP)).toEqual({ name: 'Vendas' });
  });

  it('rejects non-eq operators with invalidFilter', () => {
    expect(() => parseScimFilter('userName co "doe"', USER_ATTR_MAP)).toThrow(ScimError);
    expect(() => parseScimFilter('userName eq "a" and active eq true', USER_ATTR_MAP)).toThrow(
      ScimError,
    );
  });

  it('rejects unmapped attributes', () => {
    expect(() => parseScimFilter('title eq "boss"', USER_ATTR_MAP)).toThrow(ScimError);
  });

  it('rejects unparseable filter as invalidFilter', () => {
    expect(() => parseScimFilter('!!!', USER_ATTR_MAP)).toThrow(ScimError);
  });
});
