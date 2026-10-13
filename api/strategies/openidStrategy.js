const undici = require('undici');
const { get } = require('lodash');
const passport = require('passport');
const { createHash } = require('crypto');
const client = require('openid-client');
const jwtDecode = require('jsonwebtoken/decode');
const { hashToken, logger, tenantStorage } = require('@librechat/data-schemas');
const { Strategy: OpenIDStrategy } = require('openid-client/passport');
const { CacheKeys, ErrorTypes, SystemRoles } = require('librechat-data-provider');
const {
  isEnabled,
  logHeaders,
  logOpenIdRequestBody,
  findOpenIDUser,
  getOpenIdEmail,
  getOpenIdIssuer,
  getBalanceConfig,
  selectOpenIdRole,
  getTokenCacheTtlMs,
  getAvatarSaveParams,
  isEmailDomainAllowed,
  getAvatarFileStrategy,
  resolveAppConfigForUser,
  resolveOpenIdProviders,
  getOpenIdProxyDispatcher,
  getOpenIdRoleSyncOptions,
  getOpenIdRolesForOpenIdSync,
  getLibreChatRolesForOpenIdSync,
  DEFAULT_OAUTH_TOKEN_TTL_SECONDS,
} = require('@librechat/api');
const openIdJwtLogin = require('./openIdJwtStrategy');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { resizeAvatar } = require('~/server/services/Files/images/avatar');
const {
  findUser,
  createUser,
  updateUser,
  findRolesByNames,
  setUserTenantId,
  syncUserClaimGroups,
} = require('~/models');
const { getAppConfig } = require('~/server/services/Config');
const getLogStores = require('~/cache/getLogStores');
const { deriveTenantFromEmail } = require('~/server/utils/tenantDomains');

/**
 * @typedef {import('openid-client').ClientMetadata} ClientMetadata
 * @typedef {import('openid-client').Configuration} Configuration
 **/

/**
 * @param {string} url
 * @param {client.CustomFetchOptions} options
 */
async function customFetch(url, options) {
  const urlStr = url.toString();
  logger.debug(`[openidStrategy] Request to: ${urlStr}`);
  const debugOpenId = isEnabled(process.env.DEBUG_OPENID_REQUESTS);
  if (debugOpenId) {
    logger.debug(`[openidStrategy] Request method: ${options.method || 'GET'}`);
    logger.debug(`[openidStrategy] Request headers: ${logHeaders(options.headers)}`);
    if (options.body) {
      logger.debug(`[openidStrategy] Request body: ${logOpenIdRequestBody(options.body)}`);
    }
  }

  try {
    /** @type {undici.RequestInit} */
    let fetchOptions = options;
    const dispatcher = getOpenIdProxyDispatcher();
    if (dispatcher) {
      logger.info('[openidStrategy] proxy dispatcher configured');
      fetchOptions = {
        ...options,
        dispatcher,
      };
    }

    const response = await undici.fetch(url, fetchOptions);

    if (debugOpenId) {
      logger.debug(`[openidStrategy] Response status: ${response.status} ${response.statusText}`);
      logger.debug(`[openidStrategy] Response headers: ${logHeaders(response.headers)}`);
    }

    if (response.status === 200 && response.headers.has('www-authenticate')) {
      const wwwAuth = response.headers.get('www-authenticate');
      logger.warn(`[openidStrategy] Non-standard WWW-Authenticate header found in successful response (200 OK): ${wwwAuth}.
This violates RFC 7235 and may cause issues with strict OAuth clients. Removing header for compatibility.`);

      /** Cloned response without the WWW-Authenticate header */
      const responseBody = await response.arrayBuffer();
      const newHeaders = new Headers();
      for (const [key, value] of response.headers.entries()) {
        if (key.toLowerCase() !== 'www-authenticate') {
          newHeaders.append(key, value);
        }
      }

      return new Response(responseBody, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders,
      });
    }

    return response;
  } catch (error) {
    logger.error(`[openidStrategy] Fetch error: ${error.message}`);
    throw error;
  }
}

/** @typedef {Configuration | null}  */
let openidConfig = null;
/** @type {Map<string, { provider: import('@librechat/api').NormalizedOpenIdProvider, config: Configuration }>} */
const providerRegistry = new Map();
let registryFingerprint = null;
let refreshPromise = null;

/**
 * @param {import('@librechat/api').NormalizedOpenIdProvider[]} providers
 * @returns {string}
 */
function computeFingerprint(providers) {
  return createHash('sha256').update(JSON.stringify(providers)).digest('hex');
}

const getOpenIdAuthorizationAudience = () =>
  (process.env.OPENID_AUDIENCE ?? '')
    .split(',')
    .map((value) => value.trim())
    .find(Boolean);

/**
 * Custom OpenID Strategy
 *
 * Note: Originally overrode currentUrl() to work around Express 4's req.host not including port.
 * With Express 5, req.host now includes the port by default, but we continue to use DOMAIN_SERVER
 * for consistency and explicit configuration control.
 * More info: https://github.com/panva/openid-client/pull/713
 */
class CustomOpenIDStrategy extends OpenIDStrategy {
  constructor(options, verify) {
    super(options, verify);
    this._providerMeta = options.providerMeta;
  }

  currentUrl(req) {
    const hostAndProtocol = process.env.DOMAIN_SERVER;
    return new URL(`${hostAndProtocol}${req.originalUrl ?? req.url}`);
  }

