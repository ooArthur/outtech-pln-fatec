const express = require('express');
const {
  isEnabled,
  isLangfuseConnectionAvailable,
  isLangfuseFanoutEnabled,
  getBalanceConfig,
  getCloudFrontConfig,
  getAppConfigOptionsFromUser,
  resolveBuildInfo,
  resolveTitleTiming,
  sanitizeModelSpecs,
  isValidSamlProviderId,
  excludeHiddenModelSpecs,
  isFileSnapshotEnabled,
  getEndpointsDropParamsMap,
  resolveCodeEnvironmentDecisionVersion,
  resolveCodeEnvironmentMoveCapabilities,
  resolveCodeEnvironmentTransitionVersion,
} = require('@librechat/api');
const { EModelEndpoint, defaultSocialLogins } = require('librechat-data-provider');
const { logger, getTenantId, SystemCapabilities } = require('@librechat/data-schemas');
const { hasCapability, hasConfigCapability } = require('~/server/middleware/roles/capabilities');
const { getLdapConfig } = require('~/server/services/Config/ldap');
const { filterModelSpecsByAccess } = require('~/server/services/Config/modelSpecsAccess');
const { getRumConfig } = require('~/server/services/Config/rum');
const { getAppConfig } = require('~/server/services/Config/app');
const { resolveCostDisplay } = require('~/server/utils/costCurrency');

const router = express.Router();
const emailLoginEnabled =
  process.env.ALLOW_EMAIL_LOGIN === undefined || isEnabled(process.env.ALLOW_EMAIL_LOGIN);
const passwordResetEnabled = isEnabled(process.env.ALLOW_PASSWORD_RESET);

const sharedLinksEnabled =
  process.env.ALLOW_SHARED_LINKS === undefined || isEnabled(process.env.ALLOW_SHARED_LINKS);

const publicSharedLinksEnabled =
  sharedLinksEnabled && isEnabled(process.env.ALLOW_SHARED_LINKS_PUBLIC);

const sharePointFilePickerEnabled = isEnabled(process.env.ENABLE_SHAREPOINT_FILEPICKER);
const openidReuseTokens = isEnabled(process.env.OPENID_REUSE_TOKENS);

/**
 * Resolve build metadata eagerly at module load so the first `/api/config`
 * request does not pay the cost of `execFileSync('git', ...)` on the hot path.
 * The resolver caches its result after the first call.
 */
resolveBuildInfo();

function isBirthday() {
  const today = new Date();
  return today.getMonth() === 1 && today.getDate() === 11;
}

/**
 * Pre-login fields rendered by the unauthenticated login, registration, password-reset,
 * and email-verification pages. Any field added here is readable by anonymous callers
 * of `GET /api/config`, so keep this set strictly to what those pages need.
 *
 * See client consumers under `client/src/components/Auth/` and `client/src/routes/Layouts/Startup.tsx`.
 */
function buildPreLoginPayload() {
  const isOpenIdEnabled =
    !!process.env.OPENID_CLIENT_ID &&
    (isEnabled(process.env.OPENID_USE_PKCE) || !!process.env.OPENID_CLIENT_SECRET?.trim()) &&
    !!process.env.OPENID_ISSUER &&
    !!process.env.OPENID_SESSION_SECRET;

  const isSamlEnabled =
    !!process.env.SAML_ENTRY_POINT &&
    !!process.env.SAML_ISSUER &&
    !!process.env.SAML_CERT &&
    !!process.env.SAML_SESSION_SECRET;

  const ldap = getLdapConfig();

  /** @type {Partial<TStartupConfig>} */
  const payload = {
    appTitle: process.env.APP_TITLE || 'OutTech Chat',
    discordLoginEnabled: !!process.env.DISCORD_CLIENT_ID && !!process.env.DISCORD_CLIENT_SECRET,
    facebookLoginEnabled: !!process.env.FACEBOOK_CLIENT_ID && !!process.env.FACEBOOK_CLIENT_SECRET,
    githubLoginEnabled: !!process.env.GITHUB_CLIENT_ID && !!process.env.GITHUB_CLIENT_SECRET,
    googleLoginEnabled: !!process.env.GOOGLE_CLIENT_ID && !!process.env.GOOGLE_CLIENT_SECRET,
    appleLoginEnabled:
      !!process.env.APPLE_CLIENT_ID &&
      !!process.env.APPLE_TEAM_ID &&
      !!process.env.APPLE_KEY_ID &&
      !!process.env.APPLE_PRIVATE_KEY_PATH,
    openidLoginEnabled: isOpenIdEnabled,
    openidLabel: process.env.OPENID_BUTTON_LABEL || 'Continue with OpenID',
    openidImageUrl: process.env.OPENID_IMAGE_URL,
    openidAutoRedirect: isEnabled(process.env.OPENID_AUTO_REDIRECT),
    samlLoginEnabled: isSamlEnabled,
    samlLabel: process.env.SAML_BUTTON_LABEL,
    samlImageUrl: process.env.SAML_IMAGE_URL,
    serverDomain: process.env.DOMAIN_SERVER || 'http://localhost:3080',
    emailLoginEnabled,
    registrationEnabled: !ldap?.enabled && isEnabled(process.env.ALLOW_REGISTRATION),
    socialLoginEnabled: isEnabled(process.env.ALLOW_SOCIAL_LOGIN),
    emailEnabled:
      (!!process.env.EMAIL_SERVICE || !!process.env.EMAIL_HOST) &&
      !!process.env.EMAIL_USERNAME &&
      !!process.env.EMAIL_PASSWORD &&
      !!process.env.EMAIL_FROM,
    passwordResetEnabled,
  };

  const minPasswordLength = parseInt(process.env.MIN_PASSWORD_LENGTH, 10);
  if (minPasswordLength && !isNaN(minPasswordLength)) {
    payload.minPasswordLength = minPasswordLength;
  }

  if (ldap) {
    payload.ldap = ldap;
  }

  return payload;
}

