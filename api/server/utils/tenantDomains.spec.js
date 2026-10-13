describe('deriveTenantFromEmail', () => {
  afterEach(() => {
    jest.resetModules();
    delete process.env.TENANT_DOMAIN_MAP;
  });

  it('maps email domain to tenant', () => {
    process.env.TENANT_DOMAIN_MAP = '{"empresaa.com.br":"empresa-a"}';
    const { deriveTenantFromEmail } = require('./tenantDomains');
    expect(deriveTenantFromEmail('ana@EmpresaA.com.br')).toBe('empresa-a');
    expect(deriveTenantFromEmail('bob@outra.com')).toBeUndefined();
    expect(deriveTenantFromEmail('')).toBeUndefined();
  });

  it('tolerates malformed JSON', () => {
    process.env.TENANT_DOMAIN_MAP = '{invalid';
    const { deriveTenantFromEmail } = require('./tenantDomains');
    expect(deriveTenantFromEmail('a@b.com')).toBeUndefined();
  });
});