  authorizationRequestParams(req, options) {
    const params = super.authorizationRequestParams(req, options);
    if (options?.state && !params.has('state')) {
      params.set('state', options.state);
    }

    const authorizationAudience = getOpenIdAuthorizationAudience();
    if (authorizationAudience) {
      params.set('audience', authorizationAudience);
      logger.debug(
        `[openidStrategy] Adding audience to authorization request: ${authorizationAudience}`,
      );
    }

    /** Generate nonce for federated providers that require it */
    const shouldGenerateNonce = isEnabled(process.env.OPENID_GENERATE_NONCE);
    if (shouldGenerateNonce && !params.has('nonce') && this._sessionKey) {
      const crypto = require('crypto');
      const nonce = crypto.randomBytes(16).toString('hex');
      params.set('nonce', nonce);
      logger.debug('[openidStrategy] Generated nonce for federated provider:', nonce);
    }

    /** Google Workspace hosted-domain hint when the provider is restricted to one domain */
    const meta = this._providerMeta;
    if (
      meta?.issuer?.includes('accounts.google.com') &&
      meta.emailDomains?.length === 1 &&
      !params.has('hd')
    ) {
      params.set('hd', meta.emailDomains[0]);
    }

    return params;
  }
}

/**
 * Exchange the access token for a new access token using the on-behalf-of flow if required.
 * @param {Configuration} config
 * @param {string} accessToken access token to be exchanged if necessary
 * @param {string} sub - The subject identifier of the user. usually found as "sub" in the claims of the token
 * @param {boolean} fromCache - Indicates whether to use cached tokens.
 * @returns {Promise<string>} The new access token if exchanged, otherwise the original access token.
 */
const exchangeAccessTokenIfNeeded = async (config, accessToken, sub, fromCache = false) => {
  const tokensCache = getLogStores(CacheKeys.OPENID_EXCHANGED_TOKENS);
  const onBehalfFlowRequired = isEnabled(process.env.OPENID_ON_BEHALF_FLOW_FOR_USERINFO_REQUIRED);
  if (onBehalfFlowRequired) {
    if (fromCache) {
      const cachedToken = await tokensCache.get(sub);
      if (cachedToken) {
        return cachedToken.access_token;
      }
    }
    const grantResponse = await client.genericGrantRequest(
      config,
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
      {
        scope: process.env.OPENID_ON_BEHALF_FLOW_USERINFO_SCOPE || 'user.read',
        assertion: accessToken,
        requested_token_use: 'on_behalf_of',
      },
    );
    await tokensCache.set(
      sub,
      {
        access_token: grantResponse.access_token,
      },
      getTokenCacheTtlMs(grantResponse.expires_in, DEFAULT_OAUTH_TOKEN_TTL_SECONDS),
    );
    return grantResponse.access_token;
  }
  return accessToken;
};

/**
 * get user info from openid provider
 * @param {Configuration} config
 * @param {string} accessToken access token
 * @param {string} sub - The subject identifier of the user. usually found as "sub" in the claims of the token
 * @returns {Promise<Object|null>}
 */
const getUserInfo = async (config, accessToken, sub) => {
  try {
    const exchangedAccessToken = await exchangeAccessTokenIfNeeded(config, accessToken, sub);
    return await client.fetchUserInfo(config, exchangedAccessToken, sub);
  } catch (error) {
    logger.error('[openidStrategy] getUserInfo: Error fetching user info:', error);
    return null;
  }
};

function getUrlOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function getOpenIDAvatarAuthorizedOrigins(config) {
  const metadata = config?.serverMetadata?.() ?? {};
  const metadataOrigins = [metadata.issuer, metadata.userinfo_endpoint]
    .map(getUrlOrigin)
    .filter(Boolean);
  const configuredOrigins = (process.env.OPENID_AVATAR_AUTHORIZED_ORIGINS ?? '')
    .split(/[\s,]+/)
    .map(getUrlOrigin)
    .filter(Boolean);

  return new Set([...metadataOrigins, ...configuredOrigins]);
}

function shouldAuthorizeOpenIDAvatar(url, config) {
  const origin = getUrlOrigin(url);
  if (!origin) {
    return false;
  }

  return getOpenIDAvatarAuthorizedOrigins(config).has(origin);
}

async function getOpenIDAvatarFetchOptions(url, config, accessToken, sub) {
  if (!shouldAuthorizeOpenIDAvatar(url, config)) {
    return undefined;
  }

  const exchangedAccessToken = await exchangeAccessTokenIfNeeded(config, accessToken, sub, true);
  return {
    headers: {
      Authorization: `Bearer ${exchangedAccessToken}`,
    },
  };
}

const resizeIdentityProviderAvatar = async (url, userId, config, accessToken, sub) => {
  if (!url) {
    return '';
  }

  try {
    const fetchOptions = await getOpenIDAvatarFetchOptions(url, config, accessToken, sub);
    const avatarParams = { userId, input: url };
    if (fetchOptions) {
      avatarParams.fetchOptions = fetchOptions;
    }
    return await resizeAvatar(avatarParams);
  } catch (error) {
    logger.error(
      `[openidStrategy] resizeIdentityProviderAvatar: Error processing avatar at URL "${url}": ${error}`,
    );
    return '';
  }
};

/**
 * Determines the full name of a user based on OpenID userinfo and environment configuration.
 *
 * @param {Object} userinfo - The user information object from OpenID Connect
 * @param {string} [userinfo.given_name] - The user's first name
 * @param {string} [userinfo.family_name] - The user's last name
 * @param {string} [userinfo.username] - The user's username
 * @param {string} [userinfo.email] - The user's email address
 * @returns {string} The determined full name of the user
 */
