import { Types } from 'mongoose';
import { PermissionBits, ResourceType, hasPermissions } from 'librechat-data-provider';

type Principal = { principalType: string; principalId?: string | Types.ObjectId };
type UserLike = { id: string; role?: string; tenantId?: string };

/** VIEW predicates over the tenant's governed resources, resolved once per call. */
type Governance = {
  isGovernedEndpoint: (endpoint: string) => boolean;
  canViewEndpoint: (endpoint: string) => boolean;
  canViewModel: (endpoint: string, modelId: string) => boolean;
};

/**
 * Shape of the `modelSpecs` block served by /api/config. Kept structural (and
 * generic at the call site) so this module stays decoupled from the config
 * types — only `preset.endpoint` / `preset.model` and `addedEndpoints` matter
 * for governance.
 */
export type GovernableSpecsConfig = {
  addedEndpoints?: string[];
  list?: Array<{ preset?: { endpoint?: string; model?: string } }>;
};

export interface ModelAccessDeps {
  getGovernedResourceMap: (tenantId?: string) => Promise<{
    endpoints: Map<string, Types.ObjectId>;
    models: Map<string, Types.ObjectId>;
    /** Chaves `endpoint::modelId` governadas por OUTRA empresa. Negam, não liberam. */
    foreignModels?: Set<string>;
  }>;
  getUserPrincipals: (args: { userId: string; role?: string | null }) => Promise<Principal[]>;
  getEffectivePermissionsForResources: (
    principals: Principal[],
    resourceType: string,
    resourceIds: Array<string | Types.ObjectId>,
  ) => Promise<Map<string, number>>;
}

/**
 * Canonicalize an endpoint or `endpoint::modelId` key for case/whitespace-
 * insensitive matching. Prevents governed models from slipping through when
 * the registered id differs only by case (e.g. `GPT-4` vs `gpt-4`). `::` is
 * unaffected by lowercasing, so normalizing the composite key is equivalent to
 * normalizing each part.
 */
function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

/** Re-key a set of composite keys so lookups are case-insensitive. */
function normalizeSet(values?: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const value of values ?? []) {
    out.add(normalizeKey(value));
  }
  return out;
}

/** Re-key a resource map with normalized keys so lookups are case-insensitive. */
function normalizeMap(map: Map<string, Types.ObjectId>): Map<string, Types.ObjectId> {
  const out = new Map<string, Types.ObjectId>();
  for (const [key, id] of map) {
    out.set(normalizeKey(key), id);
  }
  return out;
}

export interface ModelAccess {
  filterModelsByAccess: (
    modelsConfig: Record<string, string[]>,
    user: UserLike,
  ) => Promise<Record<string, string[]>>;
  filterModelSpecsByAccess: <T extends GovernableSpecsConfig | null | undefined>(
    specsConfig: T,
    user: UserLike,
  ) => Promise<T>;
  canUseModel: (endpoint: string, modelId: string, user: UserLike) => Promise<boolean>;
}

