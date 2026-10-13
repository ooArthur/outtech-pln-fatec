// file deepcode ignore NoRateLimitingForLogin: Rate limiting is handled by the `loginLimiter` middleware
const express = require('express');
const passport = require('passport');
const { randomState } = require('openid-client');
const { logger } = require('@librechat/data-schemas');
const { ErrorTypes } = require('librechat-data-provider');
const {
  getBalanceConfig,
  buildOAuthFailureLog,
  createOpenIDCallbackAuthenticator,
  createSetBalanceConfig,
  getOAuthFailureMessage,
  redirectToAuthFailure,
} = require('@librechat/api');
const {
  checkDomainAllowed,
  loginLimiter,
  logHeaders,
  markOAuthNavigation,
} = require('~/server/middleware');
const ensureOAuthMessageStore = require('~/server/middleware/ensureOAuthMessageStore');
const { createOAuthHandler } = require('~/server/controllers/auth/oauth');
const { findBalanceByUser, upsertBalanceFields, createSyncBudget } = require('~/models');
const { getAppConfig } = require('~/server/services/Config');
const {
  refreshOpenIdProviders,
  getOpenIdProvider,
  refreshSamlProviders,
  getSamlProvider,
} = require('~/strategies');

/** Lazy multi-pod refresh: converge provider registry with DB config (≤60s cache). */
const ensureOpenIdFresh = (req, res, next) => {
  refreshOpenIdProviders()
    .catch((err) => logger.error('[oauth] OpenID provider refresh failed:', err))
    .finally(() => next());
};

/** Lazy multi-pod refresh: converge SAML registry with DB config (≤60s cache). */
const ensureSamlFresh = (req, res, next) => {
  refreshSamlProviders()
    .catch((err) => logger.error('[oauth] SAML provider refresh failed:', err))
    .finally(() => next());
};

const setBalanceConfig = createSetBalanceConfig({
  getAppConfig,
  findBalanceByUser,
  upsertBalanceFields,
});

/**
 * Sincroniza o orçamento do usuário ANTES do `setBalanceConfig` ler/gravar o
 * saldo, para que o número exibido logo após o login social já reflita o
 * teto do mês corrente. Idempotente (via `syncUserBudget`) e nunca bloqueia
 * o login: falha de sincronização é logada e ignorada, o usuário segue com
 * o saldo que já tinha.
 *
 * A leitura de políticas (`findBudgetPolicies`, cascata usuário/empresa/
 * global sob `runAsSystem`) vive em `~/models/budgetSync` — fonte única
 * shared with `auth.js` and the real spending chokepoints (`BaseClient`,
 * `chatV1`/`chatV2`). The authenticated user's tenant is passed explicitly:
 * the pre-auth ALS context may be absent or belong to a different request
 * scope, while `findBudgetPolicies` runs as system and therefore must receive
 * the tenant boundary from its caller.
 *
 * Só roda com o orçamento HABILITADO. `syncUserBudget` materializa o teto com
 * `$set` absoluto sobre `Balance.tokenCredits`, sem guardar o valor anterior —
 * e "usuário sem política" resolve para teto 0 (fail-closed). Sem esta guarda,
 * todo callback de SSO (que também roda em refresh de sessão, não só no
 * primeiro login) zeraria o saldo real de quem não tem política própria,
 * mesmo com o orçamento desligado. Quem decide SE sincroniza é quem chama,
 * não `syncUserBudget`: mesmo padrão de `checkBalance`, de `BaseClient` e do
 * `setBalanceConfig` logo adiante nesta cadeia.
 */
const syncBudgetConfig = async (req, res, next) => {
  const user = req.user;
  if (!user || !user._id) {
    return next();
  }
  const userId = typeof user._id === 'string' ? user._id : user._id.toString();
  try {
    const appConfig = await getAppConfig({ role: user?.role, tenantId: user?.tenantId });
    if (!getBalanceConfig(appConfig)?.enabled) {
      return next();
    }
    await createSyncBudget({
      userId,
      tenantId: user.tenantId,
      findBalance: findBalanceByUser,
      upsertBalance: upsertBalanceFields,
    })();
  } catch (error) {
    logger.warn(
      '[OAuth] falha ao sincronizar orçamento no login; seguindo com o saldo atual',
      error,
    );
  }
  next();
};

const router = express.Router();

const domains = {
  client: process.env.DOMAIN_CLIENT,
  server: process.env.DOMAIN_SERVER,
};

const authFailureRedirectOptions = {
  clientDomain: domains.client,
  authFailedError: ErrorTypes.AUTH_FAILED,
};

router.use(logHeaders);
router.use(markOAuthNavigation);
router.use(loginLimiter);
/**
 * Sem express-session (provedor SAML cadastrado pelo painel depois do boot), o
 * `failureMessage` dos callbacks SAML quebra.
 */
router.use(ensureOAuthMessageStore);

const oauthHandler = createOAuthHandler();
const authenticateOpenIDCallback = createOpenIDCallbackAuthenticator({
  passport,
  logger,
  ...authFailureRedirectOptions,
});

router.get('/error', (req, res) => {
  /** A single error message is pushed by passport when authentication fails. */
  const errorMessage = getOAuthFailureMessage(req);
  logger.warn(
    '[OAuth] Authentication failed',
    buildOAuthFailureLog({
      provider: 'unknown',
      req,
      info: { message: errorMessage },
      defaultMessage: errorMessage,
    }),
  );

  redirectToAuthFailure(res, authFailureRedirectOptions);
});

