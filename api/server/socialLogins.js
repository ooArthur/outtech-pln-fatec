const passport = require('passport');
const session = require('express-session');
const { CacheKeys } = require('librechat-data-provider');
const {
  math,
  isEnabled,
  shouldUseSecureCookie,
  decryptSsoSecret,
  registerOpenIdWithRetry,
} = require('@librechat/api');
const { logger, DEFAULT_SESSION_EXPIRY } = require('@librechat/data-schemas');
const {
  openIdJwtLogin,
  facebookLogin,
  facebookAdminLogin,
  discordLogin,
  discordAdminLogin,
  setupOpenId,
  googleLogin,
  googleAdminLogin,
  githubLogin,
  githubAdminLogin,
  appleLogin,
  appleAdminLogin,
  setupSaml,
} = require('~/strategies');
const { getLogStores } = require('~/cache');
const { getAppConfig } = require('~/server/services/Config');

const DEFAULT_OPENID_REUSE_MAX_SESSION_AGE_MS = 15 * 60 * 1000;
const getSessionExpiry = () => math(process.env.SESSION_EXPIRY, DEFAULT_SESSION_EXPIRY);

/**
 * @param {boolean} [reuseTokens] - Reuso de tokens efetivo (painel `ssoProviders.openId.reuseTokens`
 *   com fallback para `OPENID_REUSE_TOKENS`); sem argumento, lê só a env (comportamento upstream).
 */
const getOpenIdSessionExpiry = (reuseTokens = isEnabled(process.env.OPENID_REUSE_TOKENS)) => {
  const sessionExpiry = getSessionExpiry();
  if (!reuseTokens) {
    return sessionExpiry;
  }

  const reuseMaxSessionAge = math(
    process.env.OPENID_REUSE_MAX_SESSION_AGE_MS,
    DEFAULT_OPENID_REUSE_MAX_SESSION_AGE_MS,
  );
  return Math.max(sessionExpiry, reuseMaxSessionAge);
};

/**
 * Configures OpenID Connect for the application.
 * @param {Express.Application} app - The Express application instance.
 * @param {AppConfig} [appConfig] - Base app config, read for OpenID discovery retry settings.
 * @param {object} [dbSSO] - `ssoProviders.openId` do painel (segredo de sessão e reuso de tokens,
 *   com a env como fallback).
 * @returns {Promise<void>}
 */
async function configureOpenId(app, appConfig, dbSSO) {
  logger.info('Configuring OpenID Connect...');
  const sessionSecret = dbSSO?.sessionSecret
    ? decryptSsoSecret(dbSSO.sessionSecret)
    : process.env.OPENID_SESSION_SECRET;
  const reuseTokens = dbSSO?.reuseTokens ?? isEnabled(process.env.OPENID_REUSE_TOKENS);
  const sessionExpiry = getOpenIdSessionExpiry(reuseTokens);
  const sessionOptions = {
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    store: getLogStores(CacheKeys.OPENID_SESSION),
    cookie: {
      maxAge: sessionExpiry,
      secure: shouldUseSecureCookie(),
      sameSite: 'lax',
    },
  };
  app.use(session(sessionOptions));
  app.use(passport.session());

  /* `setupOpenId` registra todos os provedores (banco + env) e devolve a config do padrão; sem ela
   * (discovery do padrão falhou), o upstream tenta de novo no boot e depois em segundo plano. */
  await registerOpenIdWithRetry({
    setupOpenId,
    registerJwtStrategy: (config) => passport.use('openidJwt', openIdJwtLogin(config)),
    reuseTokens,
    discovery: appConfig?.registration?.openidDiscovery,
    env: {
      startupAttempts: process.env.OPENID_DISCOVERY_RETRY_ATTEMPTS,
      retryDelayMs: process.env.OPENID_DISCOVERY_RETRY_DELAY_MS,
    },
  });
}

/**
 *
 * @param {Express.Application} app
 * @param {AppConfig} [appConfig] - Base app config, read for the social login state lifetime.
 */
