import { logger, isGlobalAdmin } from '@librechat/data-schemas';
import { PrincipalType, PrincipalModel } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ClientSession, Types } from 'mongoose';
import type { IConfig } from '@librechat/data-schemas';
import {
  PANEL_AREAS,
  RESERVED_SECTION,
  resolveRestrictions,
  type PanelArea,
} from './areaRestrictions';

/** `role/__base__`: o documento que as cinco telas de configuração compartilham. */
const BASE_PRINCIPAL_TYPE = PrincipalType.ROLE;
const BASE_PRINCIPAL_ID = '__base__';

/** Onde a política mora dentro do documento global. */
const POLICY_FIELD = `${RESERVED_SECTION}.tenantAdminRestrictions`;

/** Alvo global explícito: a política é lida e gravada SÓ no documento global. */
const GLOBAL_SCOPE = { tenantId: null } as const;

interface ActorLike {
  id?: string;
  _id?: { toString(): string };
  role?: string;
  tenantId?: string;
  crossTenantRead?: boolean;
}

interface PolicyRequest {
  user?: ActorLike;
  body?: unknown;
}

export interface AdminPanelPolicyDeps {
  findConfigByPrincipal: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    options?: { includeInactive?: boolean },
    session?: ClientSession,
    readScope?: { tenantId: string | null },
  ) => Promise<IConfig | null>;
  patchConfigFields: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    fields: Record<string, unknown>,
    priority: number,
    session?: ClientSession,
    writeScope?: { tenantId: string | null },
  ) => Promise<IConfig | null>;
  /**
   * `AdminAuditLog` vive em `api/server/services/` e não é alcançável daqui, então
   * entra injetado. Opcional: auditoria indisponível não pode impedir a leitura da
   * política, mas a ESCRITA sem audit é registrada como aviso.
   */
  recordAudit?: (entry: {
    action: string;
    actorId: string;
    actorName: string;
    targetPrincipalType: string;
    targetPrincipalId: string;
    tenantId?: string;
    metadata?: Record<string, unknown>;
  }) => Promise<unknown>;
  invalidateConfigCaches?: (tenantId?: string) => Promise<void>;
}

function actorIdOf(user: ActorLike): string {
  return user.id ?? user._id?.toString() ?? '';
}

