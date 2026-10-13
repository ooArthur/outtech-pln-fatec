const { validateManifest, buildPlan } = require('../governancePlan');

const base = () => ({
  endpoint: 'Acme',
  adminRole: 'ADMIN',
  tiers: {
    order: ['basic', 'intermediate', 'advanced'],
    models: {
      basic: ['Haiku'],
      intermediate: ['Sonnet'],
      advanced: ['Opus'],
    },
    groups: {
      basic: ['g-basic'],
      intermediate: ['g-int', 'g-int-local'],
      advanced: ['g-adv'],
    },
  },
  restricted: [{ modelId: 'KB RH', groups: ['g-kb-rh'] }, { modelId: 'KB TI' }],
});

const model = (plan, modelId) => plan.models.find((m) => m.modelId === modelId);

describe('buildPlan', () => {
  it('makes tiers cumulative: a wider tier sees every narrower tier model', () => {
    const plan = buildPlan(base());

    expect(model(plan, 'Haiku').groups).toEqual(['g-adv', 'g-basic', 'g-int', 'g-int-local']);
    expect(model(plan, 'Sonnet').groups).toEqual(['g-adv', 'g-int', 'g-int-local']);
    expect(model(plan, 'Opus').groups).toEqual(['g-adv']);
  });

  it('grants the admin role on every governed model, since the app has no admin bypass', () => {
    const plan = buildPlan(base());

    for (const m of plan.models) {
      expect(m.roles).toEqual(['ADMIN']);
    }
  });

  it('keeps a restricted model without groups admin-only', () => {
    const plan = buildPlan(base());

    expect(model(plan, 'KB TI')).toMatchObject({ groups: [], roles: ['ADMIN'], users: [] });
    expect(model(plan, 'KB RH').groups).toEqual(['g-kb-rh']);
  });

  it('lists each group once, sorted', () => {
    const plan = buildPlan(base());

    expect(plan.groups).toEqual(['g-adv', 'g-basic', 'g-int', 'g-int-local', 'g-kb-rh']);
  });

  it('merges per-user grants, lowercased and deduplicated', () => {
    const plan = buildPlan(base(), {
      'KB RH': ['Ana@Empresa.com', 'ana@empresa.com', 'bia@empresa.com'],
    });

    expect(model(plan, 'KB RH').users).toEqual(['ana@empresa.com', 'bia@empresa.com']);
  });

  it('rejects a per-user grant for a model that is not in the manifest', () => {
    expect(() => buildPlan(base(), { Fantasma: ['a@b.com'] })).toThrow('fora do manifesto');
  });

  it('rejects an invalid e-mail instead of silently skipping it', () => {
    expect(() => buildPlan(base(), { 'KB RH': ['sem-arroba'] })).toThrow('e-mail inválido');
  });

  it('rejects a model declared in both tiers and restricted (ambiguous exposure)', () => {
    const manifest = base();
    manifest.restricted.push({ modelId: 'Sonnet', groups: ['g-x'] });

    expect(() => buildPlan(manifest)).toThrow('mais de um lugar');
  });

  it('still governs a tier model whose tier has no groups', () => {
    const manifest = base();
    manifest.tiers.groups.advanced = [];

    const plan = buildPlan(manifest);

    expect(model(plan, 'Opus')).toMatchObject({ groups: [], roles: ['ADMIN'] });
  });

  it('works with restricted only (no tiers)', () => {
    const plan = buildPlan({
      endpoint: 'Acme',
      adminRole: 'ADMIN',
      restricted: [{ modelId: 'KB' }],
    });

    expect(plan.models).toHaveLength(1);
    expect(plan.groups).toEqual([]);
  });
});

describe('buildPlan members', () => {
  it('turns every members key into a group, even with no model and no members', () => {
    const plan = buildPlan(
      base(),
      {},
      { 'g-solto': [], 'g-basic': ['B@x.com', 'a@x.com', 'a@x.com'] },
    );

    expect(plan.groups).toContain('g-solto');
    expect(plan.members).toEqual({ 'g-solto': [], 'g-basic': ['a@x.com', 'b@x.com'] });
  });

  it('has no members when none are given', () => {
    expect(buildPlan(base()).members).toEqual({});
  });

  it('rejects an invalid e-mail and a non-list value', () => {
    expect(() => buildPlan(base(), {}, { g: ['sem-arroba'] })).toThrow('e-mail inválido');
    expect(() => buildPlan(base(), {}, { g: 'a@x.com' })).toThrow('members');
  });
});

describe('validateManifest', () => {
  it('requires the admin role', () => {
    const manifest = base();
    delete manifest.adminRole;

    expect(() => validateManifest(manifest)).toThrow('adminRole');
  });

  it('requires the endpoint', () => {
    const manifest = base();
    manifest.endpoint = ' ';

    expect(() => validateManifest(manifest)).toThrow('endpoint');
  });

  it('rejects a tier missing its model list', () => {
    const manifest = base();
    delete manifest.tiers.models.advanced;

    expect(() => validateManifest(manifest)).toThrow('advanced');
  });

  it('rejects tiers not listed in the order', () => {
    const manifest = base();
    manifest.tiers.groups.extra = ['g'];

    expect(() => validateManifest(manifest)).toThrow('fora de `tiers.order`');
  });

  it('rejects a restricted entry without modelId', () => {
    const manifest = base();
    manifest.restricted.push({ groups: ['g'] });

    expect(() => validateManifest(manifest)).toThrow('modelId');
  });
});
