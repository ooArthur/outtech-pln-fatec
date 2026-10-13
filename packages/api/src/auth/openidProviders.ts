import { decryptSsoSecret } from '../admin/ssoSecrets';
import { isEnabled } from '../utils/common';

export const DEFAULT_OPENID_PROVIDER_ID = 'default';
export const RESERVED_OPENID_PROVIDER_IDS: ReadonlySet<string> = new Set(['callback', 'error']);
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DEFAULT_SCOPE = 'openid profile email';

export type OpenIdProviderInput = {
  id?: unknown;
  name?: unknown;
  enabled?: unknown;
  isDefault?: unknown;
  clientId?: unknown;
  clientSecret?: unknown;
  issuer?: unknown;
  scope?: unknown;
  emailDomains?: unknown;
  buttonLabel?: unknown;
  imageUrl?: unknown;
};

export type LegacyOpenIdInput = {
  enabled?: boolean;
  clientId?: string;
  clientSecret?: string;
  issuer?: string;
  scope?: string;
  callbackUrl?: string;
  buttonLabel?: string;
  imageUrl?: string;
};

export type SsoProvidersInput = {
  openId?: LegacyOpenIdInput;
  openIdProviders?: unknown;
};

export type NormalizedOpenIdProvider = {
  id: string;
  name: string;
  isDefault: boolean;
  clientId: string;
  /** Ausente só no provedor padrão configurado como cliente público com PKCE. */
  clientSecret?: string;
  issuer: string;
  scope: string;
  emailDomains: string[];
  buttonLabel?: string;
  imageUrl?: string;
  strategyName: string;
  callbackUrl: string;
};

export function isValidOpenIdProviderId(id: unknown): id is string {
  return (
    typeof id === 'string' && PROVIDER_ID_PATTERN.test(id) && !RESERVED_OPENID_PROVIDER_IDS.has(id)
  );
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isReadyEntry(entry: OpenIdProviderInput): boolean {
  return (
    entry?.enabled === true &&
    isValidOpenIdProviderId(entry.id) &&
    nonEmptyString(entry.name) &&
    nonEmptyString(entry.clientId) &&
    nonEmptyString(entry.clientSecret) &&
    nonEmptyString(entry.issuer)
  );
}

function normalizeDomains(domains: unknown): string[] {
  if (!Array.isArray(domains)) {
    return [];
  }
  return domains
    .filter((d): d is string => typeof d === 'string')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

function defaultCallbackUrl(env: NodeJS.ProcessEnv): string {
  return `${env.DOMAIN_SERVER ?? ''}${env.OPENID_CALLBACK_URL || '/oauth/openid/callback'}`;
}

function normalizeList(
  entries: OpenIdProviderInput[],
  env: NodeJS.ProcessEnv,
): NormalizedOpenIdProvider[] {
  const defaultIndex = Math.max(
    entries.findIndex((e) => e.isDefault === true),
    0,
  );
  return entries.map((entry, index) => {
    const id = entry.id as string;
    const isDefault = index === defaultIndex;
    return {
      id,
      name: entry.name as string,
      isDefault,
      clientId: entry.clientId as string,
      clientSecret: String(decryptSsoSecret(entry.clientSecret)),
      issuer: entry.issuer as string,
      scope: nonEmptyString(entry.scope) ? entry.scope : DEFAULT_SCOPE,
      emailDomains: normalizeDomains(entry.emailDomains),
      buttonLabel: nonEmptyString(entry.buttonLabel) ? entry.buttonLabel : undefined,
      imageUrl: nonEmptyString(entry.imageUrl) ? entry.imageUrl : undefined,
      strategyName: isDefault ? 'openid' : `openid:${id}`,
      callbackUrl: isDefault
        ? defaultCallbackUrl(env)
        : `${env.DOMAIN_SERVER ?? ''}/oauth/openid/${id}/callback`,
    };
  });
}

function resolveLegacyProvider(
  legacy: LegacyOpenIdInput | undefined,
  env: NodeJS.ProcessEnv,
): NormalizedOpenIdProvider | null {
  const useDb = legacy?.enabled === true;
  const clientId = useDb && legacy?.clientId ? legacy.clientId : env.OPENID_CLIENT_ID;
  const rawSecret =
    useDb && legacy?.clientSecret
      ? String(decryptSsoSecret(legacy.clientSecret))
      : env.OPENID_CLIENT_SECRET;
  /* Segredo só com espaços conta como ausente (como no upstream). Sem segredo, o provedor
   * só vale como cliente público com PKCE (`OPENID_USE_PKCE=true`): o registro usa
   * `token_endpoint_auth_method: 'none'`. */
  const clientSecret = rawSecret?.trim() || undefined;
  const publicClient = !clientSecret && isEnabled(env.OPENID_USE_PKCE);
  const issuer = useDb && legacy?.issuer ? legacy.issuer : env.OPENID_ISSUER;
  if (!clientId || !issuer || (!clientSecret && !publicClient)) {
    return null;
  }
  const scope = useDb && legacy?.scope ? legacy.scope : env.OPENID_SCOPE || DEFAULT_SCOPE;
  const callbackUrl = useDb && legacy?.callbackUrl ? legacy.callbackUrl : defaultCallbackUrl(env);
  return {
    id: DEFAULT_OPENID_PROVIDER_ID,
    name: 'Default',
    isDefault: true,
    clientId,
    clientSecret,
    issuer,
    scope,
    emailDomains: [],
    buttonLabel: useDb && legacy?.buttonLabel ? legacy.buttonLabel : env.OPENID_BUTTON_LABEL,
    imageUrl: useDb && legacy?.imageUrl ? legacy.imageUrl : env.OPENID_IMAGE_URL,
    strategyName: 'openid',
    callbackUrl,
  };
}

/**
 * Resolves the set of OpenID providers ready for Passport registration.
 * List entries win over the legacy single-provider config; the legacy config
 * (db-or-env, field by field, mirroring the original setupOpenId) is the
 * fallback when the list has no ready entry.
 */
export function resolveOpenIdProviders(
  ssoProviders: SsoProvidersInput | undefined,
  env: NodeJS.ProcessEnv = process.env,
): NormalizedOpenIdProvider[] {
  const rawList = Array.isArray(ssoProviders?.openIdProviders)
    ? (ssoProviders?.openIdProviders as OpenIdProviderInput[])
    : [];
  const ready = rawList.filter(isReadyEntry);
  if (ready.length > 0) {
    return normalizeList(ready, env);
  }
  const legacy = resolveLegacyProvider(ssoProviders?.openId, env);
  return legacy ? [legacy] : [];
}