/**
 * Google Routes
 */
router.get(
  '/google',
  passport.authenticate('google', {
    scope: ['openid', 'profile', 'email'],
    session: false,
  }),
);

router.get(
  '/google/callback',
  passport.authenticate('google', {
    failureRedirect: `${domains.client}/oauth/error`,
    session: false,
    scope: ['openid', 'profile', 'email'],
  }),
  syncBudgetConfig,
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * Facebook Routes
 */
router.get(
  '/facebook',
  passport.authenticate('facebook', {
    scope: ['public_profile'],
    profileFields: ['id', 'email', 'name'],
    session: false,
  }),
);

router.get(
  '/facebook/callback',
  passport.authenticate('facebook', {
    failureRedirect: `${domains.client}/oauth/error`,
    session: false,
    scope: ['public_profile'],
    profileFields: ['id', 'email', 'name'],
  }),
  syncBudgetConfig,
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * OpenID Routes
 * Fixed routes (/openid, /openid/callback) MUST be registered before the
 * parameterized ones, otherwise "callback" would match as a providerId.
 */
router.get('/openid', ensureOpenIdFresh, (req, res, next) => {
  return passport.authenticate('openid', {
    session: false,
    state: randomState(),
  })(req, res, next);
});

router.get(
  '/openid/callback',
  ensureOpenIdFresh,
  authenticateOpenIDCallback,
  syncBudgetConfig,
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

router.get('/openid/:providerId', ensureOpenIdFresh, (req, res, next) => {
  const entry = getOpenIdProvider(req.params.providerId);
  if (!entry) {
    return redirectToAuthFailure(res, authFailureRedirectOptions);
  }
  return passport.authenticate(entry.strategyName, {
    session: false,
    state: randomState(),
  })(req, res, next);
});

/**
 * Callback por provedor (vários IdPs OpenID configurados pelo painel). Reaproveita o
 * autenticador do upstream (log estruturado de falha, erro de protocolo → redireciona
 * em vez de 500) trocando só o nome da estratégia via um passport-shim, já que
 * `createOpenIDCallbackAuthenticator` fixa a estratégia `'openid'`.
 */
router.get(
  '/openid/:providerId/callback',
  ensureOpenIdFresh,
  (req, res, next) => {
    const entry = getOpenIdProvider(req.params.providerId);
    if (!entry) {
      return redirectToAuthFailure(res, authFailureRedirectOptions);
    }
    const authenticate = createOpenIDCallbackAuthenticator({
      passport: {
        authenticate: (_strategy, options, callback) =>
          passport.authenticate(entry.strategyName, options, callback),
      },
      logger,
      ...authFailureRedirectOptions,
    });
    return authenticate(req, res, next);
  },
  syncBudgetConfig,
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * GitHub Routes
 */
router.get(
  '/github',
  passport.authenticate('github', {
    scope: ['user:email', 'read:user'],
    session: false,
  }),
);

router.get(
  '/github/callback',
  passport.authenticate('github', {
    failureRedirect: `${domains.client}/oauth/error`,
    session: false,
    scope: ['user:email', 'read:user'],
  }),
  syncBudgetConfig,
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * Discord Routes
 */
router.get(
  '/discord',
  passport.authenticate('discord', {
    scope: ['identify', 'email'],
    session: false,
  }),
);

router.get(
  '/discord/callback',
  passport.authenticate('discord', {
    failureRedirect: `${domains.client}/oauth/error`,
    session: false,
    scope: ['identify', 'email'],
  }),
  syncBudgetConfig,
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * Apple Routes
 */
router.get(
  '/apple',
  passport.authenticate('apple', {
    session: false,
  }),
);

router.post(
  '/apple/callback',
  passport.authenticate('apple', {
    failureRedirect: `${domains.client}/oauth/error`,
    session: false,
  }),
  syncBudgetConfig,
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * SAML Routes
 * Fixed routes (/saml, /saml/callback) MUST be registered before the
 * parameterized ones, otherwise "callback" would match as a providerId.
 */
router.get('/saml', ensureSamlFresh, (req, res, next) => {
  return passport.authenticate('saml', { session: false })(req, res, next);
});

router.post(
  '/saml/callback',
  ensureSamlFresh,
  (req, res, next) => {
    return passport.authenticate('saml', {
      failureRedirect: `${domains.client}/oauth/error`,
      failureMessage: true,
      session: false,
    })(req, res, next);
  },
  oauthHandler,
);

router.get('/saml/:providerId', ensureSamlFresh, (req, res, next) => {
  const entry = getSamlProvider(req.params.providerId);
  if (!entry) {
    return res.redirect(`${domains.client}/login?redirect=false&error=${ErrorTypes.AUTH_FAILED}`);
  }
  return passport.authenticate(entry.strategyName, { session: false })(req, res, next);
});

router.post(
  '/saml/:providerId/callback',
  ensureSamlFresh,
  (req, res, next) => {
    const entry = getSamlProvider(req.params.providerId);
    if (!entry) {
      return res.redirect(`${domains.client}/login?redirect=false&error=${ErrorTypes.AUTH_FAILED}`);
    }
    return passport.authenticate(entry.strategyName, {
      failureRedirect: `${domains.client}/oauth/error`,
      failureMessage: true,
      session: false,
    })(req, res, next);
  },
  oauthHandler,
);

module.exports = router;
