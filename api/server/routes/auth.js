const express = require('express');
const { logger } = require('@librechat/data-schemas');
const {
  limiterCache,
  getBalanceConfig,
  createSetBalanceConfig,
  createTwoFactorManagementLimiter,
  forceRefreshCloudFrontAuthCookies,
} = require('@librechat/api');
const {
  resetPasswordRequestController,
  resetPasswordController,
  registrationController,
  graphTokenController,
  refreshController,
} = require('~/server/controllers/AuthController');
const {
  regenerateBackupCodes,
  disable2FA,
  confirm2FA,
  enable2FA,
  verify2FA,
} = require('~/server/controllers/TwoFactorController');
const { verify2FAWithTempToken } = require('~/server/controllers/auth/TwoFactorAuthController');
const { logoutController } = require('~/server/controllers/auth/LogoutController');
const { loginController } = require('~/server/controllers/auth/LoginController');
const { findBalanceByUser, upsertBalanceFields, createSyncBudget } = require('~/models');
const { getAppConfig } = require('~/server/services/Config');
const middleware = require('~/server/middleware');

const setBalanceConfig = createSetBalanceConfig({
  getAppConfig,
  findBalanceByUser,
  upsertBalanceFields,
});

/**
 * Sincroniza o orçamento do usuário ANTES do `setBalanceConfig` ler/gravar o
 * saldo, para que o número exibido logo após o login já reflita o teto do
 * mês corrente. Idempotente (via `syncUserBudget`) e nunca bloqueia o login:
 * falha de sincronização é logada e ignorada, o usuário segue com o saldo
 * que já tinha.
 *
 * A leitura de políticas (`findBudgetPolicies`, cascata usuário/empresa/
 * global sob `runAsSystem`) vive em `~/models/budgetSync` — fonte única
 * shared with `oauth.js` and the real spending chokepoints (`BaseClient`,
 * `chatV1`/`chatV2`). The authenticated user's tenant is passed explicitly:
 * the pre-auth ALS context may be absent or belong to a different request
 * scope, while `findBudgetPolicies` runs as system and therefore must receive
 * the tenant boundary from its caller.
 *
 * Só roda com o orçamento HABILITADO. `syncUserBudget` materializa o teto com
 * `$set` absoluto sobre `Balance.tokenCredits`, sem guardar o valor anterior —
 * e "usuário sem política" resolve para teto 0 (fail-closed). Sem esta guarda,
 * todo login de quem não tem política própria zeraria o saldo real do usuário
 * mesmo com o orçamento desligado. Quem decide SE sincroniza é quem chama, não
 * `syncUserBudget`: mesmo padrão de `checkBalance`, de `BaseClient` e do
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
      '[Auth] falha ao sincronizar orçamento no login; seguindo com o saldo atual',
      error,
    );
  }
  next();
};

const router = express.Router();
const twoFactorManagementLimiter = createTwoFactorManagementLimiter({
  getAppConfig: () => getAppConfig({ baseOnly: true }),
  store: limiterCache('two_factor_management_user_limiter'),
});
const getCloudFrontAuthCookieRefreshResult = (req, res) => {
  const warmedResult = req.cloudFrontAuthCookieRefreshResult;
  if (warmedResult && (warmedResult.attempted || !warmedResult.enabled)) {
    return warmedResult;
  }

  return forceRefreshCloudFrontAuthCookies(req, res, req.user);
};

const ldapAuth = !!process.env.LDAP_URL && !!process.env.LDAP_USER_SEARCH_BASE;
//Local
router.post('/logout', middleware.requireJwtAuth, logoutController);
router.post(
  '/login',
  middleware.logHeaders,
  middleware.requireSameOrigin,
  middleware.loginLimiter,
  middleware.checkBan,
  middleware.validateEmailLogin,
  ldapAuth ? middleware.requireLdapAuth : middleware.requireLocalAuth,
  syncBudgetConfig,
  setBalanceConfig,
  loginController,
);
router.post('/refresh', refreshController);
router.post('/cloudfront/refresh', middleware.requireJwtAuth, (req, res) => {
  const result = getCloudFrontAuthCookieRefreshResult(req, res);
  if (!result.enabled) {
    return res.sendStatus(404);
  }

  const status = result.refreshed ? 200 : 500;
  return res.status(status).json({
    ok: result.refreshed,
    expiresInSec: result.expiresInSec,
    refreshAfterSec: result.refreshAfterSec,
  });
});
router.post(
  '/register',
  middleware.registerLimiter,
  middleware.checkBan,
  middleware.checkInviteUser,
  middleware.validateRegistration,
  registrationController,
);
router.post(
  '/requestPasswordReset',
  middleware.resetPasswordLimiter,
  middleware.checkBan,
  middleware.validatePasswordReset,
  resetPasswordRequestController,
);
router.post(
  '/resetPassword',
  middleware.resetPasswordSubmissionLimiter,
  middleware.checkBan,
  middleware.validatePasswordReset,
  resetPasswordController,
);

router.post('/2fa/enable', middleware.requireJwtAuth, twoFactorManagementLimiter, enable2FA);
router.post('/2fa/verify', middleware.requireJwtAuth, twoFactorManagementLimiter, verify2FA);
router.post(
  '/2fa/verify-temp',
  middleware.requireSameOrigin,
  middleware.setTwoFactorTempUser,
  middleware.twoFactorTempLimiter,
  middleware.checkBan,
  verify2FAWithTempToken,
);
router.post('/2fa/confirm', middleware.requireJwtAuth, twoFactorManagementLimiter, confirm2FA);
router.post('/2fa/disable', middleware.requireJwtAuth, twoFactorManagementLimiter, disable2FA);
router.post(
  '/2fa/backup/regenerate',
  middleware.requireJwtAuth,
  twoFactorManagementLimiter,
  regenerateBackupCodes,
);

router.get('/graph-token', middleware.requireJwtAuth, graphTokenController);

module.exports = router;