function getFullName(userinfo) {
  if (process.env.OPENID_NAME_CLAIM) {
    return userinfo[process.env.OPENID_NAME_CLAIM];
  }

  if (userinfo.given_name && userinfo.family_name) {
    return `${userinfo.given_name} ${userinfo.family_name}`;
  }

  if (userinfo.given_name) {
    return userinfo.given_name;
  }

  if (userinfo.family_name) {
    return userinfo.family_name;
  }

  return userinfo.username || userinfo.email;
}

/**
 * Converts an input into a string suitable for a username.
 * If the input is a string, it will be returned as is.
 * If the input is an array, elements will be joined with underscores.
 * In case of undefined or other falsy values, a default value will be returned.
 *
 * @param {string | string[] | undefined} input - The input value to be converted into a username.
 * @param {string} [defaultValue=''] - The default value to return if the input is falsy.
 * @returns {string} The processed input as a string suitable for a username.
 */
function convertToUsername(input, defaultValue = '') {
  if (typeof input === 'string') {
    return input;
  } else if (Array.isArray(input)) {
    return input.join('_');
  }

  return defaultValue;
}

/**
 * Exchange the access token for a Graph-scoped token using the On-Behalf-Of (OBO) flow.
 *
 * The original access token has the app's own audience (api://<client-id>), which Microsoft Graph
 * rejects. This exchange produces a token with audience https://graph.microsoft.com and the
 * minimum delegated scope (User.Read) required by /me/getMemberObjects.
 *
 * Uses a dedicated cache key (`${sub}:overage`) to avoid collisions with other OBO exchanges
 * in the codebase (userinfo, Graph principal search).
 *
 * @param {Configuration} config - The OpenID client configuration for the active provider
 * @param {string} accessToken - The original access token from the OpenID tokenset
 * @param {string} sub - The subject identifier for cache keying
 * @returns {Promise<string>} A Graph-scoped access token
 * @see https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-on-behalf-of-flow
 */
async function exchangeTokenForOverage(config, accessToken, sub) {
  if (!config) {
    throw new Error('[openidStrategy] OpenID config not initialized; cannot exchange OBO token');
  }

  const tokensCache = getLogStores(CacheKeys.OPENID_EXCHANGED_TOKENS);
  const cacheKey = `${sub}:overage`;

  const cached = await tokensCache.get(cacheKey);
  if (cached?.access_token) {
    logger.debug('[openidStrategy] Using cached Graph token for overage resolution');
    return cached.access_token;
  }

  const grantResponse = await client.genericGrantRequest(
    config,
    'urn:ietf:params:oauth:grant-type:jwt-bearer',
    {
      scope: 'https://graph.microsoft.com/User.Read',
      assertion: accessToken,
      requested_token_use: 'on_behalf_of',
    },
  );

  if (!grantResponse.access_token) {
    throw new Error(
      '[openidStrategy] OBO exchange succeeded but returned no access_token; cannot call Graph API',
    );
  }

  await tokensCache.set(
    cacheKey,
    { access_token: grantResponse.access_token },
    getTokenCacheTtlMs(grantResponse.expires_in, DEFAULT_OAUTH_TOKEN_TTL_SECONDS),
  );

  return grantResponse.access_token;
}

/**
 * Resolve Azure AD groups when group overage is in effect (groups moved to _claim_names/_claim_sources).
 *
 * NOTE: Microsoft recommends treating _claim_names/_claim_sources as a signal only and using Microsoft Graph
 * to resolve group membership instead of calling the endpoint in _claim_sources directly.
 *
 * Before calling Graph, the access token is exchanged via the OBO flow to obtain a token with the
 * correct audience (https://graph.microsoft.com) and User.Read scope.
 *
 * @param {Configuration} config - The OpenID client configuration for the active provider
 * @param {string} accessToken - Access token from the OpenID tokenset (app audience)
 * @param {string} sub - The subject identifier of the user (for OBO exchange and cache keying)
 * @returns {Promise<string[] | null>} Resolved group IDs or null on failure
 * @see https://learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference#groups-overage-claim
 * @see https://learn.microsoft.com/en-us/graph/api/directoryobject-getmemberobjects
 */
async function resolveGroupsFromOverage(config, accessToken, sub) {
  try {
    if (!accessToken) {
      logger.error('[openidStrategy] Access token missing; cannot resolve group overage');
      return null;
    }

    const graphToken = await exchangeTokenForOverage(config, accessToken, sub);

    // Use /me/getMemberObjects so least-privileged delegated permission User.Read is sufficient
    // when resolving the signed-in user's group membership.
    const url = 'https://graph.microsoft.com/v1.0/me/getMemberObjects';

    logger.debug(
      `[openidStrategy] Detected group overage, resolving groups via Microsoft Graph getMemberObjects: ${url}`,
    );

    const fetchOptions = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${graphToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ securityEnabledOnly: false }),
    };

    const dispatcher = getOpenIdProxyDispatcher();
    if (dispatcher) {
      fetchOptions.dispatcher = dispatcher;
    }

    const response = await undici.fetch(url, fetchOptions);
    if (!response.ok) {
      logger.error(
        `[openidStrategy] Failed to resolve groups via Microsoft Graph getMemberObjects: HTTP ${response.status} ${response.statusText}`,
      );
      return null;
    }

    const data = await response.json();

    const values = Array.isArray(data?.value) ? data.value : null;
    if (!values) {
      logger.error(
        '[openidStrategy] Unexpected response format when resolving groups via Microsoft Graph getMemberObjects',
      );
      return null;
    }
    const groupIds = values.filter((id) => typeof id === 'string');

    logger.debug(
      `[openidStrategy] Successfully resolved ${groupIds.length} groups via Microsoft Graph getMemberObjects`,
    );
    return groupIds;
  } catch (err) {
    logger.error(
      '[openidStrategy] Error resolving groups via Microsoft Graph getMemberObjects:',
      err,
    );
    return null;
  }
}

