/**
 * Seções "só de base" (`BASE_ONLY_CONFIG_SECTIONS`, do upstream) nos quatro caminhos de
 * escrita de Config: PUT, PATCH de campos, DELETE de campo e tombstone (v0.8.7).
 *
 * A lista está vazia hoje; se uma versão futura listar uma seção, nenhum dos caminhos
 * pode gravá-la em override — e o tombstone, que é nosso, não pode virar a porta que
 * sobra. A lista é trocada aqui por uma com `branding` só para exercitar a regra.
 */
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  BASE_ONLY_CONFIG_SECTIONS: ['branding'],
}));

import { createAdminConfigHandlers } from './config';
import type { AdminConfigDeps } from './config';

function createDeps(overrides: Partial<AdminConfigDeps> = {}): AdminConfigDeps {
  return {
    listAllConfigs: jest.fn().mockResolvedValue([]),
    findConfigByPrincipal: jest.fn().mockResolvedValue({ _id: 'c1', overrides: {}, priority: 10 }),
    upsertConfig: jest.fn().mockResolvedValue({ _id: 'c1', configVersion: 2 }),
    patchConfigFields: jest.fn().mockResolvedValue({ _id: 'c1', overrides: {} }),
    unsetConfigField: jest.fn().mockResolvedValue({ _id: 'c1', overrides: {} }),
    tombstoneConfigField: jest.fn().mockResolvedValue({ _id: 'c1', tombstones: [] }),
    deleteConfig: jest.fn().mockResolvedValue({ _id: 'c1' }),
    toggleConfigActive: jest.fn().mockResolvedValue({ _id: 'c1', isActive: false }),
    hasConfigCapability: jest.fn().mockResolvedValue(true),
    invalidateConfigCaches: jest.fn().mockResolvedValue(undefined),
    recordAudit: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function res() {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  return { res: { status, json } as never, status, json };
}

const GLOBAL_RAIZ = { id: 'u1', role: 'ADMIN' };
const params = { principalType: 'role', principalId: '__base__' };

describe('seção só de base', () => {
  it('tombstone: ignorado, nada é gravado', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r, status, json } = res();

    await h.tombstoneConfigField(
      { user: GLOBAL_RAIZ, params, query: {}, body: { fieldPath: 'branding.footerText' } } as never,
      r,
    );

    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({ message: 'No actionable field path provided' });
    expect(deps.tombstoneConfigField).not.toHaveBeenCalled();
  });

  it('PATCH de campos: a entrada só de base sai, as outras seguem', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r } = res();

    await h.patchConfigField(
      {
        user: GLOBAL_RAIZ,
        params,
        query: {},
        body: {
          entries: [
            { fieldPath: 'branding.footerText', value: 'x' },
            { fieldPath: 'costTracking.currency', value: 'BRL' },
          ],
        },
      } as never,
      r,
    );

    const gravado = (deps.patchConfigFields as jest.Mock).mock.calls[0][3] as Record<
      string,
      unknown
    >;
    expect(gravado).toEqual({ 'costTracking.currency': 'BRL' });
  });

  it('DELETE de campo: ignorado, nada é apagado', async () => {
    const deps = createDeps();
    const h = createAdminConfigHandlers(deps);
    const { res: r, status } = res();

    await h.deleteConfigField(
      { user: GLOBAL_RAIZ, params, query: { fieldPath: 'branding.footerText' }, body: {} } as never,
      r,
    );

    expect(status).toHaveBeenCalledWith(200);
    expect(deps.unsetConfigField).not.toHaveBeenCalled();
  });
});
