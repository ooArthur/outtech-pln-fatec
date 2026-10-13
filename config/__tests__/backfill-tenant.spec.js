const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { SystemRoles } = require('librechat-data-provider');

// Mock the config/connect module to prevent connection attempts during tests
jest.mock('../connect', () => jest.fn().mockResolvedValue(true));

// Disable console for tests
logger.silent = true;

describe('backfill-tenant script', () => {
  let mongoServer;
  let User, Group;
  let backfillTenant;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());

    const dbModels = require('~/db/models');
    User = dbModels.User;
    Group = dbModels.Group;

    backfillTenant = require('../backfill-tenant');
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await User.deleteMany({});
    await Group.deleteMany({});
    delete process.env.TENANT_DOMAIN_MAP;
    delete process.env.TENANT_GROUP_MAP;
  });

  it('dry-run writes nothing', async () => {
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'empresaa.com.br': 'empresa-a' });

    const created = await User.create({ email: 'ana@empresaa.com.br', provider: 'openid' });

    const result = await backfillTenant({ apply: false });

    expect(result.tally.domain).toBe(1);
    expect(result.written).toHaveLength(1);

    const reread = await User.findById(created._id).lean();
    expect(reread.tenantId).toBeUndefined();
  });

  it('apply writes the right company: one by e-mail domain, one by group membership', async () => {
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'empresaa.com.br': 'empresa-a' });
    process.env.TENANT_GROUP_MAP = '{"empresa-b":"b"}';

    const byDomain = await User.create({ email: 'ana@empresaa.com.br', provider: 'openid' });
    const byGroup = await User.create({ email: 'bia@outrodominio.com', provider: 'openid' });

    await Group.create({
      name: 'empresa-b',
      source: 'local',
      memberIds: [byGroup._id.toString()],
    });

    const result = await backfillTenant({ apply: true });

    expect(result.tally.domain).toBe(1);
    expect(result.tally.group).toBe(1);

    const rereadDomain = await User.findById(byDomain._id).lean();
    const rereadGroup = await User.findById(byGroup._id).lean();
    expect(rereadDomain.tenantId).toBe('empresa-a');
    expect(rereadGroup.tenantId).toBe('b');
  });

  it('resolves group membership by idOnTheSource, not by Mongo _id', async () => {
    // Mapa explícito grupo → empresa: o nome do grupo não precisa ser o slug
    // (em produção, `All_Users_Holding` é a empresa `tna`).
    process.env.TENANT_GROUP_MAP = '{"empresa-c":"c"}';

    // Usuário provisionado via SCIM: idOnTheSource é o ID externo do Entra,
    // diferente do _id do Mongo. O grupo guarda memberIds por idOnTheSource
    // (convenção idOnTheSource || _id), nunca por _id.
    const scimUser = await User.create({
      email: 'caio@outrodominio.com',
      provider: 'openid',
      idOnTheSource: 'entra-external-id-123',
    });

    expect(scimUser.idOnTheSource).not.toBe(scimUser._id.toString());

    await Group.create({
      name: 'empresa-c',
      source: 'entra',
      idOnTheSource: 'entra-group-id-456',
      memberIds: ['entra-external-id-123'],
    });

    const result = await backfillTenant({ apply: true });

    expect(result.tally.group).toBe(1);
    expect(result.tally.none).toBe(0);

    const reread = await User.findById(scimUser._id).lean();
    expect(reread.tenantId).toBe('c');
  });

  /**
   * `setUserTenantId` devolve um booleano de confirmação (`matchedCount > 0`),
   * não uma promessa vazia — antes deste fix o resultado era descartado e
   * `gravados` no resumo contava intenção de gravar, não gravação de fato.
   * Simula uma conta removida entre a leitura e a escrita (ex.:
   * deprovisionamento concorrente durante uma rodada real de ~100 usuários):
   * o backfill já resolveu a empresa com o snapshot em memória, mas o
   * `updateOne` não encontra mais o documento.
   */
  it('conta só escritas confirmadas por setUserTenantId, não a intenção de gravar', async () => {
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'empresaa.com.br': 'empresa-a' });

    const stable = await User.create({ email: 'ana@empresaa.com.br', provider: 'openid' });
    const ghost = await User.create({ email: 'bea@empresaa.com.br', provider: 'openid' });

    const originalUpdateOne = User.updateOne.bind(User);
    const updateSpy = jest.spyOn(User, 'updateOne').mockImplementation((filter, update) => {
      if (String(filter?._id) === ghost._id.toString()) {
        return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
      }
      return originalUpdateOne(filter, update);
    });

    let result;
    try {
      result = await backfillTenant({ apply: true });
    } finally {
      updateSpy.mockRestore();
    }

    expect(result.tally.domain).toBe(2);
    expect(result.written).toHaveLength(2);

    const stableEntry = result.written.find((w) => w.email === stable.email);
    const ghostEntry = result.written.find((w) => w.email === ghost.email);
    expect(stableEntry.written).toBe(true);
    expect(ghostEntry.written).toBe(false);

    const rereadStable = await User.findById(stable._id).lean();
    const rereadGhost = await User.findById(ghost._id).lean();
    expect(rereadStable.tenantId).toBe('empresa-a');
    expect(rereadGhost.tenantId).toBeUndefined();
  });

  /**
   * Incidente real: rodar o backfill contra produção zerou
   * `countDocuments({role:'ADMIN', tenantId:null})` — nenhum admin global
   * sobrou visível nas cinco empresas. Este é o teste que teria pego isso
   * antes do --apply.
   */
  it('não atribui empresa a admin global (role ADMIN, tenantId nulo)', async () => {
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'empresaa.com.br': 'empresa-a' });

    const admin = await User.create({
      email: 'root@empresaa.com.br',
      provider: 'openid',
      role: SystemRoles.ADMIN,
    });

    const result = await backfillTenant({ apply: true });

    expect(result.written).toHaveLength(0);
    expect(result.skippedAdmins).toHaveLength(1);
    expect(result.skippedAdmins[0]).toMatchObject({ email: admin.email, tenantId: 'empresa-a' });

    const reread = await User.findById(admin._id).lean();
    expect(reread.tenantId).toBeUndefined();
  });

  it('atribui normalmente a usuário comum do mesmo domínio', async () => {
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'empresaa.com.br': 'empresa-a' });

    const commonUser = await User.create({
      email: 'ana@empresaa.com.br',
      provider: 'openid',
      role: SystemRoles.USER,
    });

    const result = await backfillTenant({ apply: true });

    expect(result.skippedAdmins).toHaveLength(0);
    expect(result.written).toHaveLength(1);

    const reread = await User.findById(commonUser._id).lean();
    expect(reread.tenantId).toBe('empresa-a');
  });

  it('informa no resumo quantos admins foram pulados', async () => {
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'empresaa.com.br': 'empresa-a' });

    await User.create({
      email: 'root1@empresaa.com.br',
      provider: 'openid',
      role: SystemRoles.ADMIN,
    });
    await User.create({
      email: 'root2@empresaa.com.br',
      provider: 'openid',
      role: SystemRoles.ADMIN,
    });
    await User.create({
      email: 'ana@empresaa.com.br',
      provider: 'openid',
      role: SystemRoles.USER,
    });

    const result = await backfillTenant({ apply: false });

    expect(result.skippedAdmins).toHaveLength(2);
    expect(result.written).toHaveLength(1);
  });

  it('com a flag de opt-out, atribui admins também', async () => {
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'empresaa.com.br': 'empresa-a' });

    const admin = await User.create({
      email: 'root@empresaa.com.br',
      provider: 'openid',
      role: SystemRoles.ADMIN,
    });

    const result = await backfillTenant({ apply: true, attributeAdmins: true });

    expect(result.skippedAdmins).toHaveLength(0);
    expect(result.written).toHaveLength(1);

    const reread = await User.findById(admin._id).lean();
    expect(reread.tenantId).toBe('empresa-a');
  });
});
