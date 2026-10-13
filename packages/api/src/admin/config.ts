import {
  logger,
  isGlobalAdmin,
  isValidTenantId,
  getConfigFieldIssues,
  applyConfigTombstones,
  getConfigOverrideIssues,
  BASE_CONFIG_PRINCIPAL_ID,
  TENANT_ID_ERROR_MESSAGE,
} from '@librechat/data-schemas';
import {
  BASE_PRINCIPAL_CONFIG_SECTIONS,
  BASE_ONLY_CONFIG_SECTIONS,
  PrincipalType,
  PrincipalModel,
  INTERFACE_PERMISSION_FIELDS,
  RUNTIME_CONFIG_INTERFACE_FIELDS,
  PERMISSION_SUB_KEYS,
  hasProcessMCPServerConfig,
  isProcessMCPServerConfig,
  isProcessMCPServerField,
} from 'librechat-data-provider';
import type {
  AppConfig,
  ConfigScope,
  ConfigSection,
  IConfig,
  SystemCapability,
  ConfigOverrideIssue,
} from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import { getKnownTenantIds } from '~/tenant/resolve';
import type { Types, ClientSession } from 'mongoose';
import type { Response } from 'express';
import type { CapabilityUser } from '~/middleware/capabilities';
import type { ServerRequest } from '~/types/http';
import {
  RESERVED_SECTION,
  RESERVED_SECTIONS,
  hasOwnKey,
  decideSections,
  hiddenSectionsFor,
  resolveRestrictions,
  type PanelArea,
} from './areaRestrictions';
import {
  encryptConfigSecretFields,
  encryptConfigSecrets,
  getConfigSecretMutationPaths,
  getConfigSecretInputError,
  getConfigSecretSections,
  isConfigSecretAncestorPath,
  isConfigSecretDescendantPath,
  isConfigSecretPreservablePatch,
  preserveConfigSecrets,
  redactConfigSecrets,
} from './secrets';
import {
  encryptSsoSecretFields,
  encryptSsoSecrets,
  preserveOpenIdProviderSecrets,
  redactSsoSecrets,
  redactSsoSecretsInDocument,
} from './ssoSecrets';
import { checkModelSpecsModelIds } from '~/services/litellmCatalog';

const UNSAFE_SEGMENTS = /(?:^|\.)(__[\w]*|constructor|prototype)(?:\.|$)/;
const MAX_PATCH_ENTRIES = 100;
const DEFAULT_PRIORITY = 10;
const BASE_ONLY_OVERRIDE_SECTIONS = new Set<string>(BASE_ONLY_CONFIG_SECTIONS);
const BASE_PRINCIPAL_OVERRIDE_SECTIONS = new Set<string>(BASE_PRINCIPAL_CONFIG_SECTIONS);
const PROCESS_MCP_CONFIG_ERROR =
  'Process-backed MCP servers can only be configured in librechat.yaml';
const LANGFUSE_HEADERS_CONFIG_ERROR =
  'Langfuse request headers can only be configured in librechat.yaml';

/**
 * Langfuse export headers carry proxy/gateway credentials, but they are a map
 * of values rather than one scalar path, so the config secret registry cannot
 * encrypt them at rest or mask them on read. Keeping them out of stored
 * overrides is what makes them deployment-level: an admin-written map would sit
 * in Mongo in plaintext and come back in plaintext, unlike `langfuse.secretKey`.
 */
function isLangfuseHeadersFieldPath(fieldPath: string): boolean {
  return fieldPath === 'langfuse.headers' || fieldPath.startsWith('langfuse.headers.');
}

/**
 * Whether an overrides payload carries Langfuse headers under any spelling.
 *
 * `overrides` is a Mixed document written wholesale, so a dotted property name
 * survives verbatim: `{ langfuse: { "headers.X-Token": "..." } }` and
 * `{ "langfuse.headers": {...} }` both persist a credential that the nested-map
 * redactor never walks, and a later read returns it unchanged.
 */
function hasLangfuseHeadersOverride(rawOverrides: Record<string, unknown>): boolean {
  for (const key of Object.keys(rawOverrides)) {
    if (key === 'langfuse.headers' || key.startsWith('langfuse.headers.')) {
      return true;
    }
  }

  const rawLangfuse = rawOverrides.langfuse;
  if (rawLangfuse == null || typeof rawLangfuse !== 'object' || Array.isArray(rawLangfuse)) {
    return false;
  }
  return Object.keys(rawLangfuse).some((key) => key === 'headers' || key.startsWith('headers.'));
}

/** Entrada de provedor de identidade exposta para rotulagem, sem nada além disso. */
export interface IdentityProviderLabel {
  id: string;
  name: string;
}

/**
 * Documento de config como ele sai de uma LEITURA — que não é o que entra numa
 * escrita. Os dois campos extra existem porque o filtro de área remove seções: sem
 * eles a tela não sabe distinguir "vazio" de "escondido", nem consegue rotular
 * provedor de identidade.
 */
export type ConfigLeitura = IConfig & {
  restrictedSections?: string[];
  identityProviderCatalog?: IdentityProviderLabel[];
};

/**
 * Lê `openIdProviders` sem confiar no tipo declarado.
 *
 * `overrides` é campo Mixed gravado caminho por caminho (`$set` em
 * `overrides.ssoProviders.openIdProviders.0.enabled`). Quando o pai ainda não
 * existe, o Mongo cria OBJETO indexado — `{ "0": { … } }` — onde o tipo promete
 * array. Não é hipótese: essa forma já derrubou a tela de Usuários em produção.
 * Qualquer outra coisa vira lista vazia, porque rótulo faltando é perda cosmética e
 * exceção é a tela inteira.
 */
function normalizarProvedores(bruto: unknown): unknown[] {
  if (Array.isArray(bruto)) {
    return bruto;
  }
  if (bruto === null || typeof bruto !== 'object') {
    return [];
  }
  return Object.entries(bruto as Record<string, unknown>)
    .filter(([chave]) => /^\d+$/.test(chave))
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([, valor]) => valor);
}

export function isValidFieldPath(path: string): boolean {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    !path.startsWith('.') &&
    !path.endsWith('.') &&
    !path.includes('..') &&
    !path.includes('$') &&
    !UNSAFE_SEGMENTS.test(path)
  );
}

export function getTopLevelSection(fieldPath: string): string {
  return fieldPath.split('.')[0];
}

function isBaseOnlyFieldPath(fieldPath: string): boolean {
  return BASE_ONLY_OVERRIDE_SECTIONS.has(getTopLevelSection(fieldPath));
}

function isProcessMCPServerFieldPath(fieldPath: string, value: unknown): boolean {
  const [section, _serverName, field] = fieldPath.split('.');
  if (section !== 'mcpServers' && section !== 'mcpConfig') {
    return false;
  }
  if (field == null) {
    return fieldPath === section
      ? hasProcessMCPServerConfig(value)
      : isProcessMCPServerConfig(value);
  }
  return isProcessMCPServerField(field) || (field === 'type' && value === 'stdio');
}

/**
 * Returns true if `fieldPath` targets an interface permission field or permission sub-key.
 *
 * - `"interface.prompts"` → true (boolean permission field)
 * - `"interface.agents.use"` → true (permission sub-key)
 * - `"interface.mcpServers"` → true (entire composite field)
 * - `"interface.mcpServers.use"` → true (permission sub-key)
 * - `"interface.mcpServers.placeholder"` → false (UI-only sub-key)
 * - `"interface.peoplePicker.users"` → true (all peoplePicker sub-keys are permissions)
 * - `"interface.modelSelect"` → false (UI-only field)
 */
function isInterfacePermissionPath(fieldPath: string): boolean {
  const parts = fieldPath.split('.');
  if (parts[0] !== 'interface' || parts.length < 2) {
    return false;
  }
  if (!INTERFACE_PERMISSION_FIELDS.has(parts[1])) {
    return false;
  }
  // "interface.<permField>" with no sub-key → permission (blocks the whole field),
  // EXCEPT dual-purpose runtime fields (e.g. schedules) whose bare top-level value
  // is a runtime enable toggle, not a permission — those must pass through so admin
  // field patches/tombstones can set or clear them (their .use/.create permission
  // sub-keys are still blocked below).
  if (parts.length === 2) {
    return !RUNTIME_CONFIG_INTERFACE_FIELDS.has(parts[1]);
  }
  // "interface.<permField>.<subKey>" → only block if sub-key is a permission bit
  return PERMISSION_SUB_KEYS.has(parts[2]);
}

/**
 * Collapses an explicit disable on a dual-purpose runtime interface field (e.g. `schedules`)
 * to its boolean form.
 *
 * For these fields `use` is BOTH a permission bit — stripped from DB overrides — and the
 * runtime disable signal. Stripping it alone would leave `{ maxPerUser: 2 }`, which
 * `getLimits` reads as ENABLED because an object opts in unless it sets `use: false`. An
 * override written to stop scheduled billing for a principal would therefore start it.
 * Other object forms are left alone so a principal can still narrow limits.
 */
function normalizeRuntimeInterfaceValue(field: string, value: unknown): unknown {
  if (!RUNTIME_CONFIG_INTERFACE_FIELDS.has(field)) {
    return value;
  }
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  return (value as Record<string, unknown>).use === false ? false : value;
}

/** Applies {@link normalizeRuntimeInterfaceValue} to a bare `interface.<field>` patch. */
function normalizeInterfaceFieldPatch(fieldPath: string, value: unknown): unknown {
  const parts = fieldPath.split('.');
  if (parts[0] !== 'interface' || parts.length !== 2) {
    return value;
  }
  return normalizeRuntimeInterfaceValue(parts[1], value);
}