export function createModelAccess(deps: ModelAccessDeps): ModelAccess {
  /** Resolve VIEW permission for a set of resourceIds of one resourceType. */
  async function viewMap(
    principals: Principal[],
    resourceType: string,
    ids: Types.ObjectId[],
  ): Promise<Map<string, number>> {
    if (ids.length === 0) {
      return new Map();
    }
    return deps.getEffectivePermissionsForResources(principals, resourceType, ids);
  }

  /**
   * Resolve the user's VIEW permission over every governed resource of the
   * tenant, in one round-trip per resource type. Returns `null` when nothing is
   * governed, so callers can short-circuit and stay backward compatible.
   */
  async function resolveGovernance(user: UserLike): Promise<Governance | null> {
    const {
      endpoints: rawEndpoints,
      models: rawModels,
      foreignModels: rawForeignModels,
    } = await deps.getGovernedResourceMap(user.tenantId);
    /**
     * Governança de outra empresa também conta para não curto-circuitar: se existir, há o
     * que negar, mesmo que esta empresa não tenha governado nada.
     */
    if (rawEndpoints.size === 0 && rawModels.size === 0 && (rawForeignModels?.size ?? 0) === 0) {
      return null;
    }
    const endpoints = normalizeMap(rawEndpoints);
    const models = normalizeMap(rawModels);
    const foreignModels = normalizeSet(rawForeignModels);
    const principals = await deps.getUserPrincipals({ userId: user.id, role: user.role });

    const endpointPerms = await viewMap(principals, ResourceType.ENDPOINT, [...endpoints.values()]);
    const modelPerms = await viewMap(principals, ResourceType.MODEL, [...models.values()]);

    const isGovernedEndpoint = (endpoint: string) => endpoints.has(normalizeKey(endpoint));

    /** Ungoverned resources are always viewable — governance is opt-in. */
    const canViewEndpoint = (endpoint: string) => {
      const resourceId = endpoints.get(normalizeKey(endpoint));
      if (!resourceId) {
        return true;
      }
      return hasPermissions(endpointPerms.get(resourceId.toString()) ?? 0, PermissionBits.VIEW);
    };

    const canViewModel = (endpoint: string, modelId: string) => {
      const key = normalizeKey(`${endpoint}::${modelId}`);
      const resourceId = models.get(key);
      if (resourceId) {
        return hasPermissions(modelPerms.get(resourceId.toString()) ?? 0, PermissionBits.VIEW);
      }
      /**
       * Governado por OUTRA empresa. Não é "sem governança" — é "não é seu". Ler isso como
       * liberação deixava um modelo restrito pela empresa A aberto para a empresa B, porque a
       * consulta só trazia a governança da própria empresa e o resto caía no default
       * permissivo. A regra própria, quando existe, tem precedência sobre esta.
       */
      if (foreignModels.has(key)) {
        return false;
      }
      return true;
    };

    return { isGovernedEndpoint, canViewEndpoint, canViewModel };
  }

  async function filterModelsByAccess(
    modelsConfig: Record<string, string[]>,
    user: UserLike,
  ): Promise<Record<string, string[]>> {
    const governance = await resolveGovernance(user);
    if (!governance) {
      return modelsConfig; // nothing governed -> backward compatible
    }

    const result: Record<string, string[]> = {};
    for (const [endpoint, list] of Object.entries(modelsConfig)) {
      if (!governance.canViewEndpoint(endpoint)) {
        continue; // whole endpoint hidden
      }
      const filtered = (Array.isArray(list) ? list : []).filter((modelId) =>
        governance.canViewModel(endpoint, modelId),
      );
      if (filtered.length > 0 || !governance.isGovernedEndpoint(endpoint)) {
        result[endpoint] = filtered;
      }
    }
    return result;
  }

  async function canUseModel(endpoint: string, modelId: string, user: UserLike): Promise<boolean> {
    const {
      endpoints: rawEndpoints,
      models: rawModels,
      foreignModels: rawForeignModels,
    } = await deps.getGovernedResourceMap(user.tenantId);
    const endpoints = normalizeMap(rawEndpoints);
    const models = normalizeMap(rawModels);
    const modelKey = normalizeKey(`${endpoint}::${modelId}`);
    const endpointResourceId = endpoints.get(normalizeKey(endpoint));
    const modelResourceId = models.get(modelKey);
    if (!modelResourceId && normalizeSet(rawForeignModels).has(modelKey)) {
      /**
       * Mesma regra da listagem, aplicada na invocação: modelo governado por outra empresa
       * é negado, não liberado. Sem isto, esconder na lista não bastava — bastava mandar o
       * `model` no corpo da completion para usar o modelo de outra empresa.
       */
      return false;
    }
    if (!endpointResourceId && !modelResourceId) {
      return true; // ungoverned
    }
    const principals = await deps.getUserPrincipals({ userId: user.id, role: user.role });
    if (endpointResourceId) {
      const bits =
        (await viewMap(principals, ResourceType.ENDPOINT, [endpointResourceId])).get(
          endpointResourceId.toString(),
        ) ?? 0;
      if (!hasPermissions(bits, PermissionBits.VIEW)) {
        return false;
      }
    }
    if (modelResourceId) {
      const bits =
        (await viewMap(principals, ResourceType.MODEL, [modelResourceId])).get(
          modelResourceId.toString(),
        ) ?? 0;
      if (!hasPermissions(bits, PermissionBits.VIEW)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Apply the same governance to the `modelSpecs` block of /api/config.
   *
   * The chat's model picker is built from `modelSpecs.list` — and under
   * `enforce: true` it is built from *nothing else*. Filtering only
   * GET /api/models therefore left every governed model listed for every user
   * as soon as an admin marked it visible in the admin panel; the restriction
   * only surfaced later as a 403 on the completion path.
   */
  async function filterModelSpecsByAccess<T extends GovernableSpecsConfig | null | undefined>(
    specsConfig: T,
    user: UserLike,
  ): Promise<T> {
    if (!specsConfig) {
      return specsConfig;
    }
    const governance = await resolveGovernance(user);
    if (!governance) {
      return specsConfig; // nothing governed -> backward compatible
    }

    const filtered = { ...specsConfig };

    if (Array.isArray(specsConfig.list)) {
      filtered.list = specsConfig.list.filter((spec) => {
        const endpoint = spec?.preset?.endpoint;
        if (!endpoint) {
          return true; // not attributable to a governed resource
        }
        if (!governance.canViewEndpoint(endpoint)) {
          return false;
        }
        const model = spec?.preset?.model;
        return !model || governance.canViewModel(endpoint, model);
      });
    }

    if (Array.isArray(specsConfig.addedEndpoints)) {
      filtered.addedEndpoints = specsConfig.addedEndpoints.filter((endpoint) =>
        governance.canViewEndpoint(endpoint),
      );
    }

    return filtered;
  }

  return { filterModelsByAccess, filterModelSpecsByAccess, canUseModel };
}