/**
 * Fields shared by authenticated chat and share-view config. Anonymous share
 * views receive these through `/api/share/:shareId/config` after share access
 * checks, not through the generic startup config endpoint.
 */
function buildPublicSharePayload() {
  /** @type {Partial<TStartupConfig>} */
  const payload = {
    analyticsGtmId: process.env.ANALYTICS_GTM_ID,
  };

  if (typeof process.env.CUSTOM_FOOTER === 'string') {
    payload.customFooter = process.env.CUSTOM_FOOTER;
  }

  return payload;
}

/**
 * Post-login fields appended only when `req.user` is present. These describe the
 * authenticated UX (account-settings links, share-link feature flags, birthday icon,
 * openid token-reuse marker) and are not needed on the pre-login screens, so they
 * are not exposed to unauthenticated callers.
 */
function buildPostLoginPayload() {
  /** @type {Partial<TStartupConfig>} */
  const payload = {
    showBirthdayIcon:
      isBirthday() ||
      isEnabled(process.env.SHOW_BIRTHDAY_ICON) ||
      process.env.SHOW_BIRTHDAY_ICON === '',
    /* AI Hub (white-label): sem `HELP_AND_FAQ_URL`, o item de FAQ fica escondido (`'/'`
     * é o valor que o menu de Ajuda do upstream trata como "sem FAQ"). O padrão do
     * upstream mandava o usuário para librechat.ai. */
    helpAndFaqURL: process.env.HELP_AND_FAQ_URL || '/',
    sharedLinksEnabled,
    publicSharedLinksEnabled,
    openidReuseTokens,
    /** Read inline (not module-level) for per-request evaluation and test isolation */
    allowAccountDeletion:
      process.env.ALLOW_ACCOUNT_DELETION === undefined ||
      isEnabled(process.env.ALLOW_ACCOUNT_DELETION),
  };

  return payload;
}

function buildBuildInfoPayload(interfaceConfig) {
  if (interfaceConfig?.buildInfo === false) {
    return undefined;
  }
  const info = resolveBuildInfo();
  if (!info.commit && !info.branch && !info.buildDate) {
    return undefined;
  }
  return {
    commit: info.commit,
    commitShort: info.commitShort,
    branch: info.branch,
    buildDate: info.buildDate,
  };
}