export interface AdminConfigDeps {
  listAllConfigs: (filter?: { isActive?: boolean }, session?: ClientSession) => Promise<IConfig[]>;
  findConfigByPrincipal: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    options?: { includeInactive?: boolean },
    session?: ClientSession,
    readScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  upsertConfig: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    overrides: Partial<TCustomConfig>,
    priority: number,
    session?: ClientSession,
    options?: { expectEmpty?: boolean; preservePriority?: boolean },
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  patchConfigFields: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    fields: Record<string, unknown>,
    priority: number,
    session?: ClientSession,
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  tombstoneConfigField: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    fieldPath: string,
    priority: number,
    session?: ClientSession,
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  unsetConfigField: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    fieldPath: string,
    session?: ClientSession,
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  deleteConfig: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    session?: ClientSession,
    options?: { expectEmpty?: boolean },
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  toggleConfigActive: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    isActive: boolean,
    session?: ClientSession,
    options?: { expectEmpty?: boolean },
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  hasConfigCapability: (
    user: CapabilityUser,
    section: ConfigSection | null,
    verb?: 'manage' | 'read',
  ) => Promise<boolean>;
  /** Pre-flight-only: whether the caller holds any config-read capability at all (broad or any section), so a zero-access caller 403s before a DB fetch. */
  hasAnyConfigReadAccess?: (user: CapabilityUser) => Promise<boolean>;
  /** Resolves which of a set of sections the caller can read in a single batched query. */
  getReadableConfigSections?: (
    user: CapabilityUser,
    sections: ConfigSection[],
  ) => Promise<{ broad: boolean; sections: Set<string> }>;
  hasCapability?: (user: CapabilityUser, capability: SystemCapability) => Promise<boolean>;
  getAppConfig?: (options?: {
    role?: string;
    userId?: string;
    tenantId?: string;
    baseOnly?: boolean;
  }) => Promise<AppConfig>;
  /** Invalidate all config-related caches after a mutation. */
  invalidateConfigCaches?: (tenantId?: string) => Promise<void>;
  /**
   * Restrições de área vigentes, lidas SEMPRE do documento global.
   *
   * Injetada (e não importada) para reusar a MESMA instância de
   * `createAdminPanelPolicyHandlers`, evitando duas leituras da política por
   * request. Ausente ⇒ nenhuma área é restrita, que é o comportamento de antes
   * desta feature: um deploy com a rota de política fora do ar não pode travar a
   * edição de config para todo mundo.
   */
  getAreaRestrictions?: () => Promise<Record<PanelArea, boolean>>;
  /**
   * `AdminAuditLog` vive em `api/server/services/` e não é alcançável daqui, então
   * entra injetado. Usado só para registrar escrita do admin global em documento de
   * OUTRA empresa — o caso que, sem registro, fica indistinguível de uma escrita
   * comum quando alguém for investigar uma configuração alterada.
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
  /**
   * Nomes de modelo que existem de fato no gateway, para a checagem de integridade
   * das `modelSpecs`. `null` significa "não foi possível verificar".
   *
   * Opcional de propósito: um deploy que não injeta isto continua salvando
   * normalmente, só sem o aviso. A checagem nunca decide se a escrita acontece.
   */
  getLiveModelNames?: () => Promise<Set<string> | null>;
}

// ── Validation helpers ───────────────────────────────────────────────

const CONFIG_PRINCIPAL_TYPES = new Set([
  PrincipalType.USER,
  PrincipalType.GROUP,
  PrincipalType.ROLE,
]);

function validatePrincipalType(value: string): value is PrincipalType {
  return CONFIG_PRINCIPAL_TYPES.has(value as PrincipalType);
}

function principalModel(type: PrincipalType): PrincipalModel {
  switch (type) {
    case PrincipalType.USER:
      return PrincipalModel.USER;
    case PrincipalType.GROUP:
      return PrincipalModel.GROUP;
    case PrincipalType.ROLE:
      return PrincipalModel.ROLE;
    case PrincipalType.PUBLIC:
      return PrincipalModel.ROLE;
    default: {
      const _exhaustive: never = type;
      logger.warn(`[adminConfig] Unmapped PrincipalType: ${String(_exhaustive)}`);
      return PrincipalModel.ROLE;
    }
  }
}

/**
 * Ator normalizado a partir do request.
 *
 * Exportado, e não duplicado em cada módulo de admin: a propagação do
 * `crossTenantRead` abaixo é load-bearing e já custou um bug — uma segunda cópia é
 * exatamente como ela volta a divergir.
 */
export function getCapabilityUser(req: ServerRequest): CapabilityUser | null {
  if (!req.user) {
    return null;
  }
  return {
    id: req.user.id ?? req.user._id?.toString() ?? '',
    role: req.user.role ?? '',
    tenantId: (req.user as { tenantId?: string }).tenantId,
    /* Load-bearing para a restrição de áreas: sem esta flag, `isGlobalAdmin`
     * devolve falso para o admin global PROMOVIDO e ele perde Configuração, SSO e
     * Personalização — o oposto do pretendido. */
    crossTenantRead: (req.user as { crossTenantRead?: boolean }).crossTenantRead,
  };
}

const OPENID_PROVIDERS_PATH = 'ssoProviders.openIdProviders';
const MODEL_SPECS_PATH = 'modelSpecs';

/**
 * Seções que existem SÓ no banco: vivem fora do `configSchema` por decisão de
 * projeto (ver `brandingSchema` e `costTrackingSchema` em data-provider, que
 * são `TDbOverrides`, não `TCustomConfig`).
 *
 * A consequência é que nenhum payload de configuração — o YAML do import
 * incluído — consegue expressá-las. Um PUT que substitui `overrides` inteiro
 * as apagava: importar um YAML deixava os modelos certos e devolvia o login,
 * as cores e a moeda ao padrão, sem erro nenhum.
 *
 * Preservá-las NÃO afrouxa o full-replace: o que o schema expressa continua
 * sendo substituído por inteiro, que é o que o import quer.
 */
/**
 * Seções que vivem só no banco e o PUT full-replace precisa preservar: não vêm do
 * YAML, então um replace que as omitisse as apagaria.
 *
 * `adminPanel` está aqui porque é onde a política de restrição de áreas mora —
 * sem isso, o primeiro PUT de Configuração apagaria as restrições e liberaria
 * tudo para todas as empresas, em silêncio.
 *
 * `balance` está aqui pela razão espelhada: se um deploy antigo gravou um
 * override do interruptor de orçamento, um replace que o omitisse mudaria o
 * enforcement de gasto como efeito colateral de importar um YAML. Escrever nele
 * já é barrado (`RESERVED_SECTIONS`); isto cuida de não destruí-lo.
 */
const DB_ONLY_SECTIONS = ['branding', 'costTracking', 'adminPanel', 'balance'] as const;

/**
 * `AppConfig` keys exempt from the generic per-key `read:configs:<section>`
 * lookup in `filterSectionsByReadAccess`, for three distinct reasons:
 * - `paths` is a server-computed constant (resolved at module load), not a
 *   `TCustomConfig` section, so no `read:configs:<section>` grant could ever
 *   apply to it.
 * - `config` is the nested container whose contents are filtered separately
 *   below; checking the outer key against a nonexistent `read:configs:config`
 *   grant would always fail and strip the whole object, including sections
 *   the caller legitimately holds.
 * - `availableTools` is derived from the `filteredTools`/`includedTools`
 *   sections plus a filesystem scan, not itself a grantable section. It gets
 *   its own explicit check below, gated on those two source sections, rather
 *   than a lookup against the nonexistent `read:configs:availableTools`.
 * Real `TCustomConfig` sections (e.g. `fileStrategy`) must never be added
 * here: exempting one would return it to every caller regardless of grants.
 */
const STRUCTURAL_APP_CONFIG_KEYS = new Set(['paths', 'availableTools', 'config']);

/**
 * Top-level `AppConfig` response field → canonical `ConfigSection` name.
 * `getAppConfig` renames a few sections in the resolved payload
 * (`interface` → `interfaceConfig`, `turnstile` → `turnstileConfig`,
 * `mcpServers` → `mcpConfig`). The read-grant capability is keyed by the
 * canonical section name, so the top-level filter must normalize through
 * this map before calling `canRead`. Otherwise a caller holding
 * `read:configs:interface` gets `interfaceConfig` incorrectly stripped
 * because no section named "interfaceConfig" exists to grant.
 */
const APP_CONFIG_FIELD_TO_SECTION: Readonly<Record<string, string>> = {
  interfaceConfig: 'interface',
  turnstileConfig: 'turnstile',
  mcpConfig: 'mcpServers',
};

type ReadableSections = { broad: boolean; sections: ReadonlySet<string> };

function canReadSection(readable: ReadableSections, section: string): boolean {
  return readable.broad || readable.sections.has(section);
}

/** Strips every top-level key not in `preserveKeys` that `canRead` rejects. */
function filterSectionsByReadAccess<T extends Record<string, unknown>>(
  obj: T,
  canRead: (section: string) => boolean,
  preserveKeys: Set<string> = new Set(),
): T {
  const result: Record<string, unknown> = { ...obj };
  for (const key of Object.keys(result)) {
    if (!preserveKeys.has(key) && !canRead(key)) {
      delete result[key];
    }
  }
  return result as T;
}

function filterConfigDocForReadAccess(config: IConfig, readable: ReadableSections): IConfig {
  const canRead = (section: string): boolean => canReadSection(readable, section);
  const filteredOverrides = filterSectionsByReadAccess(
    (config.overrides ?? {}) as Record<string, unknown>,
    canRead,
  );

  let filteredTombstones = config.tombstones;
  if (config.tombstones?.length) {
    filteredTombstones = config.tombstones.filter((path) => canRead(getTopLevelSection(path)));
  }

  return {
    ...config,
    overrides: filteredOverrides as Partial<TCustomConfig>,
    tombstones: filteredTombstones,
  } as IConfig;
}

