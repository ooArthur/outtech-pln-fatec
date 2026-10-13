const path = require('path');

jest.mock('../../config/connect', () => jest.fn().mockResolvedValue(true));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  isSingleTenantMode: jest.fn(() => true),
}));
jest.mock('~/server/services/PermissionService', () => ({ grantPermission: jest.fn() }));
jest.mock('~/models', () => ({
  findUser: jest.fn(),
  findGroupByQuery: jest.fn(),
  createGroup: jest.fn(),
  listGovernedModels: jest.fn(),
  createGovernedModel: jest.fn(),
  addUserToGroup: jest.fn(),
}));

const fs = require('fs');
const os = require('os');
const { logger } = require('@librechat/data-schemas');
const { isSingleTenantMode } = require('@librechat/api');
const db = require('~/models');
const permissionService = require('~/server/services/PermissionService');
const { seedGovernance, parseArgs } = require('../../config/seed-governance');

logger.silent = true;

const MANIFEST = {
  endpoint: 'Acme',
  adminRole: 'ADMIN',
  tiers: {
    order: ['basic', 'advanced'],
    models: { basic: ['Haiku'], advanced: ['Opus'] },
    groups: { basic: ['g-basic'], advanced: ['g-adv'] },
  },
  restricted: [{ modelId: 'KB RH', groups: ['g-kb-rh'] }, { modelId: 'KB TI' }],
};
const ADMIN = { _id: 'admin-id', role: 'ADMIN', email: 'admin@empresa.com' };

let dir;
const writeJson = (name, value) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
};
const run = (extra = {}, manifest = MANIFEST, userGrants) => {
  const args = {
    apply: false,
    grantedBy: 'admin@empresa.com',
    userGrants: userGrants ? writeJson('grants.json', userGrants) : null,
    manifest: writeJson('m.json', manifest),
    ...extra,
  };
  return seedGovernance(args);
};