function mergeSharedSSOConfig(payload, appConfig) {
  const dbSSO = appConfig?.ssoProviders;
  if (!dbSSO) return payload;

  const merged = { ...payload };

  if (dbSSO.openId?.enabled !== undefined) {
    const oid = dbSSO.openId;
    const dbOpenIdEnabled =
      oid.enabled === true &&
      !!(oid.clientId && oid.clientSecret && oid.issuer && oid.sessionSecret);
    merged.openidLoginEnabled = dbOpenIdEnabled;
    if (oid.buttonLabel) merged.openidLabel = oid.buttonLabel;
    if (oid.imageUrl !== undefined) merged.openidImageUrl = oid.imageUrl;
    if (oid.autoRedirect !== undefined) merged.openidAutoRedirect = oid.autoRedirect;
    if (oid.reuseTokens !== undefined) merged.openidReuseTokens = oid.reuseTokens;
  }

  const listProviders = Array.isArray(dbSSO.openIdProviders)
    ? dbSSO.openIdProviders.filter(
        (p) => p?.enabled === true && p.id && p.clientId && p.clientSecret && p.issuer,
      )
    : [];
  if (listProviders.length > 0) {
    merged.openidLoginEnabled = false;
    merged.openidProviders = listProviders.map((p) => ({
      id: p.id,
      label: p.buttonLabel || `Entrar — ${p.name}`,
      imageUrl: p.imageUrl || undefined,
      emailDomains: Array.isArray(p.emailDomains)
        ? p.emailDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean)
        : [],
      isDefault: p.isDefault === true,
    }));
    if (listProviders.length === 1) {
      merged.openidLabel = merged.openidProviders[0].label;
    } else {
      merged.openidAutoRedirect = false;
      merged.openidHrdEnabled = dbSSO.openidHrdEnabled === true;
    }
  }

  if (dbSSO.google?.enabled !== undefined) {
    merged.googleLoginEnabled =
      dbSSO.google.enabled === true && !!(dbSSO.google.clientId && dbSSO.google.clientSecret);
  }

  if (dbSSO.saml?.enabled !== undefined) {
    const saml = dbSSO.saml;
    merged.samlLoginEnabled =
      saml.enabled === true &&
      !!(saml.entryPoint && saml.issuer && saml.cert && saml.sessionSecret);
    if (saml.buttonLabel) merged.samlLabel = saml.buttonLabel;
    if (saml.imageUrl !== undefined) merged.samlImageUrl = saml.imageUrl;
  }

  const samlListProviders = Array.isArray(dbSSO.samlProviders)
    ? dbSSO.samlProviders.filter(
        (p) =>
          p?.enabled === true &&
          isValidSamlProviderId(p.id) &&
          p.name &&
          p.entryPoint &&
          p.issuer &&
          p.cert,
      )
    : [];
  if (samlListProviders.length > 0) {
    merged.samlLoginEnabled = false;
    merged.samlProviders = samlListProviders.map((p) => ({
      id: p.id,
      label: p.buttonLabel || `Entrar — ${p.name}`,
      imageUrl: p.imageUrl || undefined,
    }));
  }

  /**
   * Derive the global social-login gate from the configured providers so the
   * admin panel alone can enable social login — no ALLOW_SOCIAL_LOGIN env var
   * needed. Any provider enabled (via env or DB) turns the gate on; setting
   * ALLOW_SOCIAL_LOGIN=true still works (backwards compatible).
   */
  merged.socialLoginEnabled =
    merged.socialLoginEnabled ||
    merged.googleLoginEnabled ||
    merged.openidLoginEnabled ||
    (merged.openidProviders?.length ?? 0) > 0 ||
    (merged.samlProviders?.length ?? 0) > 0 ||
    merged.samlLoginEnabled;

  return merged;
}

const BRANDING_FIELDS = [
  'title',
  'subtitle',
  'logoUrl',
  'loginLogoUrl',
  'adminLogoUrl',
  'primaryColor',
  'secondaryColor',
  'backgroundColor',
  'backgroundGradientEnd',
  'backgroundGradientDirection',
  'backgroundImageUrl',
  'footerText',
  'loginLayout',
  'loginWordmarkUrl',
];

