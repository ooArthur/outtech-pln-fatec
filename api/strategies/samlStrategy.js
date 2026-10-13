const fs = require('fs');
const path = require('path');
const passport = require('passport');
const { createHash } = require('node:crypto');
const { ErrorTypes } = require('librechat-data-provider');
const { hashToken, logger } = require('@librechat/data-schemas');
const { Strategy: SamlStrategy } = require('@node-saml/passport-saml');
const {
  getBalanceConfig,
  isEmailDomainAllowed,
  getAvatarFileStrategy,
  getAvatarSaveParams,
  resolveAppConfigForUser,
  resolveSamlProviders,
  resolveSamlSubject,
  isSingleTenantMode,
  TRANSIENT_SAML_NAME_ID_FORMAT,
} = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { resizeAvatar } = require('~/server/services/Files/images/avatar');
const {
  findUser,
  createUser,
  updateUser,
  setUserTenantId,
  claimSamlIdentity,
} = require('~/models');
const { getAppConfig } = require('~/server/services/Config');
const { deriveTenantFromEmail } = require('~/server/utils/tenantDomains');
const paths = require('~/config/paths');

let crypto;
try {
  crypto = require('node:crypto');
} catch (err) {
  logger.error('[samlStrategy] crypto support is disabled!', err);
}

/**
 * Retrieves the certificate content from the given value.
 *
 * This function determines whether the provided value is a certificate string (RFC7468 format or
 * base64-encoded without a header) or a valid file path. If the value matches one of these formats,
 * the certificate content is returned. Otherwise, an error is thrown.
 *
 * @see https://github.com/node-saml/node-saml/tree/master?tab=readme-ov-file#configuration-option-idpcert
 * @param {string} value - The certificate string or file path.
 * @returns {string} The certificate content if valid.
 * @throws {Error} If the value is not a valid certificate string or file path.
 */
function getCertificateContent(value) {
  if (typeof value !== 'string') {
    throw new Error('Invalid input: SAML_CERT must be a string.');
  }

  // Check if it's an RFC7468 formatted PEM certificate
  const pemRegex = new RegExp(
    '-----BEGIN (CERTIFICATE|PUBLIC KEY)-----\n' + // header
      '([A-Za-z0-9+/=]{64}\n)+' + // base64 content (64 characters per line)
      '[A-Za-z0-9+/=]{1,64}\n' + //  base64 content (last line)
      '-----END (CERTIFICATE|PUBLIC KEY)-----', // footer
  );
  if (pemRegex.test(value)) {
    logger.info('[samlStrategy] Detected RFC7468-formatted certificate string.');
    return value;
  }

  // Check if it's a Base64-encoded certificate (no header)
  if (/^[A-Za-z0-9+/=]+$/.test(value) && value.length % 4 === 0) {
    logger.info('[samlStrategy] Detected base64-encoded certificate string (no header).');
    return value;
  }

  // Check if file exists and is readable
  const certPath = path.normalize(path.isAbsolute(value) ? value : path.join(paths.root, value));
  if (fs.existsSync(certPath) && fs.statSync(certPath).isFile()) {
    try {
      logger.info(`[samlStrategy] Loading certificate from file: ${certPath}`);
      return fs.readFileSync(certPath, 'utf8').trim();
    } catch (error) {
      throw new Error(`Error reading certificate file: ${error.message}`);
    }
  }

  throw new Error('Invalid cert: SAML_CERT must be a valid file path or certificate string.');
}

/** @type {Map<string, { provider: import('@librechat/api').NormalizedSamlProvider, strategyName: string }>} */
const providerRegistry = new Map();
let registryFingerprint = null;
let refreshPromise = null;

function computeFingerprint(providers) {
  return createHash('sha256').update(JSON.stringify(providers)).digest('hex');
}

/**
 * @param {object} profile
 * @param {string|undefined} providerClaim - claim key from the provider config (already env-fallback resolved)
 * @param {string} defaultKey
 */
function getSamlClaim(profile, providerClaim, defaultKey) {
  if (providerClaim) {
    return profile[providerClaim] ?? profile[defaultKey];
  }
  return profile[defaultKey];
}

/**
 * O Name ID pode ser um e-mail (UPN, padrão do Entra) ou um identificador
 * opaco. Só o primeiro formato pode ser comparado com o campo `email`.
 * @param {unknown} value
 */