function filterAppConfigForReadAccess(appConfig: AppConfig, readable: ReadableSections): AppConfig {
  const canRead = (section: string): boolean => canReadSection(readable, section);
  const canReadTopLevelField = (field: string): boolean =>
    canRead(APP_CONFIG_FIELD_TO_SECTION[field] ?? field);

  const filtered = filterSectionsByReadAccess(
    appConfig as unknown as Record<string, unknown>,
    canReadTopLevelField,
    STRUCTURAL_APP_CONFIG_KEYS,
  );
  if (!canRead('filteredTools') && !canRead('includedTools')) {
    delete (filtered as { availableTools?: unknown }).availableTools;
  }
  const nestedConfig = (filtered as { config?: Record<string, unknown> }).config;
  if (nestedConfig != null && typeof nestedConfig === 'object') {
    (filtered as { config?: unknown }).config = filterSectionsByReadAccess(nestedConfig, canRead);
  }
  return filtered as unknown as AppConfig;
}

/** All section names an `IConfig` document's overrides/tombstones could reference. */
function collectConfigSections(config: IConfig): string[] {
  return [
    ...Object.keys(config.overrides ?? {}),
    ...(config.tombstones ?? []).map(getTopLevelSection),
  ];
}

/** All section names an `AppConfig` response could reference, normalized to canonical section names. */
function collectAppConfigSections(appConfig: AppConfig): string[] {
  const topLevel = Object.keys(appConfig)
    .filter((key) => !STRUCTURAL_APP_CONFIG_KEYS.has(key))
    .map((key) => APP_CONFIG_FIELD_TO_SECTION[key] ?? key);
  const nested = (appConfig as unknown as { config?: Record<string, unknown> }).config;
  return [...topLevel, ...(nested ? Object.keys(nested) : [])];
}

function redactConfigForResponse(config: IConfig): IConfig {
  const safeConfig = JSON.parse(JSON.stringify(config)) as IConfig;
  if (safeConfig.overrides) {
    redactConfigSecrets(safeConfig.overrides);
  }
  return safeConfig;
}

function redactAppConfigForResponse(appConfig: AppConfig): AppConfig {
  const safeConfig = JSON.parse(JSON.stringify(appConfig)) as AppConfig & { config?: unknown };
  redactConfigSecrets(safeConfig);
  if (safeConfig.config != null && typeof safeConfig.config === 'object') {
    redactConfigSecrets(safeConfig.config);
  }
  return safeConfig;
}

/**
 * Documento pronto para sair do servidor: as DUAS redações de segredo — a do registro
 * do upstream (`./secrets`, apaga o campo) e a de SSO (`./ssoSecrets`, devolve `''`,
 * que o formulário de SSO lê como "manter"). Toda resposta com documento passa por
 * aqui, inclusive as de escrita.
 */
function redigirDocumento(config: IConfig | null): IConfig | null {
  return config ? (redactSsoSecretsInDocument(redactConfigForResponse(config)) ?? null) : config;
}

/** Mesmas duas redações no `AppConfig` do `/base`, nos dois níveis (topo e `config`, o YAML). */
function redigirAppConfig(appConfig: AppConfig): AppConfig {
  const redigido = redactSsoSecrets(redactAppConfigForResponse(appConfig)) as AppConfig & {
    config?: unknown;
  };
  if (redigido.config != null && typeof redigido.config === 'object') {
    redigido.config = redactSsoSecrets(redigido.config);
  }
  return redigido;
}

/** Reports only the paths and stable codes: schema messages can echo the submitted values. */
function invalidOverrideResponse(res: Response, issues: ConfigOverrideIssue[]): Response {
  return res.status(400).json({
    error: 'Invalid config override',
    code: 'CONFIG_OVERRIDE_INVALID',
    issues: issues.map(({ path, code }) => ({ path, code })),
  });
}

function preservePatchedConfigSecretFields(
  fields: Record<string, unknown>,
  existingOverrides?: unknown,
): Record<string, unknown> {
  const result = { ...fields };
  for (const [fieldPath, value] of Object.entries(result)) {
    if (isConfigSecretPreservablePatch(fieldPath, value)) {
      result[fieldPath] = preserveConfigSecrets(value, existingOverrides, fieldPath);
    }
  }
  return result;
}

// ── Handler factory ──────────────────────────────────────────────────

