export const DEFAULT_SAML_PROVIDER_ID = 'default';
export const RESERVED_SAML_PROVIDER_IDS: ReadonlySet<string> = new Set(['callback', 'error']);
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type SamlProviderInput = {
  id?: unknown;
  name?: unknown;
  enabled?: unknown;
  isDefault?: unknown;
  entryPoint?: unknown;
  issuer?: unknown;
  cert?: unknown;
  /** Entity ID do IdP esperado na asserção (o `issuer` acima é o do SP, o nosso). */
  idpIssuer?: unknown;
  emailDomains?: unknown;
  buttonLabel?: unknown;
  imageUrl?: unknown;
  emailClaim?: unknown;
  usernameClaim?: unknown;
  givenNameClaim?: unknown;
  familyNameClaim?: unknown;
  pictureClaim?: unknown;
  nameClaim?: unknown;
};

export type LegacySamlInput = {
  enabled?: boolean;
  entryPoint?: string;
  issuer?: string;
  cert?: string;
  buttonLabel?: string;
  imageUrl?: string;
};

export type SamlSsoProvidersInput = {
  saml?: LegacySamlInput;
  samlProviders?: unknown;
};

export type SamlClaimMap = {
  email?: string;
  username?: string;
  givenName?: string;
  familyName?: string;
  picture?: string;
  name?: string;
};

export type NormalizedSamlProvider = {
  id: string;
  name: string;
  isDefault: boolean;
  entryPoint: string;
  issuer: string;
  cert: string;
  /**
   * Entity ID do IdP que a asserção tem de trazer (`resolveSamlSubject`); sem ele, não há
   * conferência de emissor — a assinatura continua sendo conferida pelo `cert` do provedor.
   */
  idpIssuer?: string;
  /** Formato de NameID pedido ao IdP (`identifierFormat`); sem ele, vale o padrão do node-saml. */
  nameIdFormat?: string;
  emailDomains: string[];
  buttonLabel?: string;
  imageUrl?: string;
  claims: SamlClaimMap;
  strategyName: string;
  callbackUrl: string;
};

export function isValidSamlProviderId(id: unknown): id is string {
  return (
    typeof id === 'string' && PROVIDER_ID_PATTERN.test(id) && !RESERVED_SAML_PROVIDER_IDS.has(id)
  );
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Texto aparado, ou `undefined` quando vazio / só espaços / não é texto. */
function trimmedOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isReadyEntry(entry: SamlProviderInput): boolean {
  return (
    entry?.enabled === true &&
    isValidSamlProviderId(entry.id) &&
    nonEmptyString(entry.name) &&
    nonEmptyString(entry.entryPoint) &&
    nonEmptyString(entry.issuer) &&
    nonEmptyString(entry.cert)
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

function claimOr(entryClaim: unknown, envValue: string | undefined): string | undefined {
  if (nonEmptyString(entryClaim)) {
    return entryClaim;
  }
  return nonEmptyString(envValue) ? envValue : undefined;
}

function buildClaims(entry: SamlProviderInput, env: NodeJS.ProcessEnv): SamlClaimMap {
  return {
    email: claimOr(entry.emailClaim, env.SAML_EMAIL_CLAIM),
    username: claimOr(entry.usernameClaim, env.SAML_USERNAME_CLAIM),
    givenName: claimOr(entry.givenNameClaim, env.SAML_GIVEN_NAME_CLAIM),
    familyName: claimOr(entry.familyNameClaim, env.SAML_FAMILY_NAME_CLAIM),
    picture: claimOr(entry.pictureClaim, env.SAML_PICTURE_CLAIM),
    name: claimOr(entry.nameClaim, env.SAML_NAME_CLAIM),
  };
}

function defaultCallbackUrl(env: NodeJS.ProcessEnv): string {
  return env.SAML_CALLBACK_URL || `${env.DOMAIN_SERVER ?? ''}/oauth/saml/callback`;
}

/**
 * Provedores da lista do painel: cada IdP traz o próprio `idpIssuer`. `SAML_IDP_ISSUER` e
 * `SAML_NAME_ID_FORMAT` NÃO valem aqui como fallback — descrevem o IdP da env, e aplicados a
 * outro IdP recusariam todo login (emissor diferente) ou pediriam um NameID que ele não emite.
 */
function normalizeList(
  entries: SamlProviderInput[],
  env: NodeJS.ProcessEnv,
): NormalizedSamlProvider[] {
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
      entryPoint: entry.entryPoint as string,
      issuer: entry.issuer as string,
      cert: entry.cert as string,
      idpIssuer: trimmedOrUndefined(entry.idpIssuer),
      emailDomains: normalizeDomains(entry.emailDomains),
      buttonLabel: nonEmptyString(entry.buttonLabel) ? entry.buttonLabel : undefined,
      imageUrl: nonEmptyString(entry.imageUrl) ? entry.imageUrl : undefined,
      claims: buildClaims(entry, env),
      strategyName: isDefault ? 'saml' : `saml:${id}`,
      callbackUrl: isDefault
        ? defaultCallbackUrl(env)
        : `${env.DOMAIN_SERVER ?? ''}/oauth/saml/${id}/callback`,
    };
  });
}