function isEmailLike(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

const getEmail = (profile, claims) => getSamlClaim(profile, claims?.email, 'email');
const getUserName = (profile, claims) => getSamlClaim(profile, claims?.username, 'username');
const getGivenName = (profile, claims) => getSamlClaim(profile, claims?.givenName, 'given_name');
const getFamilyName = (profile, claims) => getSamlClaim(profile, claims?.familyName, 'family_name');
const getPicture = (profile, claims) => getSamlClaim(profile, claims?.picture, 'picture');

const resizeIdentityProviderAvatar = async (url, userId) => {
  if (!url) {
    return null;
  }

  try {
    return await resizeAvatar({ userId, input: url });
  } catch (error) {
    logger.error('[samlStrategy] Failed to process identity-provider avatar', error);
    return null;
  }
};

/**
 * Determines the full name of a user based on SAML profile and provider claims.
 *
 * @param {Object} profile - The user profile object from SAML Connect
 * @param {Object} claims - The claims mapping from the provider config
 * @returns {string} The determined full name of the user
 */
function getFullName(profile, claims) {
  if (claims?.name) {
    logger.debug(`[samlStrategy] Using name claim: ${claims.name}`);
    return profile[claims.name];
  }

  const givenName = getGivenName(profile, claims);
  const familyName = getFamilyName(profile, claims);

  if (givenName && familyName) {
    return `${givenName} ${familyName}`;
  }

  if (givenName) {
    return givenName;
  }
  if (familyName) {
    return familyName;
  }

  return getUserName(profile, claims) || getEmail(profile, claims);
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
 * Creates a SAML authentication callback for a specific provider.
 *
 * Os logs não levam NameID, e-mail nem atributos do perfil (endurecimento do upstream, v0.8.8):
 * o suporte localiza a conta pelo `_id` e o provedor pelo `id`.
 *
 * @param {import('@librechat/api').NormalizedSamlProvider} provider
 * @param {boolean} [existingUsersOnly=false] - If true, only existing users will be authenticated.
 * @param {boolean} [requireDomainForAdoption=false] - If true, a login that matches an existing
 *   account only by email (no NameID bound yet) is refused. Set for providers without `emailDomains`
 *   when several SAML providers are active in multi-tenant mode.
 * @returns {Function} The SAML callback function for passport.
 */
function createSamlCallback(provider, existingUsersOnly = false, requireDomainForAdoption = false) {
  return async (profile, done) => {
    try {
      /* NameID presente e não transitório; emissor conferido com o IdP DESTE provedor. */
      const subject = resolveSamlSubject(profile, provider.idpIssuer);
      if (subject.error) {
        logger.warn(
          `[samlStrategy] Rejected SAML subject for provider "${provider.id}": ${subject.error}`,
        );
        return done(null, false, { message: ErrorTypes.AUTH_FAILED });
      }
      const { nameID } = subject;
      logger.info(`[samlStrategy] SAML authentication received for provider "${provider.id}"`);

      const claims = provider.claims;
      const userEmail = getEmail(profile, claims) || '';

      const baseConfig = await getAppConfig({ baseOnly: true });

      if (provider.emailDomains.length > 0) {
        const domain = userEmail.split('@')[1]?.toLowerCase() ?? '';
        if (!provider.emailDomains.includes(domain)) {
          logger.error(
            `[samlStrategy] Blocked - email domain not allowed for provider "${provider.id}"`,
          );
          return done(null, false, { message: 'Email domain not allowed' });
        }
      }

      if (!isEmailDomainAllowed(userEmail, baseConfig?.registration?.allowedDomains)) {
        logger.error(
          '[samlStrategy] Authentication blocked because the email domain is not allowed',
        );
        return done(null, false, { message: 'Email domain not allowed' });
      }

      let user = await findUser({ samlId: nameID, samlProviderId: provider.id });
      /** Conta achada só pelo e-mail da asserção (ou pelo NameID como e-mail), sem NameID vinculado. */
      let matchedByEmailOnly = false;
      if (!user && provider.isDefault) {
        /** Legacy users (pre multi-IdP) have no samlProviderId; they belong to the default provider. */
        const legacy = await findUser({ samlId: nameID });
        if (legacy && !legacy.samlProviderId) {
          user = legacy;
        }
      }
      logger.info(`[samlStrategy] User ${user ? 'found' : 'not found'} by SAML identity`);

      if (!user) {
        user = await findUser({ email: userEmail });
        matchedByEmailOnly = Boolean(user);
        logger.info(`[samlStrategy] User ${user ? 'found' : 'not found'} by SAML email claim`);
      }

      /**
       * Último ponto de contato com uma conta provisionada por SCIM.
       *
       * O Entra manda o `userPrincipalName` como Name ID e o `mail` como claim
       * de e-mail, e o SCIM grava o `userName` (= UPN) no campo `email`. Quando
       * os dois atributos divergem — comum quando o UPN é abreviado — o fallback
       * acima compara `mail` contra UPN, não casa, e a pessoa ganha uma segunda
       * conta: a provisionada fica com os grupos e o tenant, a nova fica com o
       * acesso. O UPN da asserção é o único valor que as duas pontas têm em
       * comum.
       *
       * Restrito a Name ID em forma de e-mail: identificadores opacos (o outro
       * formato usual de Name ID) não têm o que casar, e consultá-los contra
       * `email` só produziria acoplamento sem efeito.
       */
      if (!user && isEmailLike(nameID)) {
        user = await findUser({ email: nameID });
        matchedByEmailOnly = Boolean(user);
        logger.info(`[samlStrategy] User ${user ? 'found' : 'not found'} by Name ID as email`);
      }

      if (user && user.provider !== 'saml') {
        /**
         * Duas situações muito diferentes caem aqui, e o log precisa separá-las:
         *
         * 1. A conta pertence mesmo a outro método de login (a pessoa entrou por
         *    Google/OIDC antes). Recusar é o comportamento correto.
         * 2. A conta foi PROVISIONADA (SCIM) com o método errado e nunca
         *    autenticou por lugar nenhum. Aqui a recusa é efeito de configuração
         *    — e atinge todos os usuários do tenant de uma vez.
         *
         * O que distingue os casos é a credencial vinculada: quem realmente
         * logou por outro provider tem `<provider>Id` preenchido; quem só foi
         * provisionado, não.
         */
        const credentialField = `${user.provider}Id`;
        const neverAuthenticated = !user[credentialField];

        logger.warn(
          `[samlStrategy] Login recusado para o usuário ${user._id}: a conta existe com ` +
            `provider "${user.provider}" e esta estratégia aceita apenas "saml".` +
            (neverAuthenticated
              ? ` A conta não tem ${credentialField}, ou seja, nunca autenticou por ` +
                `"${user.provider}" — indício de provisionamento com o método errado. ` +
                `Ajuste SCIM_USER_PROVIDER=saml no deploy e corrija as contas já criadas.`
              : ''),
        );
        return done(null, false, {
          message: ErrorTypes.AUTH_FAILED,
        });
      }

      if (
        user &&
        user.provider === 'saml' &&
        user.samlProviderId &&
        user.samlProviderId !== provider.id
      ) {
        logger.error(
          `[samlStrategy] Cross-IdP takeover blocked: user ${user._id} belongs to provider "${user.samlProviderId}", attempted login via "${provider.id}"`,
        );
        return done(null, false, {
          message: ErrorTypes.AUTH_FAILED,
        });
      }

      if (user && user.provider === 'saml' && !user.samlProviderId && !provider.isDefault) {
        logger.error(
          `[samlStrategy] Legacy SAML user adoption blocked: user ${user._id} has no samlProviderId and can only be adopted by the default provider, attempted login via non-default provider "${provider.id}"`,
        );
        return done(null, false, {
          message: ErrorTypes.AUTH_FAILED,
        });
      }

      /**
       * Multiempresa com mais de um IdP e provedor sem `emailDomains`: o IdP afirma qualquer e-mail,
       * e a conta de OUTRA empresa (provisionada por SCIM, ainda sem NameID) seria adotada só por
       * ele. Sem os domínios do provedor não há como saber que este IdP responde por aquele
       * e-mail, então a adoção por e-mail é recusada; quem já tem o NameID vinculado entra normal.
       */
      if (requireDomainForAdoption && matchedByEmailOnly && user && !user.samlId) {
        logger.error(
          `[samlStrategy] Adoption by email blocked for user ${user._id}: provider "${provider.id}" has no emailDomains and several SAML providers are active in multi-tenant mode. Set emailDomains on the provider.`,
        );
        return done(null, false, {
          message: ErrorTypes.AUTH_FAILED,
        });
      }

      /**
       * Vínculo do NameID (upstream v0.8.8), dentro do provedor: a conta achada por e-mail (ou
       * pelo NameID como e-mail) que já está vinculada a OUTRO NameID não é adotada — o e-mail
       * da asserção não basta para trocar o vínculo. A troca de provedor foi recusada acima.
       */
      if (user?.samlId && user.samlId !== nameID) {
        logger.warn(
          `[samlStrategy] Refused SAML login with a different NameID for user ${user._id} via provider "${provider.id}"`,
        );
        return done(null, false, {
          message: ErrorTypes.AUTH_FAILED,
        });
      }

      const appConfig = user?.tenantId
        ? await resolveAppConfigForUser(getAppConfig, user)
        : baseConfig;

      if (!isEmailDomainAllowed(userEmail, appConfig?.registration?.allowedDomains)) {
        logger.error('[samlStrategy] Authentication blocked by the tenant email-domain policy');
        return done(null, false, { message: 'Email domain not allowed' });
      }

      const fullName = getFullName(profile, claims);

      const username = convertToUsername(
        getUserName(profile, claims) || getGivenName(profile, claims) || getEmail(profile, claims),
      );
      const lastLogin = new Date();

      if (!user) {
        if (existingUsersOnly) {
          logger.error('[samlStrategy] Admin auth blocked because the user does not exist');
          return done(null, false, { message: 'User does not exist' });
        }

        user = {
          provider: 'saml',
          samlId: nameID,
          samlProviderId: provider.id,
          username,
          email: userEmail,
          emailVerified: true,
          name: fullName,
          lastLogin,
        };

        const derivedTenant = deriveTenantFromEmail(userEmail);
        if (derivedTenant) {
          user.tenantId = derivedTenant;
        }

        const balanceConfig = getBalanceConfig(appConfig);
        user = await createUser(user, balanceConfig, true, true);
      } else {
        /**
         * Vínculo atômico do upstream: só grava enquanto a conta continuar sem NameID ou com o
         * mesmo — de dois primeiros logins concorrentes com NameIDs diferentes, um perde. O
         * provedor e o último login vão no mesmo `$set` (a troca de provedor já foi recusada).
         */
        user = await claimSamlIdentity(user._id, nameID, {
          username,
          name: fullName,
          samlProviderId: provider.id,
          lastLogin,
        });
        if (!user) {
          logger.warn('[samlStrategy] Refused a concurrent SAML identity binding');
          return done(null, false, { message: ErrorTypes.AUTH_FAILED });
        }

        if (!user.tenantId) {
          const derivedTenant = deriveTenantFromEmail(user.email);
          if (derivedTenant) {
            /**
             * Mantém no objeto em memória para que esta sessão já seja
             * tenant-aware, e persiste por `setUserTenantId` — o `claimSamlIdentity` e o
             * `updateUser` do avatar NÃO conseguem gravar tenantId: o guarda de isolamento
             * tira o campo do `$set` quando não há contexto de tenant ativo, que
             * é sempre o caso neste ponto pré-autenticação. `setUserTenantId`
             * roda dentro de `runAsSystem`.
             */
            user.tenantId = derivedTenant;
            await setUserTenantId(user._id, derivedTenant);
          }
        }
      }

      const picture = getPicture(profile, claims);
      if (picture && !user.avatar?.includes('manual=true')) {
        const userId = user._id.toString();
        const imageBuffer = await resizeIdentityProviderAvatar(picture, userId);
        if (imageBuffer) {
          let fileName;
          if (crypto) {
            fileName = (await hashToken(nameID)) + '.png';
          } else {
            fileName = userId + '.png';
          }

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
          user = await updateUser(user._id, user);
        }
      }

      logger.info(`[samlStrategy] Login success for user: ${user._id}`);

      done(null, user);
    } catch (err) {
      logger.error('[samlStrategy] Login failed', err);
      done(err);
    }
  };
}

/**
 * Configuração base de um provedor, compartilhada pela estratégia dele e pela `samlAdmin`
 * (provedor padrão). Recusa formato de NameID transitório: o vínculo da conta depende de um
 * NameID estável.
 * @param {import('@librechat/api').NormalizedSamlProvider} provider
 * @returns {object} The SAML configuration object.
 */
function buildSamlStrategyConfig(provider) {
  const identifierFormat = provider.nameIdFormat;
  if (identifierFormat === TRANSIENT_SAML_NAME_ID_FORMAT) {
    throw new Error('SAML_NAME_ID_FORMAT must provide a stable, non-transient identifier');
  }
  return {
    entryPoint: provider.entryPoint,
    issuer: provider.issuer,
    idpCert: getCertificateContent(provider.cert),
    wantAssertionsSigned: process.env.SAML_USE_AUTHN_RESPONSE_SIGNED === 'true' ? false : true,
    wantAuthnResponseSigned: process.env.SAML_USE_AUTHN_RESPONSE_SIGNED === 'true' ? true : false,
    ...(identifierFormat ? { identifierFormat } : {}),
  };
}

/**
 * Registers a passport strategy per resolved provider, unregistering removed
 * ones. The default provider keeps the legacy strategy name `saml` and drives
 * `samlAdmin`.
 * @param {import('@librechat/api').NormalizedSamlProvider[]} providers
 * @param {string} [fingerprint]
 * @returns {boolean} whether at least one provider registered.
 */
function registerSamlProviders(providers, fingerprint) {
  /** Só multiempresa com mais de um IdP: com um IdP só, o fluxo SCIM + primeiro login segue. */
  const multiIdpMultiTenant = providers.length > 1 && !isSingleTenantMode();
  const needsDomainForAdoption = (provider) =>
    multiIdpMultiTenant && provider.emailDomains.length === 0;
  const nextIds = new Set(providers.map((p) => p.id));
  for (const [id, entry] of providerRegistry) {
    if (!nextIds.has(id)) {
      passport.unuse(entry.strategyName);
      providerRegistry.delete(id);
    }
  }

  let registered = 0;
  let defaultProvider = null;
  for (const provider of providers) {
    try {
      const config = {
        ...buildSamlStrategyConfig(provider),
        callbackUrl: provider.callbackUrl,
      };
      passport.use(
        provider.strategyName,
        new SamlStrategy(
          config,
          createSamlCallback(provider, false, needsDomainForAdoption(provider)),
        ),
      );
      providerRegistry.set(provider.id, { provider, strategyName: provider.strategyName });
      if (provider.isDefault) {
        defaultProvider = provider;
      }
      registered += 1;
      logger.info(`[samlStrategy] Registered SAML provider "${provider.id}"`);
    } catch (err) {
      logger.error(`[samlStrategy] Failed to configure provider "${provider.id}"`, err);
    }
  }

  if (defaultProvider) {
    setupSamlAdmin(defaultProvider, needsDomainForAdoption(defaultProvider));
  }
  registryFingerprint = fingerprint ?? computeFingerprint(providers);
  return registered > 0;
}

async function setupSaml() {
  try {
    const dbConfig = await getAppConfig({}).catch(() => null);
    const providers = resolveSamlProviders(dbConfig?.ssoProviders, process.env);
    if (providers.length === 0) {
      logger.info('[samlStrategy] SAML not configured, skipping setup');
      return false;
    }
    return registerSamlProviders(providers, computeFingerprint(providers));
  } catch (err) {
    logger.error('[samlStrategy]', err);
    return false;
  }
}

async function refreshSamlProviders() {
  if (refreshPromise) {
    return refreshPromise;
  }
  refreshPromise = (async () => {
    try {
      const dbConfig = await getAppConfig({}).catch(() => null);
      const providers = resolveSamlProviders(dbConfig?.ssoProviders, process.env);
      const fingerprint = computeFingerprint(providers);
      if (fingerprint === registryFingerprint) {
        return;
      }
      registerSamlProviders(providers, fingerprint);
      logger.info(`[samlStrategy] Reloaded ${providers.length} SAML provider(s)`);
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

function getSamlProvider(providerId) {
  const entry = providerRegistry.get(providerId);
  if (!entry) {
    return null;
  }
  return { strategyName: entry.strategyName, provider: entry.provider };
}

/**
 * Sets up the SAML strategy specifically for admin authentication.
 * Rejects users that don't already exist.
 * @param {import('@librechat/api').NormalizedSamlProvider} defaultProvider
 * @param {boolean} [requireDomainForAdoption]
 */
function setupSamlAdmin(defaultProvider, requireDomainForAdoption = false) {
  try {
    const samlAdminConfig = {
      ...buildSamlStrategyConfig(defaultProvider),
      callbackUrl: `${process.env.DOMAIN_SERVER}/api/admin/oauth/saml/callback`,
    };
    passport.use(
      'samlAdmin',
      new SamlStrategy(
        samlAdminConfig,
        createSamlCallback(defaultProvider, true, requireDomainForAdoption),
      ),
    );
    logger.info('[samlStrategy] Admin SAML strategy registered.');
  } catch (err) {
    logger.error('[samlStrategy] setupSamlAdmin', err);
  }
}

module.exports = {
  setupSaml,
  refreshSamlProviders,
  getSamlProvider,
  registerSamlProviders,
  getCertificateContent,
};
