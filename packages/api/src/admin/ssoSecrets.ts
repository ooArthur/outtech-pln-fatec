import { encryptV3, decryptV3, logger } from '@librechat/data-schemas';

/**
 * Segredos de SSO (`ssoProviders.*`) guardados no documento de Config.
 *
 * Registro SEPARADO do registro do upstream (`./secrets`, que cobre `langfuse`, `ocr`,
 * `speech`, `webSearch` e `endpoints`) porque o contrato com o painel é outro:
 * - aqui a leitura devolve o segredo como `''`, e um `clientSecret` vazio na escrita de
 *   `ssoProviders.openIdProviders` quer dizer "manter o atual" (a tela de SSO sempre
 *   manda o campo, vazio quando ninguém redigitou);
 * - no registro do upstream a leitura APAGA o campo, vazio na escrita LIMPA o segredo e
 *   omitir é que mantém.
 * Juntar os dois apagaria o segredo de todo provedor OpenID a cada gravação da tela de
 * SSO. O consumo em runtime também difere: `decryptSsoSecret` tolera texto puro legado,
 * enquanto o `decryptConfigSecret` do upstream devolve `undefined` para ele.
 */

/**
 * Dotted config paths whose leaf value is a secret that must be encrypted at
 * rest in the config document (defense-in-depth: a Mongo read must not expose
 * the IdP secret in cleartext). Encryption happens on write; decryption happens
 * only where the value is actually consumed.
 */
export const SSO_SECRET_PATHS: ReadonlySet<string> = new Set([
  'ssoProviders.openId.clientSecret',
  'ssoProviders.openId.sessionSecret',
  'ssoProviders.google.clientSecret',
  'ssoProviders.saml.sessionSecret',
]);

/**
 * Array-valued config paths whose items carry secret leaves. Covers both the
 * whole-array patch (`ssoProviders.openIdProviders` = [...]) and indexed
 * dot-paths (`ssoProviders.openIdProviders.0.clientSecret`).
 */
export const SSO_SECRET_ARRAYS: ReadonlyArray<{
  arrayPath: string;
  secretKeys: readonly string[];
}> = [{ arrayPath: 'ssoProviders.openIdProviders', secretKeys: ['clientSecret'] }];

const SSO_INDEXED_PATTERNS: readonly RegExp[] = SSO_SECRET_ARRAYS.flatMap(
  ({ arrayPath, secretKeys }) =>
    secretKeys.map((key) => new RegExp(`^${arrayPath.replace(/\./g, '\\.')}\\.\\d+\\.${key}$`)),
);

const V3_PREFIX = 'v3:';

export function isSsoSecretPath(path: string): boolean {
  if (SSO_SECRET_PATHS.has(path)) {
    return true;
  }
  return SSO_INDEXED_PATTERNS.some((pattern) => pattern.test(path));
}

/** True for a value already encrypted at rest (v3 envelope). */
export function isEncryptedSsoSecret(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(V3_PREFIX);
}

/**
 * Encrypts a secret for storage. Idempotent: empty strings, non-strings, and
 * already-encrypted values pass through untouched. Throws if encryption fails
 * (e.g. misconfigured CREDS_KEY) — storing a secret in cleartext when the
 * caller asked to protect it would be a silent regression.
 */
export function encryptSsoSecret(value: unknown): unknown {
  if (typeof value !== 'string' || value.length === 0 || isEncryptedSsoSecret(value)) {
    return value;
  }
  return encryptV3(value);
}

/**
 * Decrypts a secret read from config. Tolerant of legacy cleartext values
 * (written before this feature) — anything without the v3 envelope is returned
 * as-is so existing deployments keep working before migration.
 *
 * NÃO resolve `${ENV_VAR}`: um admin que grava `${JWT_SECRET}` como segredo de um
 * provedor cujo emissor ele controla não pode fazer o servidor mandar a variável de
 * ambiente para fora na troca do código.
 */
export function decryptSsoSecret(value: unknown): unknown {
  if (!isEncryptedSsoSecret(value)) {
    return value;
  }
  try {
    return decryptV3(value);
  } catch (err) {
    logger.error('[configSecrets] Failed to decrypt a config secret', err);
    return value;
  }
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

type TransformFn = (value: unknown) => unknown;

/**
 * Encrypts sensitive leaves in a flat `{ dottedPath: value }` map, as produced
 * by the PATCH `/fields` handler. Returns a new map; non-sensitive entries and
 * the caller's objects are left untouched.
 */
export function encryptSsoSecretFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(fields)) {
    const arrayConfig = SSO_SECRET_ARRAYS.find((c) => c.arrayPath === path);
    if (arrayConfig && Array.isArray(value)) {
      out[path] = transformArrayItems(value, arrayConfig.secretKeys, encryptSsoSecret);
      continue;
    }
    out[path] = isSsoSecretPath(path) ? encryptSsoSecret(value) : value;
  }
  return out;
}

