import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import { createAdminConfigHandlers } from './config';

/**
 * O interruptor de orçamento (`balance`) não se grava pelos endpoints genéricos,
 * provado no HANDLER HTTP, não só na função pura de decisão.
 *
 * O teste da decisão (`areaRestrictions.reservedStored.spec.ts`) prova que
 * `decideSections` barra. Este prova o que interessa em produção: que os três
 * caminhos de escrita respondem 400 E que nada chega ao banco. Um gate que
 * decide certo mas é chamado depois da escrita, ou que não é chamado num dos
 * caminhos, passaria no teste puro e falharia aqui.
 *
 * `getAreaRestrictions` está injetado de propósito: em produção ele é
 * (`api/server/routes/admin/config.js`), e sem ele `denyIfRestricted` não roda —
 * a reserva de seção depende de a feature de áreas estar implantada.
 */

const GLOBAL_ADMIN = { id: 'g1', role: 'ADMIN', _id: { toString: () => 'g1' } };

function mockReq(overrides = {}) {
  return {
    user: GLOBAL_ADMIN,
    params: { principalType: 'role', principalId: '__base__' },
    body: {},
    query: {},
    ...overrides,
  } as Partial<ServerRequest> as ServerRequest;
}

interface MockRes {
  statusCode: number;
  body: undefined | { error?: string; [key: string]: unknown };
  status: jest.Mock;
  json: jest.Mock;
}

function mockRes() {
  const res: MockRes = {
    statusCode: 200,
    body: undefined,
    status: jest.fn((code: number) => {
      res.statusCode = code;
      return res;
    }),
    json: jest.fn((data: MockRes['body']) => {
      res.body = data;
      return res;
    }),
  };
  return res as Partial<Response> as Response & MockRes;
}

function createHandlers(overrides = {}) {
  const deps = {
    listAllConfigs: jest.fn().mockResolvedValue([]),
    findConfigByPrincipal: jest.fn().mockResolvedValue(null),
    upsertConfig: jest.fn().mockResolvedValue({ _id: 'c1', configVersion: 2 }),
    patchConfigFields: jest.fn().mockResolvedValue({ _id: 'c1', overrides: {} }),
    unsetConfigField: jest.fn().mockResolvedValue({ _id: 'c1', overrides: {} }),
    tombstoneConfigField: jest.fn().mockResolvedValue({ _id: 'c1', tombstones: [] }),
    deleteConfig: jest.fn().mockResolvedValue({ _id: 'c1' }),
    toggleConfigActive: jest.fn().mockResolvedValue({ _id: 'c1', isActive: false }),
    hasConfigCapability: jest.fn().mockResolvedValue(true),
    getAppConfig: jest.fn().mockResolvedValue({}),
    getAreaRestrictions: jest.fn().mockResolvedValue({
      configuration: true,
      sso: true,
      branding: true,
      models_display: true,
    }),
    ...overrides,
  };
  return { handlers: createAdminConfigHandlers(deps), deps };
}

describe('balance é recusado nos três caminhos de escrita, e nada é gravado', () => {
  it('PATCH /fields com balance.enabled=false → 400, sem escrita', async () => {
    const { handlers, deps } = createHandlers();
    const res = mockRes();

    await handlers.patchConfigField(
      mockReq({ body: { entries: [{ fieldPath: 'balance.enabled', value: false }] } }),
      res,
    );

    expect(res.statusCode).toBe(400);
    expect(res.body?.error).toContain('balance');
    expect(res.body?.error).toContain('deployment');
    expect(deps.patchConfigFields).not.toHaveBeenCalled();
  });

  it('PATCH /fields com balance DE CARONA numa seção legítima → 400 no lote inteiro', async () => {
    /* A forma do defeito original: o admin quer salvar `interface` e o
     * `balance` vai junto com o default do schema. Aplicar parcialmente
     * deixaria a config num estado que ninguém pediu. */
    const { handlers, deps } = createHandlers();
    const res = mockRes();

    await handlers.patchConfigField(
      mockReq({
        body: {
          entries: [
            { fieldPath: 'interface.modelSelect', value: true },
            { fieldPath: 'balance.enabled', value: false },
          ],
        },
      }),
      res,
    );

    expect(res.statusCode).toBe(400);
    expect(deps.patchConfigFields).not.toHaveBeenCalled();
  });

  it('PUT full-replace com balance no corpo → 400, sem escrita', async () => {
    const { handlers, deps } = createHandlers();
    const res = mockRes();

    await handlers.upsertConfigOverrides(
      mockReq({ body: { overrides: { balance: { enabled: false } } } }),
      res,
    );

    expect(res.statusCode).toBe(400);
    expect(deps.upsertConfig).not.toHaveBeenCalled();
  });

  it('DELETE /fields de balance.enabled → 400, sem escrita', async () => {
    const { handlers, deps } = createHandlers();
    const res = mockRes();

    await handlers.deleteConfigField(mockReq({ query: { fieldPath: 'balance.enabled' } }), res);

    expect(res.statusCode).toBe(400);
    expect(deps.unsetConfigField).not.toHaveBeenCalled();
  });

  it('controle: PATCH em seção legítima continua gravando', async () => {
    /* Sem este caso, um gate que barrasse TUDO passaria em todos os de cima. */
    const { handlers, deps } = createHandlers();
    const res = mockRes();

    await handlers.patchConfigField(
      mockReq({ body: { entries: [{ fieldPath: 'interface.modelSelect', value: true }] } }),
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(deps.patchConfigFields).toHaveBeenCalledTimes(1);
  });
});