function resolveLegacyProvider(
  legacy: LegacySamlInput | undefined,
  env: NodeJS.ProcessEnv,
): NormalizedSamlProvider | null {
  const useDb = legacy?.enabled === true;
  const entryPoint = useDb && legacy?.entryPoint ? legacy.entryPoint : env.SAML_ENTRY_POINT;
  const issuer = useDb && legacy?.issuer ? legacy.issuer : env.SAML_ISSUER;
  const certFromDb = Boolean(useDb && legacy?.cert);
  const cert = certFromDb ? legacy?.cert : env.SAML_CERT;
  if (!entryPoint || !issuer || !cert) {
    return null;
  }
  /**
   * `SAML_IDP_ISSUER`/`SAML_NAME_ID_FORMAT` (upstream) descrevem o IdP da env: valem quando o
   * certificado confiado é o `SAML_CERT`. Com o certificado do painel, o IdP é outro.
   */
  const envIdp = !certFromDb;
  return {
    id: DEFAULT_SAML_PROVIDER_ID,
    name: 'Default',
    isDefault: true,
    entryPoint,
    issuer,
    cert,
    idpIssuer: envIdp ? trimmedOrUndefined(env.SAML_IDP_ISSUER) : undefined,
    nameIdFormat: envIdp ? trimmedOrUndefined(env.SAML_NAME_ID_FORMAT) : undefined,
    emailDomains: [],
    buttonLabel: useDb && legacy?.buttonLabel ? legacy.buttonLabel : env.SAML_BUTTON_LABEL,
    imageUrl: useDb && legacy?.imageUrl ? legacy.imageUrl : env.SAML_IMAGE_URL,
    claims: buildClaims({}, env),
    strategyName: 'saml',
    callbackUrl: defaultCallbackUrl(env),
  };
}

/**
 * Resolves the set of SAML providers ready for Passport registration.
 * List entries win over the legacy single-provider config; the legacy config
 * (db-or-env, field by field) is the fallback when the list has no ready entry.
 */
export function resolveSamlProviders(
  ssoProviders: SamlSsoProvidersInput | undefined,
  env: NodeJS.ProcessEnv = process.env,
): NormalizedSamlProvider[] {
  const rawList = Array.isArray(ssoProviders?.samlProviders)
    ? (ssoProviders?.samlProviders as SamlProviderInput[])
    : [];
  const ready = rawList.filter(isReadyEntry);
  if (ready.length > 0) {
    return normalizeList(ready, env);
  }
  const legacy = resolveLegacyProvider(ssoProviders?.saml, env);
  return legacy ? [legacy] : [];
}