beforeEach(() => {
  jest.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-gov-'));
  isSingleTenantMode.mockReturnValue(true);
  db.findUser.mockImplementation(async ({ email }) => (email === ADMIN.email ? ADMIN : null));
  db.findGroupByQuery.mockResolvedValue(null);
  db.createGroup.mockImplementation(async (g) => ({ _id: `id-${g.name}`, ...g }));
  db.listGovernedModels.mockResolvedValue([]);
  db.createGovernedModel.mockImplementation(async (m) => ({ _id: `gm-${m.modelId}`, ...m }));
  permissionService.grantPermission.mockResolvedValue({});
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('seed-governance', () => {
  it('dry-run writes nothing', async () => {
    const result = await run();

    expect(result.gruposCriados).toEqual(['g-adv', 'g-basic', 'g-kb-rh']);
    expect(result.modelosGovernados).toEqual(['Haiku', 'Opus', 'KB RH', 'KB TI']);
    expect(db.createGroup).not.toHaveBeenCalled();
    expect(db.createGovernedModel).not.toHaveBeenCalled();
    expect(permissionService.grantPermission).not.toHaveBeenCalled();
  });

  it('apply creates groups and governed models and grants admin role + groups', async () => {
    await run({ apply: true });

    expect(db.createGroup).toHaveBeenCalledTimes(3);
    expect(db.createGroup).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'g-basic', source: 'local', memberIds: [] }),
    );
    expect(db.createGovernedModel).toHaveBeenCalledTimes(4);
    const grants = permissionService.grantPermission.mock.calls.map(([g]) => [
      g.resourceId,
      g.principalType,
      g.principalId,
      g.accessRoleId,
    ]);
    // Opus: só admin + grupo da camada avançada
    expect(grants).toContainEqual(['gm-Opus', 'role', 'ADMIN', 'model_viewer']);
    expect(grants).toContainEqual(['gm-Opus', 'group', 'id-g-adv', 'model_viewer']);
    // Haiku é cumulativo: básico e avançado
    expect(grants).toContainEqual(['gm-Haiku', 'group', 'id-g-basic', 'model_viewer']);
    expect(grants).toContainEqual(['gm-Haiku', 'group', 'id-g-adv', 'model_viewer']);
    // KB sem grupo: somente admin
    expect(grants.filter(([id]) => id === 'gm-KB TI')).toEqual([
      ['gm-KB TI', 'role', 'ADMIN', 'model_viewer'],
    ]);
  });

  it('is additive: reuses existing groups and governed models, creating nothing twice', async () => {
    db.findGroupByQuery.mockImplementation(async ({ name }) => ({ _id: `old-${name}`, name }));
    db.listGovernedModels.mockResolvedValue(
      ['Haiku', 'Opus', 'KB RH', 'KB TI'].map((modelId) => ({
        _id: `old-gm-${modelId}`,
        resourceType: 'model',
        endpoint: 'Acme',
        modelId,
      })),
    );

    const result = await run({ apply: true });

    expect(db.createGroup).not.toHaveBeenCalled();
    expect(db.createGovernedModel).not.toHaveBeenCalled();
    expect(result.modelosJaGovernados).toHaveLength(4);
    expect(permissionService.grantPermission).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: 'old-gm-Opus', principalId: 'old-g-adv' }),
    );
  });

  it('grants per-user access when the user exists and reports the ones that do not', async () => {
    db.findUser.mockImplementation(async ({ email }) => {
      if (email === ADMIN.email) {
        return ADMIN;
      }
      return email === 'ana@empresa.com' ? { _id: 'u-ana' } : null;
    });

    const result = await run({ apply: true }, MANIFEST, {
      'KB RH': ['ana@empresa.com', 'fulano@empresa.com'],
    });

    expect(permissionService.grantPermission).toHaveBeenCalledWith(
      expect.objectContaining({ principalType: 'user', principalId: 'u-ana' }),
    );
    expect(result.usuariosAusentes).toEqual(['KB RH <- fulano@empresa.com']);
  });

  describe('--members', () => {
    const MEMBERS = {
      'g-basic': ['ana@empresa.com', 'bia@empresa.com', 'novo@empresa.com'],
      'g-vazio': [],
    };
    const withMembers = (extra) => ({ ...extra, members: writeJson('members.json', MEMBERS) });

    beforeEach(() => {
      db.findUser.mockImplementation(async ({ email }) => {
        if (email === ADMIN.email) return ADMIN;
        if (email === 'novo@empresa.com') return null;
        return { _id: `u-${email}` };
      });
      db.addUserToGroup.mockResolvedValue({});
    });

    it('dry-run counts members but writes nothing', async () => {
      const result = await run(withMembers());

      expect(result.gruposCriados).toContain('g-vazio');
      expect(result.membrosAdicionados).toBe(2);
      expect(result.membrosSemConta).toBe(1);
      expect(db.createGroup).not.toHaveBeenCalled();
      expect(db.addUserToGroup).not.toHaveBeenCalled();
    });

    it('apply creates empty groups and adds existing users to their groups', async () => {
      await run(withMembers({ apply: true }));

      expect(db.createGroup).toHaveBeenCalledWith(expect.objectContaining({ name: 'g-vazio' }));
      expect(db.addUserToGroup.mock.calls).toEqual([
        ['u-ana@empresa.com', 'id-g-basic'],
        ['u-bia@empresa.com', 'id-g-basic'],
      ]);
    });

    it('adds members to a group that already exists without recreating it', async () => {
      db.findGroupByQuery.mockImplementation(async ({ name }) =>
        name === 'g-basic' ? { _id: 'existing-basic' } : null,
      );

      await run(withMembers({ apply: true }));

      expect(db.createGroup).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'g-basic' }));
      expect(db.addUserToGroup).toHaveBeenCalledWith('u-ana@empresa.com', 'existing-basic');
    });

    it('never prints the e-mail of a member without an account', async () => {
      const spy = jest.spyOn(logger, 'info');

      await run(withMembers());

      expect(JSON.stringify(spy.mock.calls)).not.toContain('novo@empresa.com');
      spy.mockRestore();
    });
  });

  it('refuses to apply without --granted-by', async () => {
    await expect(run({ apply: true, grantedBy: null })).rejects.toThrow('--granted-by');
  });

  it('refuses a --granted-by that is not an admin', async () => {
    db.findUser.mockResolvedValue({ _id: 'u', role: 'USER' });

    await expect(run({ apply: true })).rejects.toThrow('não é admin');
  });

  it('refuses to run outside single-tenant mode', async () => {
    isSingleTenantMode.mockReturnValue(false);

    await expect(run()).rejects.toThrow('SINGLE_TENANT_MODE');
    expect(db.createGroup).not.toHaveBeenCalled();
  });
});

describe('parseArgs', () => {
  it('parses the flags', () => {
    expect(
      parseArgs([
        'm.json',
        '--apply',
        '--granted-by',
        'a@b.com',
        '--user-grants',
        'g.json',
        '--members',
        'x.json',
      ]),
    ).toEqual({
      apply: true,
      manifest: 'm.json',
      grantedBy: 'a@b.com',
      userGrants: 'g.json',
      members: 'x.json',
    });
  });

  it('requires a manifest', () => {
    expect(() => parseArgs(['--apply'])).toThrow('uso:');
  });

  it('parses --group-description only when given', () => {
    expect(parseArgs(['m.json', '--group-description', 'Migrado'])).toMatchObject({
      groupDescription: 'Migrado',
    });
    expect(parseArgs(['m.json'])).not.toHaveProperty('groupDescription');
  });
});

describe('seed-governance group description', () => {
  it('writes a neutral description by default and the given one with --group-description', async () => {
    await run({ apply: true });
    expect(db.createGroup).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'g-basic', description: 'Criado pelo seed-governance' }),
    );

    db.createGroup.mockClear();
    await run({ apply: true, groupDescription: 'Migrado da plataforma anterior' });
    expect(db.createGroup).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'g-basic', description: 'Migrado da plataforma anterior' }),
    );
  });
});