export function createAdminPanelPolicyHandlers(deps: AdminPanelPolicyDeps): {
  getPanelPolicy: (req: PolicyRequest, res: Response) => Promise<Response>;
  updatePanelPolicy: (req: PolicyRequest, res: Response) => Promise<Response>;
  getRestrictions: () => Promise<Record<PanelArea, boolean>>;
} {
  const { findConfigByPrincipal, patchConfigFields, recordAudit, invalidateConfigCaches } = deps;

  /**
   * Restrições efetivas, sempre lidas do documento GLOBAL.
   *
   * O alvo explícito é o que fecha o bypass: sem ele, o plugin de isolamento
   * injetaria o filtro da empresa do ator e devolveria o documento dela — logo, um
   * admin de empresa que gravasse `adminPanel.tenantAdminRestrictions` no próprio
   * documento liberaria as áreas para si. Valor em doc de empresa é ignorado por
   * construção, porque nunca é lido.
   *
   * Sem cache, de propósito: o tráfego do painel é baixo e uma política em cache
   * significa que desligar uma restrição não vale na hora — pior, que LIGAR uma
   * restrição demora a valer. Ler do banco a cada request é o comportamento seguro.
   *
   * Falha de leitura ⇒ tudo restrito. Erro não pode virar liberação silenciosa.
   */
  async function getRestrictions(): Promise<Record<PanelArea, boolean>> {
    try {
      const doc = await findConfigByPrincipal(
        BASE_PRINCIPAL_TYPE,
        BASE_PRINCIPAL_ID,
        undefined,
        undefined,
        GLOBAL_SCOPE,
      );
      const overrides = doc?.overrides as
        | { adminPanel?: { tenantAdminRestrictions?: unknown } }
        | undefined;
      return resolveRestrictions(overrides?.adminPanel?.tenantAdminRestrictions);
    } catch (error) {
      logger.warn(
        `[panelPolicy] leitura da política falhou; assumindo tudo restrito: ${
          (error as Error).message
        }`,
      );
      return resolveRestrictions(undefined);
    }
  }

  /**
   * `GET /api/admin/panel-policy` — qualquer ator com `ACCESS_ADMIN`.
   *
   * `restrictedForMe` é calculado NO SERVIDOR a partir do documento do usuário. O
   * painel não decide quem é admin global, e não recebe insumo para decidir: ele
   * recebe a conclusão.
   */
  async function getPanelPolicy(req: PolicyRequest, res: Response): Promise<Response> {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const restrictions = await getRestrictions();
    const global = isGlobalAdmin(user);
    const restrictedForMe = {} as Record<PanelArea, boolean>;
    for (const area of PANEL_AREAS) {
      restrictedForMe[area] = global ? false : restrictions[area];
    }

    return res.status(200).json({
      areas: restrictions,
      restrictedForMe,
      canManagePolicy: global,
    });
  }

  /** `PATCH /api/admin/panel-policy` — só admin global. */
  async function updatePanelPolicy(req: PolicyRequest, res: Response): Promise<Response> {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!isGlobalAdmin(user)) {
      /* Sem detalhe do motivo: quem não pode gerenciar a política também não
       * precisa saber como ela é modelada. */
      return res.status(403).json({ error: 'Global administrator required' });
    }

    const body = (req.body ?? {}) as { area?: unknown; restricted?: unknown };

    /* Validação estrita, não coerção: `'sso'` só vale se estiver no registro, e
     * `restricted` tem de ser booleano de verdade — `'false'` é string e viraria
     * `true` numa coerção ingênua, ligando a restrição que o ator quis desligar. */
    if (typeof body.area !== 'string' || !PANEL_AREAS.includes(body.area as PanelArea)) {
      return res.status(400).json({ error: 'area must be one of: ' + PANEL_AREAS.join(', ') });
    }
    if (typeof body.restricted !== 'boolean') {
      return res.status(400).json({ error: 'restricted must be a boolean' });
    }

    const area = body.area as PanelArea;
    const restricted = body.restricted;
    const actorId = actorIdOf(user);

    try {
      await patchConfigFields(
        BASE_PRINCIPAL_TYPE,
        BASE_PRINCIPAL_ID,
        PrincipalModel.ROLE,
        {
          [`${POLICY_FIELD}.${area}`]: restricted,
          [`${RESERVED_SECTION}.tenantAdminRestrictions.updatedAt`]: new Date().toISOString(),
          [`${RESERVED_SECTION}.tenantAdminRestrictions.updatedBy`]: actorId,
        },
        0,
        undefined,
        GLOBAL_SCOPE,
      );
    } catch (error) {
      logger.error(`[panelPolicy] falha ao gravar a política: ${(error as Error).message}`);
      return res.status(500).json({ error: 'Failed to update panel policy' });
    }

    /* A política muda o que o painel mostra e o que a API aceita; o cache de config
     * global tem de ser derrubado, senão a mudança só vale no próximo ciclo. */
    if (invalidateConfigCaches) {
      try {
        await invalidateConfigCaches(undefined);
      } catch (error) {
        logger.warn(`[panelPolicy] invalidação de cache falhou: ${(error as Error).message}`);
      }
    }

    if (recordAudit) {
      try {
        await recordAudit({
          action: 'panel_policy.update',
          actorId,
          actorName: (user as { name?: string }).name ?? '',
          targetPrincipalType: 'role',
          targetPrincipalId: BASE_PRINCIPAL_ID,
          tenantId: user.tenantId,
          metadata: { area, restricted },
        });
      } catch (error) {
        logger.warn(`[panelPolicy] auditoria não registrada: ${(error as Error).message}`);
      }
    } else {
      logger.warn('[panelPolicy] auditoria indisponível: alteração de política sem registro');
    }

    const restrictions = await getRestrictions();
    return res.status(200).json({ areas: restrictions, canManagePolicy: true });
  }

  return { getPanelPolicy, updatePanelPolicy, getRestrictions };
}