function buildBrandingConfig(appConfig) {
  const branding = appConfig?.branding;
  if (!branding || typeof branding !== 'object') {
    return undefined;
  }
  const out = {};
  for (const f of BRANDING_FIELDS) {
    if (typeof branding[f] === 'string' && branding[f].length > 0) {
      out[f] = branding[f];
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildWebSearchConfig(appConfig) {
  const ws = appConfig?.webSearch;
  if (!ws) {
    return undefined;
  }
  const { searchProvider, scraperProvider, rerankerType } = ws;
  if (!searchProvider && !scraperProvider && !rerankerType) {
    return undefined;
  }
  return {
    ...(searchProvider && { searchProvider }),
    ...(scraperProvider && { scraperProvider }),
    ...(rerankerType && { rerankerType }),
  };
}

function buildCloudFrontStartupConfig() {
  const config = getCloudFrontConfig();
  if (
    config?.imageSigning !== 'cookies' ||
    !config.domain ||
    !config.cookieDomain ||
    !config.privateKey ||
    !config.keyPairId
  ) {
    return undefined;
  }

  return {
    cookieRefresh: {
      endpoint: '/api/auth/cloudfront/refresh',
      domain: config.domain,
    },
  };
}

router.get('/', async function (req, res) {
  try {
    const preLoginPayload = buildPreLoginPayload();
    const publicSharePayload = buildPublicSharePayload();
    const rum = getRumConfig();

    if (!req.user) {
      const tenantId = getTenantId();
      const baseConfig = await getAppConfig(tenantId ? { tenantId } : {});
      const mergedPayload = mergeSharedSSOConfig(preLoginPayload, baseConfig);
      /* `openidReuseTokens` é campo pós-login no upstream; a sobreposição do banco não o
       * devolve para quem ainda não entrou. */
      delete mergedPayload.openidReuseTokens;

      /** @type {Partial<TStartupConfig>} */
      const payload = {
        /* Upstream v0.8.7 deixou de expor o recorte de share aqui (`?context=share`):
         * o ShareView anônimo recebe esses campos por `/api/share/:shareId/config`,
         * depois da checagem de acesso ao link. */
        ...mergedPayload,
        socialLogins: baseConfig?.registration?.socialLogins ?? defaultSocialLogins,
        turnstile: baseConfig?.turnstileConfig,
        ...(rum ? { rum } : {}),
      };

      const interfaceConfig = baseConfig?.interfaceConfig;
      const buildInfoDisabled = interfaceConfig?.buildInfo === false;
      if (interfaceConfig?.privacyPolicy || interfaceConfig?.termsOfService || buildInfoDisabled) {
        payload.interface = {};
        if (interfaceConfig.privacyPolicy) {
          payload.interface.privacyPolicy = interfaceConfig.privacyPolicy;
        }
        if (interfaceConfig.termsOfService) {
          payload.interface.termsOfService = interfaceConfig.termsOfService;
        }
        if (buildInfoDisabled) {
          payload.interface.buildInfo = false;
        }
      }

      const unauthBuildInfo = buildBuildInfoPayload(interfaceConfig);
      if (unauthBuildInfo) {
        payload.buildInfo = unauthBuildInfo;
      }

      const branding = buildBrandingConfig(baseConfig);
      if (branding) {
        payload.branding = branding;
      }

      return res.status(200).send(payload);
    }

    const appConfig = await getAppConfig(getAppConfigOptionsFromUser(req.user));
    const codeEnvironmentDecisionVersion = resolveCodeEnvironmentDecisionVersion(
      process.env.CODE_ENVIRONMENT_DECISION_VERSION,
    );
    const codeEnvironmentMoveCapabilities = resolveCodeEnvironmentMoveCapabilities(appConfig);
    const codeEnvironmentTransitionVersion = resolveCodeEnvironmentTransitionVersion(appConfig);

    const endpointsDropParamsMap = getEndpointsDropParamsMap(appConfig?.endpoints);

    const mergedPayload = mergeSharedSSOConfig(
      { ...preLoginPayload, ...buildPostLoginPayload() },
      appConfig,
    );
    const balanceConfig = getBalanceConfig(appConfig);
    const cloudFront = buildCloudFrontStartupConfig();
    const langfuseFanoutEnabled = isLangfuseFanoutEnabled();
    const langfuseConnectionAvailable = isLangfuseConnectionAvailable();
    let langfuseConnectionAccess = false;

    if (langfuseConnectionAvailable) {
      try {
        const userId = req.user.id ?? req.user._id?.toString();
        if (userId) {
          const capabilityUser = {
            id: userId,
            role: req.user.role ?? '',
            tenantId: req.user.tenantId,
            idOnTheSource: req.user.idOnTheSource ?? null,
          };
          const hasAdminAccess = await hasCapability(
            capabilityUser,
            SystemCapabilities.ACCESS_ADMIN,
          );
          if (hasAdminAccess) {
            langfuseConnectionAccess = await hasConfigCapability(capabilityUser, 'langfuse');
          }
        }
      } catch (err) {
        logger.warn(`[config] Langfuse capability check failed: ${err.message}`);
      }
    }

    /** @type {TStartupConfig} */
    const payload = {
      ...mergedPayload,
      ...publicSharePayload,
      /* `buildPostLoginPayload()` já entrou em `mergedPayload` (antes do merge do banco,
       * para que `openidReuseTokens` do painel prevaleça); não reespalhar aqui. */
      sharedLinksSnapshotFilesEnabled: sharedLinksEnabled && isFileSnapshotEnabled(appConfig),
      socialLogins: appConfig?.registration?.socialLogins ?? defaultSocialLogins,
      interface: appConfig?.interfaceConfig,
      titleGenerationTiming: resolveTitleTiming({
        appConfig,
        endpoint: EModelEndpoint.agents,
      }),
      turnstile: appConfig?.turnstileConfig,
      modelSpecs: await filterModelSpecsByAccess(
        sanitizeModelSpecs(excludeHiddenModelSpecs(appConfig?.modelSpecs)),
        {
          id: req.user.id,
          role: req.user.role,
          tenantId: req.user.tenantId,
        },
      ),
      balance: balanceConfig,
      bundlerURL: process.env.SANDPACK_BUNDLER_URL,
      staticBundlerURL: process.env.SANDPACK_STATIC_BUNDLER_URL,
      sharePointFilePickerEnabled,
      sharePointBaseUrl: process.env.SHAREPOINT_BASE_URL,
      sharePointPickerGraphScope: process.env.SHAREPOINT_PICKER_GRAPH_SCOPE,
      sharePointPickerSharePointScope: process.env.SHAREPOINT_PICKER_SHAREPOINT_SCOPE,
      conversationImportMaxFileSize: process.env.CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES
        ? parseInt(process.env.CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES, 10)
        : 0,
      langfuseFanoutEnabled,
      langfuseConnectionAccess,
      insightsEnabled: isEnabled(process.env.ENABLE_INSIGHTS),
      compactionEnabled: appConfig?.summarization?.enabled !== false,
      ...(codeEnvironmentDecisionVersion != null ? { codeEnvironmentDecisionVersion } : {}),
      ...codeEnvironmentMoveCapabilities,
      ...(codeEnvironmentTransitionVersion != null ? { codeEnvironmentTransitionVersion } : {}),
      ...(cloudFront ? { cloudFront } : {}),
      ...(rum ? { rum } : {}),
      fileUploadSseEnabled: isEnabled(process.env.FILE_UPLOAD_SSE_ENABLED),
      endpointsDropParamsMap: endpointsDropParamsMap,
    };

    /**
     * Moeda de exibição + taxa USD→moeda, resolvidas UMA vez por sessão.
     *
     * Tetos e custos são gravados em USD; toda superfície do chat que fala em
     * dinheiro (mensagem de bloqueio, faixa de aviso, aba Crédito) converte na
     * leitura usando este par. Entregar o par pronto, em vez de só a moeda,
     * evita o erro que já foi cometido em tela irmã: exibir "R$ 25,00" para um
     * valor de US$ 25 aplicando taxa 1 implícita. Quando não há taxa
     * disponível para a moeda configurada, `resolveCostDisplay` degrada a
     * MOEDA para USD — nunca a taxa para 1.
     */
    try {
      payload.costTracking = await resolveCostDisplay(appConfig, logger);
    } catch (costErr) {
      logger.warn('[/api/config] falha ao resolver a moeda de exibição; usando USD', costErr);
      payload.costTracking = { currency: 'USD', usdRate: 1 };
    }

    const webSearch = buildWebSearchConfig(appConfig);
    if (webSearch) {
      payload.webSearch = webSearch;
    }

    const branding = buildBrandingConfig(appConfig);
    if (branding) {
      payload.branding = branding;
    }

    const buildInfo = buildBuildInfoPayload(appConfig?.interfaceConfig);
    if (buildInfo) {
      payload.buildInfo = buildInfo;
    }

    const adminPanelURL = process.env.ADMIN_PANEL_URL;
    if (adminPanelURL || !payload.allowAccountDeletion) {
      try {
        const userId = req.user.id ?? req.user._id?.toString();
        if (userId) {
          const hasAdminAccess = await hasCapability(
            { id: userId, role: req.user.role ?? '', tenantId: req.user.tenantId },
            SystemCapabilities.ACCESS_ADMIN,
          );
          if (hasAdminAccess && adminPanelURL) {
            payload.adminPanelURL = adminPanelURL;
          }
          if (hasAdminAccess && !payload.allowAccountDeletion) {
            payload.allowAccountDeletion = true;
          }
        }
      } catch (err) {
        logger.warn(`[config] ACCESS_ADMIN capability check failed: ${err.message}`);
      }
    }

    return res.status(200).send(payload);
  } catch (err) {
    logger.error('Error in startup config', err);
    return res.status(500).send({ error: err.message });
  }
});

module.exports = router;
module.exports.buildBrandingConfig = buildBrandingConfig;