export function createAdminConfigHandlers(deps: AdminConfigDeps): {
  listConfigs: (req: ServerRequest, res: Response) => Promise<Response>;
  getBaseConfig: (req: ServerRequest, res: Response) => Promise<Response>;
  getConfig: (req: ServerRequest, res: Response) => Promise<Response>;
  upsertConfigOverrides: (req: ServerRequest, res: Response) => Promise<Response>;
  patchConfigField: (req: ServerRequest, res: Response) => Promise<Response>;
  tombstoneConfigField: (req: ServerRequest, res: Response) => Promise<Response>;
  deleteConfigField: (req: ServerRequest, res: Response) => Promise<Response>;
  deleteConfigOverrides: (req: ServerRequest, res: Response) => Promise<Response>;
  toggleConfig: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  const {
    listAllConfigs,
    findConfigByPrincipal,
    upsertConfig,
    patchConfigFields,
    tombstoneConfigField: writeConfigTombstone,
    unsetConfigField,
    deleteConfig,
    toggleConfigActive,
    hasConfigCapability,
    hasAnyConfigReadAccess = async () => false,
    getReadableConfigSections = async (u, sections) => {
      if (await hasConfigCapability(u, null, 'read')) {
        return { broad: true, sections: new Set(sections) };
      }
      const held = await Promise.all(
        sections.map((section) => hasConfigCapability(u, section, 'read')),
      );
      return { broad: false, sections: new Set(sections.filter((_, i) => held[i])) };
    },
    hasCapability = async () => false,
    getAppConfig,
    invalidateConfigCaches,
    getAreaRestrictions,
    recordAudit,
    getLiveModelNames,
  } = deps;

  /** The deployment's `librechat.yaml` config, which overrides are validated on top of. */
  async function getBaseYamlConfig(tenantId?: string): Promise<Partial<TCustomConfig>> {
    if (!getAppConfig) {
      return {};
    }
    const appConfig = await getAppConfig({ tenantId, baseOnly: true });
    return appConfig?.config ?? {};
  }

  /**
   * Aviso de integridade das `modelSpecs` que acabaram de ser gravadas.
   *
   * Roda DEPOIS da escrita e engole qualquer erro: a exigência é que uma
   * indisponibilidade do gateway não bloqueie nem invalide a gravação. O pior caso
   * é a resposta sair sem aviso. Não toca autorização: as checagens de área e de
   * alvo já aconteceram antes de a escrita existir.
   */
  async function modelSpecsWarning(modelSpecs: unknown): Promise<string | null> {
    if (modelSpecs === undefined || !getLiveModelNames) {
      return null;
    }
    try {
      return checkModelSpecsModelIds(modelSpecs, await getLiveModelNames());
    } catch (error) {
      logger.warn('[adminConfig] live catalog check unavailable', error);
      return null;
    }
  }

  /**
   * Alvo EXPLÍCITO da operação, resolvido a partir do ator e de `?tenantId=`.
   *
   * O contrato que a decisão do dono estabeleceu:
   * - **admin global** (`isGlobalAdmin`, inclui o promovido com `crossTenantRead`):
   *   alvo padrão é o documento **global**. Antes, o promovido gravava no documento
   *   da PRÓPRIA empresa, porque o alvo vinha do contexto ALS — e a intenção dele ao
   *   editar Configuração é a plataforma, não a empresa dele.
   * - `?tenantId=X` redireciona para o documento da empresa X, **só** para o global.
   * - **admin de empresa** que manda `?tenantId=` recebe **403**: ele não escolhe
   *   alvo, nem o próprio. Silenciar o parâmetro seria pior — a tela diria que
   *   gravou onde não gravou.
   *
   * `null` em `error` significa alvo resolvido. `crossTenant` marca escrita do
   * global em documento de empresa, que é o caso que vai para o audit log.
   */
  function resolveWriteTarget(
    req: ServerRequest,
    user: CapabilityUser,
  ):
    | { scope: ConfigScope; crossTenant: boolean; error?: undefined }
    | { error: { status: number; body: Record<string, unknown> } } {
    const bruto = (req.query as { tenantId?: unknown } | undefined)?.tenantId;
    const global = isGlobalAdmin(user);

    /* Array (`?tenantId=a&tenantId=b`) antes de qualquer outra checagem: `typeof []`
     * é `'object'`, então ele atravessaria a validação de string e adiante viraria
     * alvo indefinido. Mesma classe de bug já fechada em `validateTenantIdQuery`. */
    if (Array.isArray(bruto)) {
      return { error: { status: 400, body: { error: 'tenantId cannot be repeated' } } };
    }

    const pedido = typeof bruto === 'string' ? bruto.trim() : '';

    if (!global) {
      if (pedido) {
        return {
          error: {
            status: 403,
            body: { error: 'Only global administrators can target another company' },
          },
        };
      }
      /* Admin de empresa: alvo é a própria empresa, explícito. Não depender do ALS
       * aqui é o que garante que a escrita dele nunca caia no documento global. */
      return { scope: { tenantId: user.tenantId ?? null }, crossTenant: false };
    }

    if (!pedido) {
      return { scope: { tenantId: null }, crossTenant: false };
    }
    if (!isValidTenantId(pedido)) {
      return { error: { status: 400, body: { error: TENANT_ID_ERROR_MESSAGE } } };
    }
    /* Empresa conhecida vem da configuração, nunca inferida: um `?tenantId=` livre
     * criaria documento de Config para empresa inexistente, invisível e órfão. */
    if (!getKnownTenantIds().includes(pedido)) {
      return { error: { status: 400, body: { error: 'tenantId must be a known tenant' } } };
    }
    return { scope: { tenantId: pedido }, crossTenant: true };
  }

  /** Registra escrita do admin global em documento de OUTRA empresa. */
  async function auditarCrossTenant(
    user: CapabilityUser,
    scope: ConfigScope,
    operacao: string,
    detalhe: Record<string, unknown>,
  ) {
    if (!recordAudit || scope.tenantId == null) {
      return;
    }
    try {
      await recordAudit({
        action: `config.${operacao}`,
        actorId: user.id,
        actorName: '',
        targetPrincipalType: 'role',
        targetPrincipalId: '__base__',
        tenantId: scope.tenantId,
        metadata: { ...detalhe, targetTenantId: scope.tenantId },
      });
    } catch (error) {
      /* Auditoria é registro, não gate: perder o log não desfaz uma escrita já
       * feita. A falha fica visível no log de aviso. */
      logger.warn(
        `[adminConfig] auditoria cross-tenant não registrada: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Seções que JÁ ESTÃO no documento alvo.
   *
   * Existe porque as operações de DOCUMENTO — PUT full-replace, apagar o documento,
   * desativar o documento — atingem seções que não aparecem no corpo da requisição.
   * Barrá-las apenas por `configuration` protege contra escrita direta e deixa passar
   * destruição colateral: com `configuration` liberada e `sso` restrita, o admin de
   * empresa não lê nem edita `ssoProviders`, mas apaga a seção inteira mandando um
   * PUT só com o que ele pode. A restrição vale para confidencialidade e para
   * integridade; sem isto valia só para as duas primeiras.
   *
   * Falha na leitura devolve `null`, e o chamador trata como "não sei o que tem lá" —
   * que é motivo para barrar, não para prosseguir.
   */
  async function secoesArmazenadas(
    principalType: PrincipalType,
    principalId: string,
    scope: ConfigScope,
  ): Promise<string[] | null> {
    try {
      const doc = await findConfigByPrincipal(
        principalType,
        principalId,
        { includeInactive: true },
        undefined,
        scope,
      );
      return Object.keys((doc?.overrides as Record<string, unknown> | undefined) ?? {});
    } catch (error) {
      logger.warn(
        `[adminConfig] não consegui ler as seções do documento alvo: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Gate das operações de DOCUMENTO: corpo + o que já está gravado.
   *
   * Devolve `true` quando já respondeu. Leitura falha ⇒ barra com `configuration`,
   * porque autorizar sem saber o que será destruído é o mesmo que não autorizar.
   */
  async function denyIfDocumentRestricted(
    user: CapabilityUser,
    {
      principalType,
      principalId,
      scope,
      bodySections = [],
    }: {
      principalType: PrincipalType;
      principalId: string;
      scope: ConfigScope;
      bodySections?: readonly string[];
    },
    res: Response,
  ): Promise<boolean> {
    /* Sem política de áreas implantada, `denyIfRestricted` libera de qualquer
     * jeito — não pagar a leitura do documento à toa (e não mudar a contagem de
     * leituras que o caminho assign-only do upstream espera). */
    if (!getAreaRestrictions) {
      return false;
    }
    const armazenadas = await secoesArmazenadas(principalType, principalId, scope);
    if (armazenadas === null) {
      return denyIfRestricted(user, ['configuration'], res);
    }
    return denyIfRestricted(user, ['configuration', ...bodySections, ...armazenadas], res);
  }

  /**
   * Barra a operação quando alguma seção pertence a área restrita ao admin global.
   *
   * Roda DEPOIS das capabilities e ANTES de qualquer escrita: a capability diz se o
   * ator sabe mexer naquela seção, a área diz se ele tem alçada sobre ela. São
   * perguntas diferentes e as duas precisam passar.
   *
   * Devolve `true` quando já respondeu — o chamador sai imediatamente.
   *
   * Nega o lote INTEIRO se qualquer seção for barrada, em vez de aplicar a parte
   * permitida: um PATCH parcialmente aplicado deixa a config num estado que o ator
   * não pediu e não consegue inspecionar.
   */
  /**
   * Política efetiva para ESTA requisição.
   *
   * Existe para ser resolvida uma vez e passada adiante. `listConfigs` filtra N
   * documentos; com a política resolvida dentro do filtro, eram N leituras da
   * política por request — e ela é deliberadamente sem cache, então cada uma vai ao
   * banco. Um request de listagem amplificava em N consultas o que é uma só.
   *
   * `undefined` significa "feature não implantada neste ambiente" (dependência
   * ausente), que é diferente de política ilegível — esta restringe.
   */
  async function politicaDaRequisicao(): Promise<Record<PanelArea, boolean> | undefined> {
    if (!getAreaRestrictions) {
      return undefined;
    }
    try {
      return await getAreaRestrictions();
    } catch (error) {
      /* A leitura da política já é fail-closed uma camada abaixo; se ainda assim
       * estourar aqui, restringe tudo — e registra, porque política ilegível em
       * silêncio parece "o dono liberou". */
      logger.warn(`[adminConfig] política ilegível; restringindo: ${(error as Error).message}`);
      return resolveRestrictions(undefined);
    }
  }

  async function denyIfRestricted(
    user: CapabilityUser,
    sections: readonly string[],
    res: Response,
  ): Promise<boolean> {
    if (!getAreaRestrictions) {
      return false;
    }

    const restrictions = (await politicaDaRequisicao()) ?? resolveRestrictions(undefined);

    const decision = decideSections(sections, {
      isGlobal: isGlobalAdmin(user),
      restrictions,
    });
    if (decision.allowed) {
      return false;
    }

    if (decision.reserved) {
      /* Seção reservada: ninguém grava pelos endpoints genéricos, nem o admin
       * global. O motivo vem de `RESERVED_SECTIONS` para a mensagem dizer o que
       * fazer em vez de só recusar. */
      const secao = decision.reservedSection ?? RESERVED_SECTION;
      const motivo = hasOwnKey(RESERVED_SECTIONS, secao)
        ? RESERVED_SECTIONS[secao]
        : 'is not writable here';
      res.status(400).json({ error: `Section "${secao}" ${motivo}` });
      return true;
    }

    /* Log sem valores do payload: a negativa é o fato auditável, o conteúdo
     * tentado pode ter segredo. */
    logger.warn(
      `[adminConfig] AREA_RESTRICTED area=${decision.area} actor=${user.id} tenant=${
        user.tenantId ?? '-'
      }`,
    );
    res.status(403).json({ code: 'AREA_RESTRICTED', area: decision.area });
    return true;
  }

  /**
   * GET / — List all active config overrides.
   */
  async function listConfigs(req: ServerRequest, res: Response): Promise<Response> {
    try {
      const user = getCapabilityUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      if (!(await hasAnyConfigReadAccess(user))) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      const configs = await listAllConfigs();
      /* MESMO filtro e MESMA redação do `getConfig`. Sem isto a restrição de área
       * era contornável por leitura: com tudo restrito, `GET /:type/:id` devolvia
       * só `costTracking`, e este endpoint devolvia `branding`, `modelSpecs` e
       * `ssoProviders` — inclusive o valor cifrado do `clientSecret`, que a redação
       * do outro caminho substitui por placeholder. Dois caminhos para o mesmo dado
       * precisam concordar; o mais permissivo é o que vale na prática. */
      /* Seções legíveis (capability por seção) e política de áreas resolvidas UMA vez
       * para a listagem inteira: nenhuma das duas tem cache, e resolver dentro do
       * filtro custava uma consulta por documento. */
      const sections = [...new Set(configs.flatMap(collectConfigSections))] as ConfigSection[];
      const readable = await getReadableConfigSections(user, sections);
      const politica = await politicaDaRequisicao();
      const visiveis = await Promise.all(
        configs.map((config) => filtrarSecoesRestritas(user, config, readable, politica)),
      );
      return res.status(200).json({ configs: visiveis });
    } catch (error) {
      logger.error('[adminConfig] listConfigs error:', error);
      return res.status(500).json({ error: 'Failed to list configs' });
    }
  }

  /**
   * Remove do `/base` as seções que o ator não pode administrar.
   *
   * `/base` é o TERCEIRO caminho de leitura do mesmo dado — a config efetiva já
   * mesclada — e por isso tem de concordar com `getConfig` e `listConfigs`. Sem
   * isto o admin de empresa lia `ssoProviders` e `branding` da plataforma inteira
   * por `GET /api/admin/config/base`, com a aba escondida e o PATCH barrado: a
   * restrição valia só para escrita.
   *
   * Aqui o catch-all `configuration` também se aplica, e para o ator restrito isso
   * esvazia quase toda a resposta — é o resultado pretendido, não um efeito
   * colateral: quem não administra a configuração global não tem por que LER a
   * configuração global efetiva. As duas telas que consomem esse payload
   * (Configuração e SSO) já são barradas na rota para o mesmo ator; a de Usuários,
   * que não é restrita, usa `role/__base__` e não este endpoint.
   *
   * Filtrar a chave `config` de uma vez também resolve o segundo nível: o YAML
   * original mora ali dentro, então `config.ssoProviders` sairia junto mesmo que
   * nenhum override de banco existisse.
   */
  async function filtrarBaseConfig(
    user: CapabilityUser,
    appConfig: AppConfig,
  ): Promise<{ config: Partial<AppConfig>; restrictedSections: string[] }> {
    /* Dependência ausente = feature não implantada neste ambiente; não é o mesmo
     * que política ilegível, que restringe. Mesmo critério do `getConfig`. */
    if (!getAreaRestrictions) {
      return { config: appConfig, restrictedSections: [] };
    }

    const restrictions = (await politicaDaRequisicao()) ?? resolveRestrictions(undefined);

    const escondidas = hiddenSectionsFor(Object.keys(appConfig), {
      isGlobal: isGlobalAdmin(user),
      restrictions,
    });
    if (!escondidas.length) {
      return { config: appConfig, restrictedSections: [] };
    }

    const omitir = new Set(escondidas);
    const visivel: Record<string, unknown> = {};
    for (const [chave, valor] of Object.entries(appConfig)) {
      if (!omitir.has(chave)) {
        visivel[chave] = valor;
      }
    }
    return {
      /* Depois do filtro o payload deixa de ser um `AppConfig` — chaves obrigatórias
       * podem ter saído. `Partial` é o tipo honesto: quem consome não pode assumir
       * que `fileStrategy` ou `config` continuam ali. */
      config: visivel as Partial<AppConfig>,
      /* `adminPanel` sai para todo mundo, inclusive o admin global: a política tem
       * endpoint próprio e não pode aparecer no editor genérico, que gravaria por um
       * caminho sem validação nem auditoria. Mas não é REPORTADA como restrita —
       * para quem a gerencia, "você não pode ver isto" seria falso. */
      restrictedSections: escondidas.filter((secao) => secao !== RESERVED_SECTION),
    };
  }

  /**
   * GET /base — Return the raw AppConfig (YAML + DB base merged).
   * This is the full config structure admins can edit, NOT the startup payload.
   */
  async function getBaseConfig(req: ServerRequest, res: Response): Promise<Response> {
    try {
      const user = getCapabilityUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      if (!getAppConfig) {
        return res.status(501).json({ error: 'Base config endpoint not configured' });
      }

      if (!(await hasAnyConfigReadAccess(user))) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      const baseOnly = (req.query as Record<string, unknown>).baseOnly === 'true';
      const appConfig = await getAppConfig({
        tenantId: user.tenantId,
        baseOnly,
      });
      /* Filtrar, não negar. O painel busca `/base` e `role/__base__` no mesmo
       * `Promise.all` e lança se o primeiro falhar — um 403 aqui derrubaria a tela de
       * Usuários, que não é restrita. Responder 200 com menos conteúdo mantém a
       * confidencialidade sem transformar restrição de área em indisponibilidade.
       * Ordem: seções que a capability deixa ler, redação dos segredos, área. */
      const sections = collectAppConfigSections(appConfig) as ConfigSection[];
      const readable = await getReadableConfigSections(user, sections);
      const { config, restrictedSections } = await filtrarBaseConfig(
        user,
        redigirAppConfig(filterAppConfigForReadAccess(appConfig, readable)),
      );
      return res.status(200).json({
        config,
        ...(restrictedSections.length ? { restrictedSections } : {}),
      });
    } catch (error) {
      logger.error('[adminConfig] getBaseConfig error:', error);
      return res.status(500).json({ error: 'Failed to get base config' });
    }
  }

  /**
   * Catálogo mínimo de provedores de identidade, só para ROTULAGEM.
   *
   * A tela de Usuários — que NÃO é área restrita — usa nome e id de provedor para
   * traduzir de onde veio cada pessoa. Ela lia isso de `ssoProviders` dentro da
   * resposta, e o filtro de área passou a removê-lo: o resultado era exibir o id
   * cru no lugar do nome.
   *
   * Nome de provedor não é dado sensível: é o mesmo rótulo que qualquer pessoa lê na
   * tela de login antes de autenticar. A restrição `sso` existe para impedir que o
   * admin de empresa ALTERE autenticação e leia credenciais, não para esconder um
   * rótulo.
   *
   * Vem como campo PRÓPRIO, e não como brecha dentro de `ssoProviders`: seção
   * meio-filtrada é armadilha — a próxima pessoa acrescenta um campo em
   * `openIdProviders` e ele vaza em silêncio. Aqui a allowlist é de dois campos e
   * não tem como derivar.
   */
  function identityProviderCatalog(overrides: unknown): IdentityProviderLabel[] {
    const sso = (overrides as { ssoProviders?: unknown } | undefined)?.ssoProviders;
    const bruto = (sso as { openIdProviders?: unknown } | undefined)?.openIdProviders;

    const lista = normalizarProvedores(bruto);

    const catalogo: IdentityProviderLabel[] = [];
    for (const entrada of lista) {
      const item = entrada as { id?: unknown; name?: unknown };
      const id = typeof item?.id === 'string' ? item.id : '';
      const name = typeof item?.name === 'string' ? item.name : '';
      if (id) {
        catalogo.push({ id, name: name || id });
      }
    }
    return catalogo;
  }

  /**
   * Remove da RESPOSTA as seções que o ator não pode administrar.
   *
   * Esconder a aba no painel não basta: sem isto, o admin de empresa lê
   * `ssoProviders` e `branding` da plataforma inteira por um GET direto, mesmo sem
   * conseguir gravá-los. O bloqueio de escrita protege a integridade; este filtro
   * protege a confidencialidade, e as duas coisas são necessárias.
   */
  async function filtrarSecoesRestritas(
    user: CapabilityUser,
    config: IConfig,
    readable: ReadableSections,
    politica?: Record<PanelArea, boolean>,
  ): Promise<ConfigLeitura | null> {
    const original = (config.overrides ?? {}) as Record<string, unknown>;
    /* Primeiro as seções que a capability deixa ler (`read:configs:<seção>`, do
     * upstream), já com as duas redações de segredo; a área vem por cima. São
     * perguntas diferentes — saber ler a seção × ter alçada sobre ela — e as duas
     * precisam passar. */
    const redigido = redigirDocumento(filterConfigDocForReadAccess(config, readable));
    if (!redigido) {
      return redigido;
    }
    const overrides = (redigido.overrides ?? {}) as Record<string, unknown>;

    let escondidas: string[] = [];
    if (getAreaRestrictions) {
      const restrictions =
        politica ?? (await politicaDaRequisicao()) ?? resolveRestrictions(undefined);
      escondidas = hiddenSectionsFor(Object.keys(overrides), {
        isGlobal: isGlobalAdmin(user),
        restrictions,
      });
    }

    /* A tela de Usuários não é restrita e precisa do rótulo do provedor, que ela
     * lia de dentro de `ssoProviders`. Com a seção removida — pela área ou por falta
     * de `read:configs:ssoProviders` — o catálogo mínimo vem por fora, inclusive
     * vazio, para a tela não voltar a derivar do que foi filtrado e acabar exibindo
     * o id cru. */
    const ssoRemovido =
      hasOwnKey(original, 'ssoProviders') &&
      (!hasOwnKey(overrides, 'ssoProviders') || escondidas.includes('ssoProviders'));

    if (!escondidas.length && !ssoRemovido) {
      return redigido;
    }

    /* `adminPanel` é omitido do corpo — a política não vaza para o editor genérico —
     * mas NÃO é reportado como restrito: `restrictedSections` vira mensagem de "você
     * não pode ver isto", e para quem gerencia a política isso é falso. Ela é
     * gerenciada em outro lugar, não negada. */
    const reportadas = escondidas.filter((secao) => secao !== RESERVED_SECTION);

    const visiveis: Record<string, unknown> = {};
    for (const [secao, valor] of Object.entries(overrides)) {
      if (!escondidas.includes(secao)) {
        visiveis[secao] = valor;
      }
    }
    /* `findConfigByPrincipal` termina em `.lean()`, então em runtime isto é objeto
     * puro e o spread copia os campos de verdade. O tipo `IConfig` inclui
     * `Document`, que um literal nunca satisfaz — daí o cast, restrito a esta
     * linha. Mesma incompatibilidade já tratada em `admin/grants.ts`. */
    const filtrado = { ...redigido } as ConfigLeitura;
    filtrado.overrides = visiveis as IConfig['overrides'];
    /* `restrictedSections` volta na resposta de propósito: sem isso a tela não
     * distingue "esta empresa não configurou nada" de "você não pode ver isto", e
     * o admin ficaria olhando um formulário vazio sem entender por quê. */
    if (reportadas.length) {
      filtrado.restrictedSections = reportadas;
    }
    if (ssoRemovido) {
      filtrado.identityProviderCatalog = identityProviderCatalog(original);
    }
    return filtrado;
  }

  /**
   * GET /:principalType/:principalId — Get config for a specific principal.
   */
  async function getConfig(req: ServerRequest, res: Response): Promise<Response> {
    try {
      const { principalType, principalId } = req.params as {
        principalType: string;
        principalId: string;
      };

      if (!validatePrincipalType(principalType)) {
        return res.status(400).json({ error: `Invalid principalType: ${principalType}` });
      }

      const user = getCapabilityUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      if (!(await hasAnyConfigReadAccess(user))) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      const alvo = resolveWriteTarget(req, user);
      if (alvo.error) {
        return res.status(alvo.error.status).json(alvo.error.body);
      }

      const config = await findConfigByPrincipal(
        principalType,
        principalId,
        {
          includeInactive: true,
        },
        undefined,
        /* Ler o mesmo alvo em que gravaria: sem isto o admin global editaria a
         * empresa X enquanto a tela mostra o documento global, e o formulário
         * gravaria por cima de valores que ele nunca viu. */
        alvo.scope,
      );
      if (!config) {
        return res.status(404).json({ error: 'Config not found' });
      }

      const sections = collectConfigSections(config) as ConfigSection[];
      const readable = await getReadableConfigSections(user, sections);

      return res.status(200).json({ config: await filtrarSecoesRestritas(user, config, readable) });
    } catch (error) {
      logger.error('[adminConfig] getConfig error:', error);
      return res.status(500).json({ error: 'Failed to get config' });
    }
  }

  /**
   * PUT /:principalType/:principalId — Replace entire overrides for a principal.
   */
  async function upsertConfigOverrides(req: ServerRequest, res: Response): Promise<Response> {
    try {
      const { principalType, principalId } = req.params as {
        principalType: string;
        principalId: string;
      };

      if (!validatePrincipalType(principalType)) {
        return res.status(400).json({ error: `Invalid principalType: ${principalType}` });
      }

      const { overrides, priority } = req.body as {
        overrides?: Partial<TCustomConfig>;
        priority?: number;
      };

      if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
        return res.status(400).json({ error: 'overrides must be a plain object' });
      }

      const rawOverrides = overrides as Record<string, unknown>;
      if (
        hasProcessMCPServerConfig(rawOverrides.mcpServers) ||
        hasProcessMCPServerConfig(rawOverrides.mcpConfig)
      ) {
        return res.status(400).json({ error: PROCESS_MCP_CONFIG_ERROR });
      }

      if (hasLangfuseHeadersOverride(rawOverrides)) {
        return res.status(400).json({ error: LANGFUSE_HEADERS_CONFIG_ERROR });
      }

      if (priority != null && (typeof priority !== 'number' || priority < 0)) {
        return res.status(400).json({ error: 'priority must be a non-negative number' });
      }

      const user = getCapabilityUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const hasBroadManage = await hasConfigCapability(user, null, 'manage');

      if (principalId === BASE_CONFIG_PRINCIPAL_ID && !hasBroadManage) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      const hasAssignConfigs =
        hasBroadManage ||
        (await hasCapability(user, `assign:configs:${principalType}` as SystemCapability));

      if (!hasAssignConfigs) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      /* PUT é full-replace do documento: reescreve o documento inteiro, então a
       * operação pertence à área `configuration` (catch-all das operações de
       * documento) somada às seções do corpo E às que já estão gravadas — o
       * full-replace apaga o que o corpo não traz, inclusive seção restrita que o
       * ator não vê. O alvo é resolvido antes por necessidade: sem ele não sei em
       * qual documento olhar. */
      const alvo = resolveWriteTarget(req, user);
      if (alvo.error) {
        return res.status(alvo.error.status).json(alvo.error.body);
      }

      if (
        await denyIfDocumentRestricted(
          user,
          {
            principalType,
            principalId,
            scope: alvo.scope,
            bodySections: Object.keys(overrides as Record<string, unknown>),
          },
          res,
        )
      ) {
        return res;
      }

      const filteredOverrides = {
        ...(overrides as Record<string, unknown>),
      } as Partial<TCustomConfig>;
      for (const section of BASE_ONLY_OVERRIDE_SECTIONS) {
        if (section in filteredOverrides) {
          delete (filteredOverrides as Record<string, unknown>)[section];
          logger.warn(
            `[adminConfig] Stripping base-only config section "${section}" - configure it in librechat.yaml instead`,
          );
        }
      }
      for (const key of Object.keys(filteredOverrides)) {
        const section = getTopLevelSection(key);
        if (BASE_PRINCIPAL_OVERRIDE_SECTIONS.has(section)) {
          delete (filteredOverrides as Record<string, unknown>)[key];
          logger.warn(
            `[adminConfig] Stripping dedicated tenant-wide config section "${key}" from the generic config API`,
          );
        }
      }
      const iface = (overrides as Record<string, unknown>).interface;
      if (iface != null && typeof iface === 'object' && !Array.isArray(iface)) {
        const filteredIface: Record<string, unknown> = {};
        for (const [field, rawVal] of Object.entries(iface as Record<string, unknown>)) {
          const val = normalizeRuntimeInterfaceValue(field, rawVal);
          if (!INTERFACE_PERMISSION_FIELDS.has(field)) {
            filteredIface[field] = val;
          } else if (val != null && typeof val === 'object' && !Array.isArray(val)) {
            // Composite permission field (e.g. mcpServers): strip permission
            // sub-keys but preserve UI-only sub-keys like placeholder/trustCheckbox.
            const uiOnly: Record<string, unknown> = {};
            for (const [sub, subVal] of Object.entries(val as Record<string, unknown>)) {
              if (!PERMISSION_SUB_KEYS.has(sub)) {
                uiOnly[sub] = subVal;
              } else {
                logger.warn(
                  `[adminConfig] Stripping interface permission sub-field "${field}.${sub}" — use role permissions instead`,
                );
              }
            }
            if (Object.keys(uiOnly).length > 0) {
              filteredIface[field] = uiOnly;
            }
          } else if (RUNTIME_CONFIG_INTERFACE_FIELDS.has(field)) {
            // Dual-purpose field: the boolean form is a runtime disable, not a
            // permission toggle, so preserve it (e.g. schedules: false).
            filteredIface[field] = val;
          } else {
            logger.warn(
              `[adminConfig] Stripping interface permission field "${field}" — use role permissions instead`,
            );
          }
        }
        if (Object.keys(filteredIface).length > 0) {
          (filteredOverrides as Record<string, unknown>).interface = filteredIface;
        } else {
          delete (filteredOverrides as Record<string, unknown>).interface;
        }
      }

      const overrideSections = Object.keys(filteredOverrides);

      if (overrideSections.length === 0 && priority == null) {
        return res.status(200).json({ message: 'No actionable override sections provided' });
      }

      if (overrideSections.length > 0 && !hasBroadManage) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      if (priority != null && !hasBroadManage) {
        logger.warn(
          `[adminConfig] Ignoring caller-supplied priority on assign-only scope lifecycle upsert to ${principalType}/${principalId}: only broad manage:configs may modify document priority`,
        );
      }

      const requestedPriority = hasBroadManage ? (priority ?? DEFAULT_PRIORITY) : DEFAULT_PRIORITY;
      const upsertOptions = hasBroadManage
        ? { expectEmpty: false }
        : { expectEmpty: true, preservePriority: true };

      for (const section of getConfigSecretSections()) {
        const secretInputError = getConfigSecretInputError(
          section,
          (filteredOverrides as Record<string, unknown>)[section],
        );
        if (secretInputError) {
          return res.status(400).json({ error: secretInputError });
        }
      }

      /* Duas cifragens independentes: o registro do upstream e o de SSO (`./ssoSecrets`). */
      const encryptedOverrides = encryptSsoSecrets(encryptConfigSecrets(filteredOverrides));
      const needsExistingSecrets = getConfigSecretSections().some((section) =>
        isConfigSecretPreservablePatch(
          section,
          (filteredOverrides as Record<string, unknown>)[section],
        ),
      );
      const needsProtectedBaseSections =
        principalId === BASE_CONFIG_PRINCIPAL_ID &&
        (overrideSections.length > 0 || priority != null);
      /* Seções só-de-banco ausentes do corpo são preservadas do documento ALVO
       * (não do que o ALS achar). Só para `manage` amplo: o caminho assign-only
       * exige documento vazio (`expectEmpty`), então não há o que preservar. */
      const ausentes = DB_ONLY_SECTIONS.filter(
        (secao) => !(secao in (filteredOverrides as Record<string, unknown>)),
      );
      const needsDbOnlySections = hasBroadManage && ausentes.length > 0;
      const needsExisting =
        needsExistingSecrets || needsProtectedBaseSections || needsDbOnlySections;
      /* Documento e base do ALVO (`?tenantId=` do admin global), nunca os do ator. */
      const [stored, baseYaml] = await Promise.all([
        overrideSections.length > 0 || needsExisting
          ? findConfigByPrincipal(
              principalType,
              principalId,
              { includeInactive: true },
              undefined,
              alvo.scope,
            )
          : null,
        overrideSections.length > 0 ? getBaseYamlConfig(alvo.scope.tenantId ?? undefined) : {},
      ]);
      /** A full replace keeps the principal's tombstones, so they shape the base it lands on. */
      const overrideIssues = getConfigOverrideIssues(
        encryptedOverrides,
        applyConfigTombstones(baseYaml, stored?.tombstones),
      );
      if (overrideIssues.length > 0) {
        return invalidOverrideResponse(res, overrideIssues);
      }
      const existingConfig = needsExisting ? stored : null;
      const preservedOverrides = preserveConfigSecrets(
        encryptedOverrides,
        existingConfig?.overrides,
      );
      if (needsProtectedBaseSections) {
        for (const section of BASE_PRINCIPAL_OVERRIDE_SECTIONS) {
          const storedSection = (
            existingConfig?.overrides as Record<string, unknown> | undefined
          )?.[section];
          if (storedSection !== undefined) {
            (preservedOverrides as Record<string, unknown>)[section] = storedSection;
          }
        }
      }
      if (needsDbOnlySections) {
        const anteriores = (existingConfig?.overrides ?? {}) as Record<string, unknown>;
        for (const secao of ausentes) {
          if (anteriores[secao] !== undefined) {
            (preservedOverrides as Record<string, unknown>)[secao] = anteriores[secao];
          }
        }
      }
      const config = await upsertConfig(
        principalType,
        principalId,
        principalModel(principalType),
        preservedOverrides,
        requestedPriority,
        undefined,
        upsertOptions,
        alvo.scope,
      );
      if (!config && !hasBroadManage) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      invalidateConfigCaches?.(alvo.scope.tenantId ?? undefined)?.catch((err) =>
        logger.error('[adminConfig] Cache invalidation failed after upsert:', err),
      );
      if (alvo.crossTenant) {
        await auditarCrossTenant(user, alvo.scope, 'replace_overrides', {
          sections: Object.keys(preservedOverrides as Record<string, unknown>),
        });
      }
      /**
       * O PUT também escreve `modelSpecs` — validar só o PATCH que o painel usa
       * deixaria esta porta aberta, e é por uma porta secundária que o erro passa.
       */
      const warning = await modelSpecsWarning(
        (filteredOverrides as Record<string, unknown>)[MODEL_SPECS_PATH],
      );
      return res
        .status(config?.configVersion === 1 ? 201 : 200)
        .json({ config: redigirDocumento(config), ...(warning ? { warning } : {}) });
    } catch (error) {
      logger.error('[adminConfig] upsertConfigOverrides error:', error);
      return res.status(500).json({ error: 'Failed to upsert config' });
    }
  }

  /**
   * PATCH /:principalType/:principalId/fields — Set individual fields via dot-paths.
   */
  async function patchConfigField(req: ServerRequest, res: Response): Promise<Response> {
    try {
      const { principalType, principalId } = req.params as {
        principalType: string;
        principalId: string;
      };

      if (!validatePrincipalType(principalType)) {
        return res.status(400).json({ error: `Invalid principalType: ${principalType}` });
      }

      const { entries, priority } = req.body as {
        entries?: Array<{ fieldPath: string; value: unknown }>;
        priority?: number;
      };

      if (priority != null && (typeof priority !== 'number' || priority < 0)) {
        return res.status(400).json({ error: 'priority must be a non-negative number' });
      }

      if (!Array.isArray(entries) || entries.length === 0) {
        return res.status(400).json({ error: 'entries array is required and must not be empty' });
      }

      if (entries.length > MAX_PATCH_ENTRIES) {
        return res
          .status(400)
          .json({ error: `entries array exceeds maximum of ${MAX_PATCH_ENTRIES}` });
      }

      for (const entry of entries) {
        if (!isValidFieldPath(entry.fieldPath)) {
          return res
            .status(400)
            .json({ error: `Invalid or unsafe field path: ${entry.fieldPath}` });
        }
        if (isProcessMCPServerFieldPath(entry.fieldPath, entry.value)) {
          return res.status(400).json({ error: PROCESS_MCP_CONFIG_ERROR });
        }
        if (isLangfuseHeadersFieldPath(entry.fieldPath)) {
          return res.status(400).json({ error: LANGFUSE_HEADERS_CONFIG_ERROR });
        }
        if (isConfigSecretDescendantPath(entry.fieldPath)) {
          return res
            .status(400)
            .json({ error: `Cannot patch inside protected secret path: ${entry.fieldPath}` });
        }
        const secretInputError = getConfigSecretInputError(entry.fieldPath, entry.value);
        if (secretInputError) {
          return res.status(400).json({ error: secretInputError });
        }
        if (Array.isArray(entry.value) && isConfigSecretAncestorPath(entry.fieldPath)) {
          return res.status(400).json({
            error: `Cannot patch protected secret ancestor as an array: ${entry.fieldPath}`,
          });
        }
      }

      const user = getCapabilityUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const validEntries = entries
        .map((entry) => ({
          ...entry,
          value: normalizeInterfaceFieldPatch(entry.fieldPath, entry.value),
        }))
        .filter((entry) => {
          if (isBaseOnlyFieldPath(entry.fieldPath)) {
            logger.warn(
              `[adminConfig] Stripping base-only config field "${entry.fieldPath}" - configure it in librechat.yaml instead`,
            );
            return false;
          }
          if (BASE_PRINCIPAL_OVERRIDE_SECTIONS.has(getTopLevelSection(entry.fieldPath))) {
            logger.warn(
              `[adminConfig] Stripping dedicated tenant-wide config field "${entry.fieldPath}" from the generic config API`,
            );
            return false;
          }
          if (isInterfacePermissionPath(entry.fieldPath)) {
            logger.warn(
              `[adminConfig] Stripping interface permission field "${entry.fieldPath}" — use role permissions instead`,
            );
            return false;
          }
          return true;
        });

      const hasBroadManage = await hasConfigCapability(user, null, 'manage');

      if (principalId === BASE_CONFIG_PRINCIPAL_ID && !hasBroadManage) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      if (validEntries.length === 0) {
        if (!hasBroadManage) {
          return res.status(403).json({ error: 'Insufficient permissions' });
        }
        return res.status(200).json({ message: 'No actionable field entries provided' });
      }

      if (!hasBroadManage) {
        const sections = [...new Set(validEntries.map((e) => getTopLevelSection(e.fieldPath)))];
        const allowed = await Promise.all(
          sections.map((s) => hasConfigCapability(user, s as ConfigSection, 'manage')),
        );
        const denied = sections.find((_, i) => !allowed[i]);
        if (denied) {
          return res.status(403).json({
            error: `Insufficient permissions for config section: ${denied}`,
          });
        }
      }

      const seen = new Set<string>();
      const fields: Record<string, unknown> = {};
      for (const entry of validEntries) {
        if (seen.has(entry.fieldPath)) {
          return res.status(400).json({ error: `Duplicate fieldPath: ${entry.fieldPath}` });
        }
        seen.add(entry.fieldPath);
        fields[entry.fieldPath] = entry.value;
      }

      const secoesAlvo = [...new Set(validEntries.map((e) => getTopLevelSection(e.fieldPath)))];
      if (await denyIfRestricted(user, secoesAlvo, res)) {
        return res;
      }

      const alvo = resolveWriteTarget(req, user);
      if (alvo.error) {
        return res.status(alvo.error.status).json(alvo.error.body);
      }

      if (priority != null && !hasBroadManage) {
        logger.warn(
          `[adminConfig] Ignoring caller-supplied priority on section-scoped patch to ${principalType}/${principalId}: only broad manage:configs may modify document priority`,
        );
      }
      const requestedPriority = hasBroadManage ? priority : undefined;

      /* Um documento só, o do ALVO — não o do ALS: sem isto o admin global gravando
       * na empresa X leria o documento GLOBAL e preservaria o segredo do OpenID dele
       * por cima do de X (ou o apagaria, se o global não tivesse um). A mesma leitura
       * serve à prioridade, à validação e às duas preservações de segredo. */
      const [existing, baseYaml] = await Promise.all([
        findConfigByPrincipal(
          principalType,
          principalId,
          { includeInactive: true },
          undefined,
          alvo.scope,
        ),
        getBaseYamlConfig(alvo.scope.tenantId ?? undefined),
      ]);

      /* `clientSecret` vazio na lista de provedores OpenID = "manter o atual" (a tela
       * de SSO sempre manda o campo). Antes da cifragem e da validação, para as duas
       * olharem o que será gravado. */
      if (OPENID_PROVIDERS_PATH in fields) {
        fields[OPENID_PROVIDERS_PATH] = preserveOpenIdProviderSecrets(
          fields[OPENID_PROVIDERS_PATH],
          existing?.overrides as Record<string, unknown> | undefined,
        );
      }

      const encryptedFields = encryptSsoSecretFields(encryptConfigSecretFields(fields));
      const fieldIssues = getConfigFieldIssues(encryptedFields, baseYaml, existing);
      if (fieldIssues.length > 0) {
        return invalidOverrideResponse(res, fieldIssues);
      }
      const preservedFields = preservePatchedConfigSecretFields(
        encryptedFields,
        existing?.overrides,
      );

      const config = await patchConfigFields(
        principalType,
        principalId,
        principalModel(principalType),
        preservedFields,
        requestedPriority ?? existing?.priority ?? DEFAULT_PRIORITY,
        undefined,
        alvo.scope,
      );

      /* Cache do ALVO, não do ator: o admin global gravando na empresa X tem de
       * invalidar o cache de X, senão os usuários dela seguem com a config antiga e
       * a tela mostra o valor novo — divergência que parece bug de gravação. */
      invalidateConfigCaches?.(alvo.scope.tenantId ?? undefined)?.catch((err) =>
        logger.error('[adminConfig] Cache invalidation failed after patch:', err),
      );
      if (alvo.crossTenant) {
        await auditarCrossTenant(user, alvo.scope, 'patch_fields', {
          fieldPaths: Object.keys(fields),
        });
      }
      const warning = await modelSpecsWarning(fields[MODEL_SPECS_PATH]);
      return res
        .status(200)
        .json({ config: redigirDocumento(config), ...(warning ? { warning } : {}) });
    } catch (error) {
      logger.error('[adminConfig] patchConfigField error:', error);
      return res.status(500).json({ error: 'Failed to patch config fields' });
    }
  }

  /**
   * POST /:principalType/:principalId/fields/tombstone — Suppress an inherited config path.
   */
  async function tombstoneConfigField(req: ServerRequest, res: Response): Promise<Response> {
    try {
      const { principalType, principalId } = req.params as {
        principalType: string;
        principalId: string;
      };

      if (!validatePrincipalType(principalType)) {
        return res.status(400).json({ error: `Invalid principalType: ${principalType}` });
      }

      const { fieldPath, priority } = req.body as {
        fieldPath?: string;
        priority?: number;
      };

      if (!fieldPath || typeof fieldPath !== 'string') {
        return res.status(400).json({ error: 'fieldPath is required' });
      }

      if (priority != null && (typeof priority !== 'number' || priority < 0)) {
        return res.status(400).json({ error: 'priority must be a non-negative number' });
      }

      if (!isValidFieldPath(fieldPath)) {
        return res.status(400).json({ error: `Invalid or unsafe field path: ${fieldPath}` });
      }
      const secretInputError = getConfigSecretInputError(fieldPath, undefined);
      if (secretInputError) {
        return res.status(400).json({ error: secretInputError });
      }

      const user = getCapabilityUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const section = getTopLevelSection(fieldPath);

      const hasBroadManage = await hasConfigCapability(user, null, 'manage');

      if (principalId === BASE_CONFIG_PRINCIPAL_ID && !hasBroadManage) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      if (
        !hasBroadManage &&
        !(await hasConfigCapability(user, section as ConfigSection, 'manage'))
      ) {
        return res.status(403).json({
          error: `Insufficient permissions for config section: ${section}`,
        });
      }

      if (isBaseOnlyFieldPath(fieldPath)) {
        logger.warn(
          `[adminConfig] Ignoring tombstone for base-only config field "${fieldPath}" - configure it in librechat.yaml instead`,
        );
        return res.status(200).json({ message: 'No actionable field path provided' });
      }

      if (isInterfacePermissionPath(fieldPath)) {
        logger.warn(
          `[adminConfig] Ignoring tombstone for interface permission field "${fieldPath}" — use role permissions instead`,
        );
        return res.status(200).json({ message: 'No actionable field path provided' });
      }
      if (BASE_PRINCIPAL_OVERRIDE_SECTIONS.has(section)) {
        logger.warn(
          `[adminConfig] Ignoring dedicated tenant-wide config tombstone "${fieldPath}" in the generic config API`,
        );
        return res.status(200).json({ message: 'No actionable field path provided' });
      }

      /* Travas nossas sobre o handler do upstream: área restrita não pode ser
       * contornada suprimindo, no documento do ator, um caminho herdado do global; e
       * o admin global grava no documento ALVO (`?tenantId`), nunca num documento
       * não determinístico. */
      if (await denyIfRestricted(user, [section], res)) {
        return res;
      }

      const alvo = resolveWriteTarget(req, user);
      if (alvo.error) {
        return res.status(alvo.error.status).json(alvo.error.body);
      }

      if (priority != null && !hasBroadManage) {
        logger.warn(
          `[adminConfig] Ignoring caller-supplied priority on section-scoped tombstone for ${principalType}/${principalId}: only broad manage:configs may modify document priority`,
        );
      }
      const requestedPriority = hasBroadManage ? priority : undefined;

      const existing =
        requestedPriority == null
          ? await findConfigByPrincipal(
              principalType,
              principalId,
              { includeInactive: true },
              undefined,
              alvo.scope,
            )
          : null;

      let config: IConfig | null = null;
      for (const path of getConfigSecretMutationPaths(fieldPath)) {
        const fieldConfig = await writeConfigTombstone(
          principalType,
          principalId,
          principalModel(principalType),
          path,
          requestedPriority ?? existing?.priority ?? DEFAULT_PRIORITY,
          undefined,
          alvo.scope,
        );
        if (fieldConfig) {
          config = fieldConfig;
        }
      }

      /* Cache do ALVO, não do ator — mesma regra do patch. */
      invalidateConfigCaches?.(alvo.scope.tenantId ?? undefined)?.catch((err) =>
        logger.error('[adminConfig] Cache invalidation failed after field tombstone:', err),
      );
      if (alvo.crossTenant) {
        await auditarCrossTenant(user, alvo.scope, 'tombstone_field', { fieldPath });
      }
      return res.status(200).json({ config: redigirDocumento(config) });
    } catch (error) {
      logger.error('[adminConfig] tombstoneConfigField error:', error);
      return res.status(500).json({ error: 'Failed to tombstone config field' });
    }
  }

  /**
   * DELETE /:principalType/:principalId/fields?fieldPath=dotted.path
   */
  async function deleteConfigField(req: ServerRequest, res: Response): Promise<Response> {
    try {
      const { principalType, principalId } = req.params as {
        principalType: string;
        principalId: string;
      };
      if (!validatePrincipalType(principalType)) {
        return res.status(400).json({ error: `Invalid principalType: ${principalType}` });
      }

      const fieldPath = req.query.fieldPath as string | undefined;

      if (!fieldPath || typeof fieldPath !== 'string') {
        return res.status(400).json({ error: 'fieldPath query parameter is required' });
      }

      if (!isValidFieldPath(fieldPath)) {
        return res.status(400).json({ error: `Invalid or unsafe field path: ${fieldPath}` });
      }
      const secretInputError = getConfigSecretInputError(fieldPath, undefined);
      if (secretInputError) {
        return res.status(400).json({ error: secretInputError });
      }

      const user = getCapabilityUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const section = getTopLevelSection(fieldPath);

      const hasBroadManage = await hasConfigCapability(user, null, 'manage');

      if (principalId === BASE_CONFIG_PRINCIPAL_ID && !hasBroadManage) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      if (
        !hasBroadManage &&
        !(await hasConfigCapability(user, section as ConfigSection, 'manage'))
      ) {
        return res.status(403).json({
          error: `Insufficient permissions for config section: ${section}`,
        });
      }

      if (isBaseOnlyFieldPath(fieldPath)) {
        logger.warn(
          `[adminConfig] Ignoring delete for base-only config field "${fieldPath}" - configure it in librechat.yaml instead`,
        );
        return res.status(200).json({ message: 'No actionable field path provided' });
      }

      if (BASE_PRINCIPAL_OVERRIDE_SECTIONS.has(section)) {
        logger.warn(
          `[adminConfig] Ignoring dedicated tenant-wide config delete "${fieldPath}" in the generic config API`,
        );
        return res.status(200).json({ message: 'No actionable field path provided' });
      }

      if (isInterfacePermissionPath(fieldPath)) {
        logger.warn(
          `[adminConfig] Ignoring delete for interface permission field "${fieldPath}" — use role permissions instead`,
        );
        return res.status(200).json({ message: 'No actionable field path provided' });
      }

      if (await denyIfRestricted(user, [section], res)) {
        return res;
      }

      const alvo = resolveWriteTarget(req, user);
      if (alvo.error) {
        return res.status(alvo.error.status).json(alvo.error.body);
      }

      let config: IConfig | null = null;
      for (const path of getConfigSecretMutationPaths(fieldPath)) {
        const fieldConfig = await unsetConfigField(
          principalType,
          principalId,
          path,
          undefined,
          alvo.scope,
        );
        if (fieldConfig) {
          config = fieldConfig;
        }
      }
      if (!config) {
        return res.status(404).json({ error: 'Config not found' });
      }

      invalidateConfigCaches?.(alvo.scope.tenantId ?? undefined)?.catch((err) =>
        logger.error('[adminConfig] Cache invalidation failed after field delete:', err),
      );
      if (alvo.crossTenant) {
        await auditarCrossTenant(user, alvo.scope, 'unset_field', { fieldPath });
      }
      return res.status(200).json({ config: redigirDocumento(config) });
    } catch (error) {
      logger.error('[adminConfig] deleteConfigField error:', error);
      return res.status(500).json({ error: 'Failed to delete config field' });
    }
  }

  /**
   * DELETE /:principalType/:principalId — Delete an entire config override.
   */
  async function deleteConfigOverrides(req: ServerRequest, res: Response): Promise<Response> {
    try {
      const { principalType, principalId } = req.params as {
        principalType: string;
        principalId: string;
      };

      if (!validatePrincipalType(principalType)) {
        return res.status(400).json({ error: `Invalid principalType: ${principalType}` });
      }

      const user = getCapabilityUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const hasBroadManage = await hasConfigCapability(user, null, 'manage');

      if (principalId === BASE_CONFIG_PRINCIPAL_ID && !hasBroadManage) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      const allowed =
        hasBroadManage ||
        (await hasCapability(user, `assign:configs:${principalType}` as SystemCapability));
      if (!allowed) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      /* Apagar o documento inteiro atinge TODAS as seções gravadas, não só as que o
       * ator administra — por isso o gate soma o que está no documento. Só
       * `configuration` protegia contra escrita direta e deixava passar a destruição
       * de seção restrita que o ator nem consegue ler. */
      const alvo = resolveWriteTarget(req, user);
      if (alvo.error) {
        return res.status(alvo.error.status).json(alvo.error.body);
      }

      if (
        await denyIfDocumentRestricted(user, { principalType, principalId, scope: alvo.scope }, res)
      ) {
        return res;
      }

      const config = await deleteConfig(
        principalType,
        principalId,
        undefined,
        { expectEmpty: !hasBroadManage },
        alvo.scope,
      );
      if (!config) {
        if (!hasBroadManage) {
          /* Mesmo documento ALVO da escrita: sem o escopo, a escolha 403×404
           * olharia o documento que o ALS achar. */
          const exists = await findConfigByPrincipal(
            principalType,
            principalId,
            { includeInactive: true },
            undefined,
            alvo.scope,
          );
          if (exists) {
            return res.status(403).json({ error: 'Insufficient permissions' });
          }
        }
        return res.status(404).json({ error: 'Config not found' });
      }

      invalidateConfigCaches?.(alvo.scope.tenantId ?? undefined)?.catch((err) =>
        logger.error('[adminConfig] Cache invalidation failed after config delete:', err),
      );
      if (alvo.crossTenant) {
        await auditarCrossTenant(user, alvo.scope, 'delete_document', {});
      }
      return res.status(200).json({ success: true });
    } catch (error) {
      logger.error('[adminConfig] deleteConfigOverrides error:', error);
      return res.status(500).json({ error: 'Failed to delete config' });
    }
  }

  /**
   * PATCH /:principalType/:principalId/active — Toggle isActive.
   */
  async function toggleConfig(req: ServerRequest, res: Response): Promise<Response> {
    try {
      const { principalType, principalId } = req.params as {
        principalType: string;
        principalId: string;
      };

      if (!validatePrincipalType(principalType)) {
        return res.status(400).json({ error: `Invalid principalType: ${principalType}` });
      }

      const { isActive } = req.body as { isActive?: boolean };
      if (typeof isActive !== 'boolean') {
        return res.status(400).json({ error: 'isActive boolean is required' });
      }

      const user = getCapabilityUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const hasBroadManage = await hasConfigCapability(user, null, 'manage');

      if (principalId === BASE_CONFIG_PRINCIPAL_ID && !hasBroadManage) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      const allowed =
        hasBroadManage ||
        (await hasCapability(user, `assign:configs:${principalType}` as SystemCapability));
      if (!allowed) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      /* Desativar o documento apaga o efeito de TODAS as seções dele, inclusive as
       * restritas — mesma destruição colateral do PUT e do delete, por outra porta. */
      const alvo = resolveWriteTarget(req, user);
      if (alvo.error) {
        return res.status(alvo.error.status).json(alvo.error.body);
      }

      if (
        await denyIfDocumentRestricted(user, { principalType, principalId, scope: alvo.scope }, res)
      ) {
        return res;
      }

      const config = await toggleConfigActive(
        principalType,
        principalId,
        isActive,
        undefined,
        { expectEmpty: !hasBroadManage },
        alvo.scope,
      );
      if (!config) {
        if (!hasBroadManage) {
          /* Mesmo documento ALVO da escrita: sem o escopo, a escolha 403×404
           * olharia o documento que o ALS achar. */
          const exists = await findConfigByPrincipal(
            principalType,
            principalId,
            { includeInactive: true },
            undefined,
            alvo.scope,
          );
          if (exists) {
            return res.status(403).json({ error: 'Insufficient permissions' });
          }
        }
        return res.status(404).json({ error: 'Config not found' });
      }

      invalidateConfigCaches?.(alvo.scope.tenantId ?? undefined)?.catch((err) =>
        logger.error('[adminConfig] Cache invalidation failed after toggle:', err),
      );
      if (alvo.crossTenant) {
        await auditarCrossTenant(user, alvo.scope, 'toggle_active', { isActive });
      }
      return res.status(200).json({ config: redigirDocumento(config) });
    } catch (error) {
      logger.error('[adminConfig] toggleConfig error:', error);
      return res.status(500).json({ error: 'Failed to toggle config' });
    }
  }

  return {
    listConfigs,
    getBaseConfig,
    getConfig,
    upsertConfigOverrides,
    patchConfigField,
    tombstoneConfigField,
    deleteConfigField,
    deleteConfigOverrides,
    toggleConfig,
  };
}