const configureSocialLogins = async (app, appConfig) => {
  logger.info('Configuring social logins...');
  const stateOptions = {
    secret: process.env.JWT_SECRET,
    secureCookie: shouldUseSecureCookie(),
    maxAgeMs: appConfig?.registration?.oauthStateTtlMs,
  };

  const allowSocial = isEnabled(process.env.ALLOW_SOCIAL_LOGIN);

  if (allowSocial) {
    if (process.env.FACEBOOK_CLIENT_ID && process.env.FACEBOOK_CLIENT_SECRET) {
      passport.use(facebookLogin(stateOptions));
      passport.use('facebookAdmin', facebookAdminLogin());
    }
    if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) {
      passport.use(githubLogin(stateOptions));
      passport.use('githubAdmin', githubAdminLogin());
    }
    if (process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET) {
      passport.use(discordLogin(stateOptions));
      passport.use('discordAdmin', discordAdminLogin());
    }
    if (process.env.APPLE_CLIENT_ID && process.env.APPLE_PRIVATE_KEY_PATH) {
      passport.use(appleLogin(stateOptions));
      passport.use('appleAdmin', appleAdminLogin());
    }
  }

  const dbConfig = await getAppConfig({}).catch(() => null);

  // Google — prefer admin-panel config (ssoProviders.google) with env fallback,
  // mirroring OpenID. googleLogin() resolves and decrypts credentials internally,
  // so the strategy works whether credentials come from the DB or environment.
  const dbGoogle = dbConfig?.ssoProviders?.google;
  const dbGoogleReady =
    dbGoogle?.enabled === true && !!(dbGoogle.clientId && dbGoogle.clientSecret);
  if (
    dbGoogleReady ||
    (allowSocial && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)
  ) {
    const strategy = await googleLogin(stateOptions);
    if (strategy) {
      passport.use(strategy);
      const adminStrategy = await googleAdminLogin();
      if (adminStrategy) {
        passport.use('googleAdmin', adminStrategy);
      }
      logger.info('Google authentication configured.');
    }
  }

  const dbSSO = dbConfig?.ssoProviders?.openId;
  const { resolveOpenIdProviders } = require('@librechat/api');
  const openIdProviders = resolveOpenIdProviders(dbConfig?.ssoProviders, process.env);
  const sessionSecretAvailable = !!dbSSO?.sessionSecret || !!process.env.OPENID_SESSION_SECRET;

  if (openIdProviders.length > 0 && sessionSecretAvailable) {
    await configureOpenId(app, appConfig, dbSSO);
  }

  // SAML session middleware is mounted only at boot; hot-reload of providers via the admin
  // panel registers strategies but does NOT mount new session middleware. Instances planning
  // to use SAML must start with a session secret (ssoProviders.saml.sessionSecret or SAML_SESSION_SECRET).
  const { resolveSamlProviders } = require('@librechat/api');
  const samlProviders = resolveSamlProviders(dbConfig?.ssoProviders, process.env);
  const dbSamlSessionSecret = dbConfig?.ssoProviders?.saml?.sessionSecret;
  const samlSessionSecret = dbSamlSessionSecret
    ? decryptSsoSecret(dbSamlSessionSecret)
    : process.env.SAML_SESSION_SECRET;

  if (samlProviders.length > 0 && samlSessionSecret) {
    logger.info('Configuring SAML Connect...');
    const sessionExpiry = getSessionExpiry();
    const sessionOptions = {
      secret: samlSessionSecret,
      resave: false,
      saveUninitialized: false,
      store: getLogStores(CacheKeys.SAML_SESSION),
      cookie: {
        maxAge: sessionExpiry,
        secure: shouldUseSecureCookie(),
      },
    };
    app.use(session(sessionOptions));
    app.use(passport.session());
    const registered = await setupSaml();
    if (registered) {
      logger.info('SAML Connect configured.');
    } else {
      logger.error('SAML Connect configuration failed - no strategy registered.');
    }
  } else if (samlProviders.length > 0) {
    logger.error(
      'SAML providers resolved but no session secret available (set ssoProviders.saml.sessionSecret in the admin panel or SAML_SESSION_SECRET).',
    );
  }
};

module.exports = configureSocialLogins;