/**
 * Participação em grupos a partir do claim do SSO (equivalente ao
 * `ENABLE_OAUTH_GROUP_MANAGEMENT` do Open WebUI). Desligado por padrão: só roda com
 * `OPENID_GROUPS_SYNC_PARAMETER_PATH` e um escopo (`..._MANAGED` ou `..._PREFIX`).
 *
 * - `OPENID_GROUPS_SYNC_PARAMETER_PATH`: caminho do claim (ex.: `groups`).
 * - `OPENID_GROUPS_SYNC_TOKEN_KIND`: `id` (padrão), `access` ou `userinfo`.
 * - `OPENID_GROUPS_SYNC_MANAGED`: lista de nomes (separados por vírgula) dos grupos
 *   geridos pelo IdP. Tem a preferência: grupo fora da lista nunca é tocado, mesmo com o
 *   prefixo igual. É o que permite ter, no mesmo prefixo, grupos do AD e grupos feitos à
 *   mão na plataforma.
 * - `OPENID_GROUPS_SYNC_PREFIX`: alternativa à lista; todo grupo local com esse prefixo
 *   passa a ser gerido. Os demais (criados à mão no painel) nunca são tocados.
 *   O claim não cria grupo.
 * - **Token sem a chave do claim não revoga nada**: sem o mapper no IdP, a ausência não
 *   significa "sem grupos". Só uma lista presente (mesmo vazia) tira a pessoa do grupo.
 *
 * Falha aqui não derruba o login: o usuário entra com a participação que já tinha.
 *
 * @param {string | import('mongoose').Types.ObjectId} userId
 * @param {Object} tokenset
 * @param {Object} userinfo
 */
