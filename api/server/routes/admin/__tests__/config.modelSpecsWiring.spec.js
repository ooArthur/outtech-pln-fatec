const mockCreateAdminConfigHandlers = jest.fn(() => ({
  listConfigs: jest.fn(),
  getBaseConfig: jest.fn(),
  getConfig: jest.fn(),
  upsertConfigOverrides: jest.fn(),
  patchConfigField: jest.fn(),
  // Handler novo do LibreChat v0.8.7 (POST .../fields/tombstone).
  tombstoneConfigField: jest.fn(),
  deleteConfigField: jest.fn(),
  deleteConfigOverrides: jest.fn(),
  toggleConfig: jest.fn(),
}));
const mockFetchLiveModelNames = jest.fn();

jest.mock('@librechat/api', () => ({
  createAdminConfigHandlers: mockCreateAdminConfigHandlers,
  fetchLiveModelNames: mockFetchLiveModelNames,
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasConfigCapability: jest.fn(),
  requireCapability: () => (_req, _res, next) => next(),
}));
jest.mock('~/server/middleware', () => ({ requireJwtAuth: (_req, _res, next) => next() }));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(),
  invalidateConfigCaches: jest.fn(),
}));
jest.mock('~/models', () => ({
  listAllConfigs: jest.fn(),
  findConfigByPrincipal: jest.fn(),
  upsertConfig: jest.fn(),
  patchConfigFields: jest.fn(),
  tombstoneConfigField: jest.fn(),
  unsetConfigField: jest.fn(),
  deleteConfig: jest.fn(),
  toggleConfigActive: jest.fn(),
}));
const mockGetAreaRestrictions = jest.fn();
jest.mock('~/server/middleware/areaRestrictions', () => ({
  getAreaRestrictions: mockGetAreaRestrictions,
}));
const mockRecordAdminAudit = jest.fn();
jest.mock('~/server/services/AdminAuditLog', () => ({
  recordAdminAudit: mockRecordAdminAudit,
}));

/**
 * ⚠️ Este teste existe porque a falha mais comum deste repositório não é lógica errada, é
 * lógica correta que nunca é chamada: a checagem de integridade das `modelSpecs` mora em
 * `packages/api` e só funciona se a rota **injetar** `getLiveModelNames`. Sem a injeção o
 * handler salva calado, sem erro e sem log, e os testes de `packages/api` continuam todos
 * verdes porque lá a dependência é passada à mão.
 *
 * Um comentário não impede a remoção da injeção. Este teste impede.
 */
describe('rota de config administrativa', () => {
  it('injeta a leitura do catálogo vivo para checar as modelSpecs', () => {
    require('../config');

    expect(mockCreateAdminConfigHandlers).toHaveBeenCalledTimes(1);
    const deps = mockCreateAdminConfigHandlers.mock.calls[0][0];
    expect(deps.getLiveModelNames).toBe(mockFetchLiveModelNames);
  });

  /**
   * Mesma classe de falha, nas duas injeções que seguram a restrição de área e a
   * auditoria cross-tenant: sem elas, o handler segue funcionando, sem restringir área e
   * sem registrar escrita em outra empresa, e os testes de `packages/api` não notam.
   */
  it('injeta a política de áreas e a auditoria cross-tenant', () => {
    jest.isolateModules(() => {
      mockCreateAdminConfigHandlers.mockClear();
      require('../config');
    });

    const deps = mockCreateAdminConfigHandlers.mock.calls[0][0];
    expect(deps.getAreaRestrictions).toBe(mockGetAreaRestrictions);
    expect(deps.recordAudit).toBe(mockRecordAdminAudit);
  });
});
