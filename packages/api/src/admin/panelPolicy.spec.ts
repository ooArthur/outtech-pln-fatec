import { PrincipalType } from 'librechat-data-provider';
import type { AdminPanelPolicyDeps } from './panelPolicy';
import { createAdminPanelPolicyHandlers } from './panelPolicy';

function createDeps(overrides: Partial<AdminPanelPolicyDeps> = {}): AdminPanelPolicyDeps {
  return {
    findConfigByPrincipal: jest.fn().mockResolvedValue(null),
    patchConfigFields: jest.fn().mockResolvedValue({ _id: 'c1' }),
    recordAudit: jest.fn().mockResolvedValue(undefined),
    invalidateConfigCaches: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function createReqRes(req: Record<string, unknown> = {}) {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  return { req: req as never, res: { status, json } as never, status, json };
}

const docComPolitica = (restrictions: Record<string, unknown>) => ({
  _id: 'global',
  tenantId: null,
  overrides: { adminPanel: { tenantAdminRestrictions: restrictions } },
});

const GLOBAL_RAIZ = { id: 'u1', role: 'ADMIN' };
const GLOBAL_PROMOVIDO = { id: 'u2', role: 'ADMIN', tenantId: 'tnb', crossTenantRead: true };
const ADMIN_EMPRESA = { id: 'u3', role: 'ADMIN', tenantId: 'tnb' };

describe('getPanelPolicy', () => {
  it('lê a política SEMPRE do documento global, com alvo explícito', async () => {
    const deps = createDeps({
      findConfigByPrincipal: jest.fn().mockResolvedValue(docComPolitica({ sso: false })),
    });
    const { getPanelPolicy } = createAdminPanelPolicyHandlers(deps);
    const { req, res } = createReqRes({ user: ADMIN_EMPRESA });

    await getPanelPolicy(req, res);

    expect(deps.findConfigByPrincipal).toHaveBeenCalledWith(
      PrincipalType.ROLE,
      '__base__',
      undefined,
      undefined,
      { tenantId: null },
    );
  });

  it('só false explícito libera; o resto fica restrito', async () => {
    const deps = createDeps({
      findConfigByPrincipal: jest
        .fn()
        .mockResolvedValue(docComPolitica({ sso: false, branding: true })),
    });
    const { getPanelPolicy } = createAdminPanelPolicyHandlers(deps);
    const { req, res, json } = createReqRes({ user: ADMIN_EMPRESA });

    await getPanelPolicy(req, res);

    expect(json.mock.calls[0][0].areas).toEqual({
      configuration: true,
      sso: false,
      branding: true,
      models_display: true,
    });
  });

  it('documento ausente ⇒ tudo restrito', async () => {
    const { getPanelPolicy } = createAdminPanelPolicyHandlers(createDeps());
    const { req, res, json } = createReqRes({ user: ADMIN_EMPRESA });

    await getPanelPolicy(req, res);

    expect(json.mock.calls[0][0].areas).toEqual({
      configuration: true,
      sso: true,
      branding: true,
      models_display: true,
    });
  });

  /* Erro de leitura não pode virar liberação: é a diferença entre "o banco caiu" e
   * "todas as empresas podem editar o SSO da plataforma". */
  it('FAIL-CLOSED: erro na leitura ⇒ tudo restrito, sem derrubar a resposta', async () => {
    const deps = createDeps({
      findConfigByPrincipal: jest.fn().mockRejectedValue(new Error('mongo caiu')),
    });
    const { getPanelPolicy } = createAdminPanelPolicyHandlers(deps);
    const { req, res, json, status } = createReqRes({ user: ADMIN_EMPRESA });

    await getPanelPolicy(req, res);

    expect(status).toHaveBeenCalledWith(200);
    for (const valor of Object.values(json.mock.calls[0][0].areas)) {
      expect(valor).toBe(true);
    }
  });

  it('restrictedForMe é falso em tudo para o admin global raiz', async () => {
    const { getPanelPolicy } = createAdminPanelPolicyHandlers(createDeps());
    const { req, res, json } = createReqRes({ user: GLOBAL_RAIZ });

    await getPanelPolicy(req, res);

    expect(json.mock.calls[0][0].canManagePolicy).toBe(true);
    for (const valor of Object.values(json.mock.calls[0][0].restrictedForMe)) {
      expect(valor).toBe(false);
    }
  });

  /* `tenantId` + `crossTenantRead` é admin global pelo schema: tem de se comportar
   * como o raiz, não como admin de empresa. */
  it('o admin global PROMOVIDO também não é restrito', async () => {
    const { getPanelPolicy } = createAdminPanelPolicyHandlers(createDeps());
    const { req, res, json } = createReqRes({ user: GLOBAL_PROMOVIDO });

    await getPanelPolicy(req, res);

    expect(json.mock.calls[0][0].canManagePolicy).toBe(true);
    expect(json.mock.calls[0][0].restrictedForMe.sso).toBe(false);
  });

  it('admin de empresa é restrito e não pode gerenciar a política', async () => {
    const { getPanelPolicy } = createAdminPanelPolicyHandlers(createDeps());
    const { req, res, json } = createReqRes({ user: ADMIN_EMPRESA });

    await getPanelPolicy(req, res);

    expect(json.mock.calls[0][0].canManagePolicy).toBe(false);
    expect(json.mock.calls[0][0].restrictedForMe.sso).toBe(true);
  });

  it('sem sessão ⇒ 401', async () => {
    const { getPanelPolicy } = createAdminPanelPolicyHandlers(createDeps());
    const { req, res, status } = createReqRes({});

    await getPanelPolicy(req, res);

    expect(status).toHaveBeenCalledWith(401);
  });
});

describe('updatePanelPolicy', () => {
  it('admin de empresa ⇒ 403, sem gravar', async () => {
    const deps = createDeps();
    const { updatePanelPolicy } = createAdminPanelPolicyHandlers(deps);
    const { req, res, status } = createReqRes({
      user: ADMIN_EMPRESA,
      body: { area: 'sso', restricted: false },
    });

    await updatePanelPolicy(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(deps.patchConfigFields).not.toHaveBeenCalled();
  });

  it('grava no documento GLOBAL com alvo explícito', async () => {
    const deps = createDeps();
    const { updatePanelPolicy } = createAdminPanelPolicyHandlers(deps);
    const { req, res } = createReqRes({
      user: GLOBAL_RAIZ,
      body: { area: 'sso', restricted: false },
    });

    await updatePanelPolicy(req, res);

    const chamada = (deps.patchConfigFields as jest.Mock).mock.calls[0];
    expect(chamada[3]['adminPanel.tenantAdminRestrictions.sso']).toBe(false);
    expect(chamada[6]).toEqual({ tenantId: null });
  });

  it('o admin global promovido também grava', async () => {
    const deps = createDeps();
    const { updatePanelPolicy } = createAdminPanelPolicyHandlers(deps);
    const { req, res, status } = createReqRes({
      user: GLOBAL_PROMOVIDO,
      body: { area: 'branding', restricted: true },
    });

    await updatePanelPolicy(req, res);

    expect(status).toHaveBeenCalledWith(200);
    expect(deps.patchConfigFields).toHaveBeenCalled();
  });

  /* Coerção ingênua transformaria `'false'` em `true` e LIGARIA a restrição que o
   * ator quis desligar. Validação estrita, não coerção. */
  it('recusa restricted que não seja booleano de verdade', async () => {
    for (const lixo of ['false', 'true', 0, 1, null, undefined, [], {}]) {
      const deps = createDeps();
      const { updatePanelPolicy } = createAdminPanelPolicyHandlers(deps);
      const { req, res, status } = createReqRes({
        user: GLOBAL_RAIZ,
        body: { area: 'sso', restricted: lixo },
      });

      await updatePanelPolicy(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(deps.patchConfigFields).not.toHaveBeenCalled();
    }
  });

  it('recusa área fora do registro', async () => {
    for (const lixo of ['adminPanel', 'costTracking', 'SSO', '', 'qualquer', 42, null]) {
      const deps = createDeps();
      const { updatePanelPolicy } = createAdminPanelPolicyHandlers(deps);
      const { req, res, status } = createReqRes({
        user: GLOBAL_RAIZ,
        body: { area: lixo, restricted: true },
      });

      await updatePanelPolicy(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(deps.patchConfigFields).not.toHaveBeenCalled();
    }
  });

  it('registra auditoria da alteração', async () => {
    const deps = createDeps();
    const { updatePanelPolicy } = createAdminPanelPolicyHandlers(deps);
    const { req, res } = createReqRes({
      user: GLOBAL_RAIZ,
      body: { area: 'sso', restricted: false },
    });

    await updatePanelPolicy(req, res);

    expect(deps.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'panel_policy.update',
        metadata: { area: 'sso', restricted: false },
      }),
    );
  });

  /* Auditoria é registro, não gate: perder o log não deve desfazer uma mudança já
   * gravada. Mas a falha fica visível no log de aviso. */
  it('falha de auditoria não derruba a alteração', async () => {
    const deps = createDeps({ recordAudit: jest.fn().mockRejectedValue(new Error('x')) });
    const { updatePanelPolicy } = createAdminPanelPolicyHandlers(deps);
    const { req, res, status } = createReqRes({
      user: GLOBAL_RAIZ,
      body: { area: 'sso', restricted: false },
    });

    await updatePanelPolicy(req, res);

    expect(status).toHaveBeenCalledWith(200);
  });

  it('invalida o cache de config após gravar', async () => {
    const deps = createDeps();
    const { updatePanelPolicy } = createAdminPanelPolicyHandlers(deps);
    const { req, res } = createReqRes({
      user: GLOBAL_RAIZ,
      body: { area: 'sso', restricted: false },
    });

    await updatePanelPolicy(req, res);

    expect(deps.invalidateConfigCaches).toHaveBeenCalled();
  });

  it('falha na gravação ⇒ 500 e sem auditoria', async () => {
    const deps = createDeps({
      patchConfigFields: jest.fn().mockRejectedValue(new Error('mongo caiu')),
    });
    const { updatePanelPolicy } = createAdminPanelPolicyHandlers(deps);
    const { req, res, status } = createReqRes({
      user: GLOBAL_RAIZ,
      body: { area: 'sso', restricted: false },
    });

    await updatePanelPolicy(req, res);

    expect(status).toHaveBeenCalledWith(500);
    expect(deps.recordAudit).not.toHaveBeenCalled();
  });
});