async function syncOpenIdGroupsFromClaim(userId, tokenset, userinfo) {
  const parameterPath = process.env.OPENID_GROUPS_SYNC_PARAMETER_PATH;
  const managedNames = (process.env.OPENID_GROUPS_SYNC_MANAGED ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const managedPrefix = process.env.OPENID_GROUPS_SYNC_PREFIX;
  const managed = managedNames.length > 0 ? managedNames : managedPrefix;
  if (!parameterPath || !managed) {
    return;
  }
  const tokenKind = process.env.OPENID_GROUPS_SYNC_TOKEN_KIND || 'id';
  try {
    let source;
    switch (tokenKind) {
      case 'id':
        source = tokenset.id_token ? jwtDecode(tokenset.id_token) : null;
        break;
      case 'access':
        source = tokenset.access_token ? jwtDecode(tokenset.access_token) : null;
        break;
      case 'userinfo':
        source = userinfo;
        break;
      default:
        logger.error(
          `[openidStrategy] Invalid groups sync token kind: ${tokenKind}. Must be one of 'id', 'access', or 'userinfo'.`,
        );
        return;
    }
    if (!source) {
      logger.warn(`[openidStrategy] groups sync skipped: no ${tokenKind} token available`);
      return;
    }
    const raw = get(source, parameterPath);
    if (raw === undefined || raw === null) {
      logger.warn(
        `[openidStrategy] groups sync skipped for user ${userId}: claim "${parameterPath}" is not in the ${tokenKind} token`,
      );
      return;
    }
    let values = [];
    if (Array.isArray(raw)) {
      values = raw;
    } else if (typeof raw === 'string') {
      values = raw.split(/[\s,]+/).filter(Boolean);
    }
    /** Keycloak com "full group path" devolve `/nome`; o nome do grupo no AiHub não tem a barra. */
    const names = values.map((value) =>
      typeof value === 'string' ? value.replace(/^\//, '') : value,
    );
    const { added, removed } = await syncUserClaimGroups(userId, names, managed);
    if (added || removed) {
      const scope =
        managedNames.length > 0 ? `${managedNames.length} groups` : `prefix "${managedPrefix}"`;
      logger.info(
        `[openidStrategy] groups sync for user ${userId}: +${added} / -${removed} (${scope})`,
      );
    }
  } catch (err) {
    logger.error(`[openidStrategy] groups sync failed for user ${userId}`, err);
  }
}

/**
 * Resolve the source object (decoded token or userinfo) for a role check
 * based on the configured token kind. Throws on invalid configuration so
 * misconfiguration surfaces loudly instead of silently denying every login.
 *
 * @param {string} kind - One of 'access', 'id', or 'userinfo'
 * @param {string} label - Human-readable label for error messages (e.g. 'required role')
 * @param {Object} tokenset - The OpenID tokenset
 * @param {Object} userinfo - Merged userinfo (id-token claims + UserInfo endpoint response)
 */
function getRoleSource(kind, label, tokenset, userinfo) {
  if (kind === 'access') {
    return jwtDecode(tokenset.access_token);
  }
  if (kind === 'id') {
    return jwtDecode(tokenset.id_token);
  }
  if (kind === 'userinfo') {
    return userinfo;
  }
  logger.error(
    `[openidStrategy] Invalid ${label} token kind: ${kind}. Must be one of 'access', 'id', or 'userinfo'.`,
  );
  throw new Error(`Invalid ${label} token kind`);
}

/**
 * Applies generic OpenID role sync to the request-local user before the existing final update.
 */
async function applyOpenIdRoleSync({
  user,
  username,
  activeConfig,
  tokenset,
  claims,
  userinfo,
  resolvedOverageGroups,
}) {
  const options = getOpenIdRoleSyncOptions();
  if (!options.enabled) {
    return;
  }

  if (user.role === SystemRoles.ADMIN) {
    logger.info(
      `[openidStrategy] OpenID role sync skipped for ${username}; existing ADMIN role is not managed by generic role sync`,
    );
    return;
  }

  const resolveGroupOverage = async () =>
    resolvedOverageGroups ||
    (await resolveGroupsFromOverage(activeConfig, tokenset.access_token, claims.sub));

  const openIdRoleValues = await getOpenIdRolesForOpenIdSync({
    options,
    accessToken: tokenset.access_token,
    idToken: tokenset.id_token,
    claims,
    userinfo,
    decodeToken: jwtDecode,
    resolveGroupOverage,
  });
  if (openIdRoleValues === undefined) {
    logger.warn(
      `[openidStrategy] OpenID role sync skipped; claim '${options.claim}' was not found, invalid, or unresolved`,
    );
    return;
  }

  const libreChatRoles = {
    getRolesByNames: findRolesByNames,
    rolePriority: options.rolePriority,
    fallbackRole: options.fallbackRole,
    logPrefix: '[openidStrategy]',
  };

  /** Role definitions are tenant-scoped, so validate configured roles in the matched user's tenant. */
  const { rolePriority, fallbackRole } = user?.tenantId
    ? await tenantStorage.run({ tenantId: user.tenantId }, async () =>
        getLibreChatRolesForOpenIdSync(libreChatRoles),
      )
    : await getLibreChatRolesForOpenIdSync(libreChatRoles);
  const result = selectOpenIdRole({
    currentRole: user.role,
    openIdRoleValues,
    rolePriority,
    fallbackRole,
  });

  if (!result.selectedRole || result.selectedRole === user.role) {
    return;
  }

  logger.info(
    `[openidStrategy] OpenID role sync updated role for ${username}: ${user.role || 'unset'} -> ${result.selectedRole}`,
  );
  user.role = result.selectedRole;
}

/**
 * Process OpenID authentication tokenset and userinfo
 * This is the core logic extracted from the passport strategy callback
 * Can be reused by both the passport strategy and proxy authentication
 *
 * @param {Object} tokenset - The OpenID tokenset containing access_token, id_token, etc.
 * @param {boolean} existingUsersOnly - If true, only existing users will be processed
 * @param {{ providerId: string, config: Configuration } | null} [providerCtx] - The provider context (id + client config) for the strategy handling this login; falls back to the default provider config.
 * @returns {Promise<Object>} The authenticated user object with tokenset
 */
async function processOpenIDAuth(tokenset, existingUsersOnly = false, providerCtx = null) {
  const activeConfig = providerCtx?.config ?? openidConfig;
  const claims = tokenset.claims ? tokenset.claims() : tokenset;
  const userinfo = {
    ...claims,
  };

  if (tokenset.access_token) {
    const providerUserinfo = await getUserInfo(activeConfig, tokenset.access_token, claims.sub);
    Object.assign(userinfo, providerUserinfo);
  }

  const email = getOpenIdEmail(userinfo);
  const openidIssuer = getOpenIdIssuer(claims, activeConfig);

  const baseConfig = await getAppConfig({ baseOnly: true });
  if (!isEmailDomainAllowed(email, baseConfig?.registration?.allowedDomains)) {
    logger.error(
      `[OpenID Strategy] Authentication blocked - email domain not allowed [Identifier: ${email}]`,
    );
    throw new Error('Email domain not allowed');
  }

  const result = await findOpenIDUser({
    findUser,
    email: email,
    openidId: claims.sub || userinfo.sub,
    openidIssuer,
    idOnTheSource: claims.oid || userinfo.oid,
    strategyName: 'openidStrategy',
  });
  let user = result.user;
  const error = result.error;

  if (error) {
    throw new Error(ErrorTypes.AUTH_FAILED);
  }

  if (user && user.active === false) {
    logger.warn(`[openidStrategy] deactivated user attempted login: ${email}`);
    throw new Error('Account deactivated');
  }

  const appConfig = user?.tenantId ? await resolveAppConfigForUser(getAppConfig, user) : baseConfig;

  if (!isEmailDomainAllowed(email, appConfig?.registration?.allowedDomains)) {
    logger.error(
      `[OpenID Strategy] Authentication blocked - email domain not allowed [Identifier: ${email}]`,
    );
    throw new Error('Email domain not allowed');
  }

  const fullName = getFullName(userinfo);

  const requiredRole = process.env.OPENID_REQUIRED_ROLE;
  let resolvedOverageGroups = null;

  if (requiredRole) {
    const requiredRoles = requiredRole
      .split(',')
      .map((role) => role.trim())
      .filter(Boolean);
    const requiredRoleParameterPath = process.env.OPENID_REQUIRED_ROLE_PARAMETER_PATH;
    const requiredRoleTokenKind = process.env.OPENID_REQUIRED_ROLE_TOKEN_KIND;

    const decodedToken = getRoleSource(requiredRoleTokenKind, 'required role', tokenset, userinfo);

    let roles = get(decodedToken, requiredRoleParameterPath);

    // Handle Azure AD group overage for ID token groups: when hasgroups or _claim_* indicate overage,
    // resolve groups via Microsoft Graph instead of relying on token group values.
    const hasOverage =
      decodedToken?.hasgroups ||
      (decodedToken?._claim_names?.groups &&
        decodedToken?._claim_sources?.[decodedToken._claim_names.groups]);

    if (
      requiredRoleTokenKind === 'id' &&
      requiredRoleParameterPath === 'groups' &&
      decodedToken &&
      hasOverage
    ) {
      const overageGroups = await resolveGroupsFromOverage(
        activeConfig,
        tokenset.access_token,
        claims.sub,
      );
      if (overageGroups) {
        roles = overageGroups;
        resolvedOverageGroups = overageGroups;
      }
    }

    if (!roles || (!Array.isArray(roles) && typeof roles !== 'string')) {
      logger.error(
        `[openidStrategy] Key '${requiredRoleParameterPath}' not found in ${requiredRoleTokenKind} token!`,
      );
      const rolesList =
        requiredRoles.length === 1
          ? `"${requiredRoles[0]}"`
          : `one of: ${requiredRoles.map((r) => `"${r}"`).join(', ')}`;
      throw new Error(`You must have ${rolesList} role to log in.`);
    }

    const roleValues = Array.isArray(roles) ? roles : roles.split(/[\s,]+/).filter(Boolean);

    if (!requiredRoles.some((role) => roleValues.includes(role))) {
      const rolesList =
        requiredRoles.length === 1
          ? `"${requiredRoles[0]}"`
          : `one of: ${requiredRoles.map((r) => `"${r}"`).join(', ')}`;
      throw new Error(`You must have ${rolesList} role to log in.`);
    }
  }

  let username = '';
  if (process.env.OPENID_USERNAME_CLAIM) {
    username = userinfo[process.env.OPENID_USERNAME_CLAIM];
  } else {
    username = convertToUsername(
      userinfo.preferred_username || userinfo.username || userinfo.email,
    );
  }

  if (existingUsersOnly && !user) {
    throw new Error('User does not exist');
  }

  /** Tenant derived for an existing user that had none — persisted after updateUser. */
  let backfillTenantId;

  if (!user) {
    user = {
      provider: 'openid',
      openidId: userinfo.sub,
      username,
      email: email || '',
      emailVerified: userinfo.email_verified || false,
      name: fullName,
      idOnTheSource: userinfo.oid,
      openidIssuer,
    };

    const derivedTenant = deriveTenantFromEmail(email);
    if (derivedTenant) {
      user.tenantId = derivedTenant;
    }

    const balanceConfig = getBalanceConfig(appConfig);
    user = await createUser(user, balanceConfig, true, true);
  } else {
    user.provider = 'openid';
    user.openidId = userinfo.sub;
    if (openidIssuer) {
      user.openidIssuer = openidIssuer;
    }
    user.username = username;
    user.name = fullName;
    user.idOnTheSource = userinfo.oid;
    if (email && email !== user.email) {
      user.email = email;
      user.emailVerified = userinfo.email_verified || false;
    }
    if (!user.tenantId) {
      const derivedTenant = deriveTenantFromEmail(user.email);
      if (derivedTenant) {
        /**
         * Keep it on the in-memory user so this session is already tenant-aware,
         * and persist it through `setUserTenantId` — the plain `updateUser` below
         * cannot write tenantId: the tenant-isolation update guard strips it from
         * `$set` when no tenant context is active, which is always the case in
         * this pre-auth login path. `setUserTenantId` runs inside `runAsSystem`.
         */
        user.tenantId = derivedTenant;
        backfillTenantId = derivedTenant;
      }
    }
  }

  const adminRole = process.env.OPENID_ADMIN_ROLE;
  const adminRoleParameterPath = process.env.OPENID_ADMIN_ROLE_PARAMETER_PATH;
  const adminRoleTokenKind = process.env.OPENID_ADMIN_ROLE_TOKEN_KIND;
  let adminRoleGranted = false;

  if (adminRole && adminRoleParameterPath && adminRoleTokenKind) {
    const adminRoleObject = getRoleSource(adminRoleTokenKind, 'admin role', tokenset, userinfo);

    let adminRoles = get(adminRoleObject, adminRoleParameterPath);

    // Handle Azure AD group overage for admin role when using ID token groups
    if (adminRoleTokenKind === 'id' && adminRoleParameterPath === 'groups' && adminRoleObject) {
      const hasAdminOverage =
        adminRoleObject.hasgroups ||
        (adminRoleObject._claim_names?.groups &&
          adminRoleObject._claim_sources?.[adminRoleObject._claim_names.groups]);

      if (hasAdminOverage) {
        const overageGroups =
          resolvedOverageGroups ||
          (await resolveGroupsFromOverage(activeConfig, tokenset.access_token, claims.sub));
        if (overageGroups) {
          adminRoles = overageGroups;
        }
      }
    }

    let adminRoleValues = [];
    if (Array.isArray(adminRoles)) {
      adminRoleValues = adminRoles;
    } else if (typeof adminRoles === 'string') {
      adminRoleValues = adminRoles.split(/[\s,]+/).filter(Boolean);
    }

    if (adminRoles && (adminRoles === true || adminRoleValues.includes(adminRole))) {
      user.role = SystemRoles.ADMIN;
      adminRoleGranted = true;
      logger.info(`[openidStrategy] User ${username} is an admin based on role: ${adminRole}`);
    } else if (user.role === SystemRoles.ADMIN) {
      user.role = SystemRoles.USER;
      logger.info(
        `[openidStrategy] User ${username} demoted from admin - role no longer present in token`,
      );
    }
  }

  if (!adminRoleGranted) {
    const roleBeforeSync = user.role;
    await applyOpenIdRoleSync({
      user,
      username,
      activeConfig,
      tokenset,
      claims,
      userinfo,
      resolvedOverageGroups,
    });
    /**
     * The earlier login-policy check ran with the pre-sync role. If role sync moved a
     * tenant user into a different role, re-resolve the tenant config and re-enforce
     * `allowedDomains` so role-scoped overrides for the new role are honored and a token
     * cannot complete login under the previous role's looser policy.
     */
    if (user?.tenantId && user.role !== roleBeforeSync) {
      const postSyncConfig = await resolveAppConfigForUser(getAppConfig, user);
      if (!isEmailDomainAllowed(email, postSyncConfig?.registration?.allowedDomains)) {
        logger.error(
          `[OpenID Strategy] Authentication blocked after role sync - email domain not allowed [Identifier: ${email}]`,
        );
        throw new Error('Email domain not allowed');
      }
    }
  }

  if (!!userinfo && userinfo.picture && !user.avatar?.includes('manual=true')) {
    /** @type {string | undefined} */
    const imageUrl = userinfo.picture;

    let fileName;
    if (crypto) {
      fileName = (await hashToken(userinfo.sub)) + '.png';
    } else {
      fileName = userinfo.sub + '.png';
    }

    const userId = user._id.toString();
    const imageBuffer = await resizeIdentityProviderAvatar(
      imageUrl,
      userId,
      activeConfig,
      tokenset.access_token,
      userinfo.sub,
    );
    if (imageBuffer) {
      const fileStrategy = getAvatarFileStrategy(appConfig, process.env.CDN_PROVIDER);
      const { saveBuffer } = getStrategyFunctions(fileStrategy);
      const imagePath = await saveBuffer(
        getAvatarSaveParams(fileStrategy, {
          fileName,
          userId,
          buffer: imageBuffer,
          tenantId: user.tenantId,
        }),
      );
      user.avatar = imagePath ?? '';
    }
  }

  if (providerCtx?.providerId) {
    user.openidProviderId = providerCtx.providerId;
  }

  user.lastLogin = new Date();
  const userId = user._id;
  user = await updateUser(userId, user);

  /**
   * T4 tenant backfill: `updateUser` cannot carry tenantId (see above), so write
   * it separately through the system-context helper. A failure here must not
   * abort the login — the in-memory user already has the tenant for this session.
   */
  if (backfillTenantId) {
    try {
      await setUserTenantId(userId, backfillTenantId);
      if (user) {
        user.tenantId = backfillTenantId;
      }
    } catch (err) {
      logger.error(
        `[openidStrategy] failed to persist tenantId "${backfillTenantId}" for user ${userId}`,
        err,
      );
    }
  }

  await syncOpenIdGroupsFromClaim(userId, tokenset, userinfo);

  logger.info(
    `[openidStrategy] login success openidId: ${user.openidId} | email: ${user.email} | username: ${user.username} `,
    {
      user: {
        openidId: user.openidId,
        username: user.username,
        email: user.email,
        name: user.name,
      },
    },
  );

  return {
    ...user,
    tokenset,
    federatedTokens: {
      access_token: tokenset.access_token,
      id_token: tokenset.id_token,
      refresh_token: tokenset.refresh_token,
      expires_at: tokenset.expires_at,
    },
  };
}

/**
 * @param {boolean | undefined} [existingUsersOnly]
 * @param {{ providerId: string, config: Configuration } | null} [providerCtx]
 */
function createOpenIDCallback(existingUsersOnly, providerCtx = null) {
  return async (tokenset, done) => {
    try {
      const user = await processOpenIDAuth(tokenset, existingUsersOnly, providerCtx);
      done(null, user);
    } catch (err) {
      if (err.message === 'Email domain not allowed') {
        return done(null, false, { message: err.message });
      }
      if (err.message === ErrorTypes.AUTH_FAILED) {
        return done(null, false, { message: err.message });
      }
      if (err.message && err.message.includes('role to log in')) {
        return done(null, false, { message: err.message });
      }
      logger.error('[openidStrategy] login failed', err);
      done(err);
    }
  };
}

/**
 * Sets up the OpenID strategy specifically for admin authentication.
 *
 * Receives the default provider entry already resolved by {@link registerProviders}
 * (which reads from the DB-backed SSO config with env fallback via
 * `resolveOpenIdProviders`) so the admin strategy stays in sync with the chat
 * strategy. The entry's `provider.scope` is already resolved (DB > env > default).
 *
 * @param {{ provider: import('@librechat/api').NormalizedOpenIdProvider, config: Configuration }} defaultEntry
 */
const setupOpenIdAdmin = (defaultEntry) => {
  try {
    if (!defaultEntry?.config) {
      throw new Error('OpenID configuration not initialized');
    }

    const scope =
      defaultEntry.provider?.scope ?? process.env.OPENID_SCOPE ?? 'openid profile email';

    const openidAdminLogin = new CustomOpenIDStrategy(
      {
        config: defaultEntry.config,
        scope,
        usePKCE: isEnabled(process.env.OPENID_USE_PKCE),
        clockTolerance: process.env.OPENID_CLOCK_TOLERANCE || 300,
        callbackURL: process.env.DOMAIN_SERVER + '/api/admin/oauth/openid/callback',
        providerMeta: defaultEntry.provider,
      },
      createOpenIDCallback(true, {
        providerId: defaultEntry.provider.id,
        config: defaultEntry.config,
      }),
    );

    passport.use('openidAdmin', openidAdminLogin);
  } catch (err) {
    logger.error('[openidStrategy] setupOpenIdAdmin', err);
  }
};

/**
 * Registers a passport strategy for each resolved provider, unregistering
 * strategies whose provider was removed. The default provider keeps the
 * legacy strategy name `openid` (and drives `openidAdmin`/`openidJwt`).
 *
 * @param {import('@librechat/api').NormalizedOpenIdProvider[]} providers
 * @param {string} fingerprint
 * @returns {Promise<Configuration | null>} The default provider's config.
 */
async function registerProviders(providers, fingerprint) {
  const nextIds = new Set(providers.map((p) => p.id));
  for (const [id, entry] of providerRegistry) {
    if (!nextIds.has(id)) {
      passport.unuse(entry.provider.strategyName);
      providerRegistry.delete(id);
    }
  }

  const shouldGenerateNonce = isEnabled(process.env.OPENID_GENERATE_NONCE);
  const usePKCE = isEnabled(process.env.OPENID_USE_PKCE);
  let defaultEntry = null;

  for (const provider of providers) {
    try {
      /** @type {ClientMetadata} */
      const clientMetadata = { client_id: provider.clientId };
      if (provider.clientSecret) {
        clientMetadata.client_secret = provider.clientSecret;
      }
      if (shouldGenerateNonce) {
        clientMetadata.response_types = ['code'];
        clientMetadata.grant_types = ['authorization_code'];
        if (provider.clientSecret) {
          clientMetadata.token_endpoint_auth_method = 'client_secret_post';
        }
      }
      /* Cliente público (sem segredo) só com PKCE: o resolvedor nem devolve o provedor sem
       * segredo fora desse caso. Mesma regra do upstream (v0.8.6). */
      if (!provider.clientSecret && usePKCE) {
        clientMetadata.token_endpoint_auth_method = 'none';
      }
      const config = await client.discovery(
        new URL(provider.issuer),
        provider.clientId,
        clientMetadata,
        undefined,
        { [client.customFetch]: customFetch },
      );
      const strategy = new CustomOpenIDStrategy(
        {
          config,
          scope: provider.scope,
          callbackURL: provider.callbackUrl,
          clockTolerance: process.env.OPENID_CLOCK_TOLERANCE || 300,
          usePKCE: isEnabled(process.env.OPENID_USE_PKCE),
          providerMeta: provider,
        },
        createOpenIDCallback(false, { providerId: provider.id, config }),
      );
      passport.use(provider.strategyName, strategy);
      providerRegistry.set(provider.id, { provider, config });
      if (provider.isDefault) {
        defaultEntry = { provider, config };
      }
      logger.info(`[openidStrategy] Registered OpenID provider "${provider.id}"`);
    } catch (err) {
      logger.error(`[openidStrategy] Failed to configure provider "${provider.id}"`, err);
    }
  }

  if (defaultEntry) {
    openidConfig = defaultEntry.config;
    setupOpenIdAdmin(defaultEntry);
    if (typeof passport._strategy === 'function' && passport._strategy('openidJwt')) {
      passport.use('openidJwt', openIdJwtLogin(openidConfig));
    }
  }
  registryFingerprint = fingerprint;
  return defaultEntry?.config ?? null;
}

/**
 * Sets up the OpenID strategies for authentication.
 * Resolves the provider list (admin-panel `openIdProviders` list with legacy
 * db/env single-provider fallback) and registers one Passport strategy per
 * provider.
 *
 * @async
 * @function setupOpenId
 * @returns {Promise<Configuration | null>} The default provider's openid client config object.
 */
async function setupOpenId() {
  try {
    const dbConfig = await getAppConfig({}).catch(() => null);
    const providers = resolveOpenIdProviders(dbConfig?.ssoProviders, process.env);
    if (providers.length === 0) {
      logger.info('[openidStrategy] OpenID not configured, skipping setup');
      return null;
    }
    return await registerProviders(providers, computeFingerprint(providers));
  } catch (err) {
    logger.error('[openidStrategy]', err);
    return null;
  }
}

/**
 * Re-resolves the provider list and re-registers strategies when the config
 * changed (fingerprint mismatch). Concurrent calls are deduplicated.
 *
 * @returns {Promise<void>}
 */
async function refreshOpenIdProviders() {
  if (refreshPromise) {
    return refreshPromise;
  }
  refreshPromise = (async () => {
    try {
      const dbConfig = await getAppConfig({}).catch(() => null);
      const providers = resolveOpenIdProviders(dbConfig?.ssoProviders, process.env);
      const fingerprint = computeFingerprint(providers);
      if (fingerprint === registryFingerprint) {
        return;
      }
      await registerProviders(providers, fingerprint);
      logger.info(`[openidStrategy] Reloaded ${providers.length} OpenID provider(s)`);
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

/**
 * @param {string} providerId
 * @returns {{ strategyName: string, provider: import('@librechat/api').NormalizedOpenIdProvider } | null}
 */
function getOpenIdProvider(providerId) {
  const entry = providerRegistry.get(providerId);
  if (!entry) {
    return null;
  }
  return { strategyName: entry.provider.strategyName, provider: entry.provider };
}

/**
 * @function getOpenIdConfig
 * @description Returns the OpenID client instance.
 * @throws {Error} If the OpenID client is not initialized.
 * @returns {Configuration}
 */
function getOpenIdConfig() {
  if (!openidConfig) {
    throw new Error('OpenID client is not initialized. Please call setupOpenId first.');
  }
  return openidConfig;
}

module.exports = {
  setupOpenId,
  refreshOpenIdProviders,
  getOpenIdProvider,
  getOpenIdConfig,
  getOpenIdEmail,
  getRoleSource,
};
