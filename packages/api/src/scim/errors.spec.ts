import { ScimError, SCIM_SCHEMAS } from './errors';
import { getServiceProviderConfig } from './discovery';

describe('ScimError', () => {
  it('builds RFC 7644 error body', () => {
    const err = ScimError.uniqueness('userName already exists');
    expect(err.status).toBe(409);
    expect(err.toBody()).toEqual({
      schemas: [SCIM_SCHEMAS.ERROR],
      status: '409',
      scimType: 'uniqueness',
      detail: 'userName already exists',
    });
  });

  it('omits scimType when not applicable', () => {
    const err = ScimError.notFound();
    expect(err.toBody()).not.toHaveProperty('scimType');
    expect(err.status).toBe(404);
  });
});

describe('discovery', () => {
  it('announces supported feature subset', () => {
    const cfg = getServiceProviderConfig('https://host/scim/v2') as {
      patch: { supported: boolean };
      bulk: { supported: boolean };
      filter: { supported: boolean; maxResults: number };
      sort: { supported: boolean };
      etag: { supported: boolean };
      changePassword: { supported: boolean };
    };
    expect(cfg.patch.supported).toBe(true);
    expect(cfg.filter).toEqual({ supported: true, maxResults: 200 });
    expect(cfg.bulk.supported).toBe(false);
    expect(cfg.sort.supported).toBe(false);
    expect(cfg.etag.supported).toBe(false);
    expect(cfg.changePassword.supported).toBe(false);
  });
});