function transformArrayItems(
  items: unknown[],
  secretKeys: readonly string[],
  transform: TransformFn,
): unknown[] {
  return items.map((item) => {
    if (item == null || typeof item !== 'object') {
      return item;
    }
    const clone = cloneJson(item) as Record<string, unknown>;
    for (const key of secretKeys) {
      if (key in clone) {
        clone[key] = transform(clone[key]);
      }
    }
    return clone;
  });
}

/**
 * Walks each sensitive dotted path in a nested object and applies `transform`
 * to the leaf when it exists. Operates on a JSON clone so the caller's object
 * is never mutated. Config values are JSON-serializable by contract.
 */
function transformSsoPaths<T>(source: T, transform: TransformFn): T {
  if (source == null || typeof source !== 'object') {
    return source;
  }
  const clone = cloneJson(source) as Record<string, unknown>;
  for (const path of SSO_SECRET_PATHS) {
    const segments = path.split('.');
    let node: Record<string, unknown> | undefined = clone;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const next = node[segments[i]];
      if (next == null || typeof next !== 'object') {
        node = undefined;
        break;
      }
      node = next as Record<string, unknown>;
    }
    if (!node) {
      continue;
    }
    const leaf = segments[segments.length - 1];
    if (leaf in node) {
      node[leaf] = transform(node[leaf]);
    }
  }
  for (const { arrayPath, secretKeys } of SSO_SECRET_ARRAYS) {
    const segments = arrayPath.split('.');
    let node: Record<string, unknown> | undefined = clone;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const next = node?.[segments[i]];
      if (next == null || typeof next !== 'object') {
        node = undefined;
        break;
      }
      node = next as Record<string, unknown>;
    }
    const leafKey = segments[segments.length - 1];
    const arr = node?.[leafKey];
    if (Array.isArray(arr)) {
      node![leafKey] = transformArrayItems(arr, secretKeys, transform);
    }
  }
  return clone as T;
}

/**
 * Encrypts sensitive leaves in a nested overrides object, as produced by the
 * PUT overrides / YAML-import handler.
 */
export function encryptSsoSecrets<T>(overrides: T): T {
  return transformSsoPaths(overrides, encryptSsoSecret);
}

/**
 * Blanks sensitive secrets before returning config to the admin client, so the
 * secret (encrypted or not) never leaves the server. An empty field is treated
 * by the admin form as "keep the current value".
 */
export function redactSsoSecrets<T>(config: T): T {
  return transformSsoPaths(config, (value) =>
    typeof value === 'string' && value.length > 0 ? '' : value,
  );
}

/**
 * Redacts secrets inside a persisted config document (which nests overrides
 * under `.overrides`) before returning it to the admin client. Also normalizes
 * a Mongoose document to a plain object via JSON.
 */
export function redactSsoSecretsInDocument<T extends { overrides?: unknown }>(
  doc: T | null | undefined,
): T | null | undefined {
  if (doc == null || typeof doc !== 'object') {
    return doc;
  }
  const plain = cloneJson(doc);
  if (plain.overrides != null && typeof plain.overrides === 'object') {
    plain.overrides = redactSsoSecrets(plain.overrides);
  }
  return plain;
}

type ProviderSecretEntry = { id?: unknown; isDefault?: unknown; clientSecret?: unknown } & Record<
  string,
  unknown
>;

/**
 * The admin form redacts stored secrets to '' — an empty clientSecret on save
 * means "keep the current value". Restores the stored (already encrypted)
 * secret by provider id, falling back to the legacy single-provider secret for
 * the default entry (migration path).
 */
export function preserveOpenIdProviderSecrets(
  incoming: unknown,
  existingOverrides: Record<string, unknown> | null | undefined,
): unknown {
  if (!Array.isArray(incoming)) {
    return incoming;
  }
  const sso = (existingOverrides?.ssoProviders ?? {}) as Record<string, unknown>;
  const existingList = Array.isArray(sso.openIdProviders)
    ? (sso.openIdProviders as ProviderSecretEntry[])
    : [];
  const byId = new Map(existingList.map((p) => [p.id, p]));
  const legacySecret = (sso.openId as Record<string, unknown> | undefined)?.clientSecret;

  return incoming.map((item) => {
    const entry = item as ProviderSecretEntry;
    if (typeof entry?.clientSecret === 'string' && entry.clientSecret.length > 0) {
      return entry;
    }
    const stored = byId.get(entry?.id)?.clientSecret;
    const fallback =
      (typeof stored === 'string' && stored.length > 0 ? stored : undefined) ??
      (entry?.isDefault === true && typeof legacySecret === 'string' && legacySecret.length > 0
        ? legacySecret
        : undefined);
    return fallback !== undefined ? { ...entry, clientSecret: fallback } : entry;
  });
}
