const { Strategy: GoogleStrategy } = require('passport-google-oauth20');
const { logger } = require('@librechat/data-schemas');
const { decryptSsoSecret, createOAuthStateStore } = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');
const socialLogin = require('./socialLogin');

const getProfileDetails = ({ profile }) => ({
  email: profile.emails[0].value,
  id: profile.id,
  avatarUrl: profile.photos[0].value,
  username: profile.name.givenName,
  name: `${profile.name.givenName}${profile.name.familyName ? ` ${profile.name.familyName}` : ''}`,
  emailVerified: profile.emails[0].verified,
});

const googleLogin = socialLogin('google', getProfileDetails);
const googleAdminLogin = socialLogin('google', getProfileDetails, { existingUsersOnly: true });

/**
 * Resolves Google OAuth credentials, preferring the admin-panel config stored in
 * the database (`ssoProviders.google`) over environment variables — mirroring the
 * OpenID strategy. The DB `clientSecret` is stored encrypted (`v3:`) and is
 * decrypted here; `decryptSsoSecret` tolerates cleartext/env values as-is.
 *
 * @returns {Promise<{ clientID?: string, clientSecret?: string, useDb: boolean }>}
 */
const resolveGoogleCredentials = async () => {
  const dbConfig = await getAppConfig({}).catch(() => null);
  const dbSSO = dbConfig?.ssoProviders?.google;
  const useDb = dbSSO?.enabled === true;

  const clientID = useDb && dbSSO?.clientId ? dbSSO.clientId : process.env.GOOGLE_CLIENT_ID;
  const clientSecret =
    useDb && dbSSO?.clientSecret
      ? decryptSsoSecret(dbSSO.clientSecret)
      : process.env.GOOGLE_CLIENT_SECRET;

  return { clientID, clientSecret, useDb };
};

const buildGoogleConfig = (clientID, clientSecret, callbackURL) => ({
  clientID,
  clientSecret,
  callbackURL,
  proxy: true,
});

/**
 * Builds the Google login strategy from DB or env credentials.
 * @param {Omit<import('@librechat/api').OAuthStateStoreOptions, 'provider'>} stateOptions
 * @returns {Promise<GoogleStrategy | null>} null when no credentials are configured.
 */
const googleStrategy = async (stateOptions) => {
  const { clientID, clientSecret, useDb } = await resolveGoogleCredentials();
  if (!clientID || !clientSecret) {
    logger.info('[googleStrategy] Google OAuth not configured, skipping setup');
    return null;
  }
  const callbackPath = process.env.GOOGLE_CALLBACK_URL || '/oauth/google/callback';
  const callbackURL = `${process.env.DOMAIN_SERVER}${callbackPath}`;
  logger.info('[googleStrategy] Google authentication configured', {
    source: useDb ? 'database' : 'environment',
  });
  return new GoogleStrategy(
    {
      ...buildGoogleConfig(clientID, clientSecret, callbackURL),
      store: createOAuthStateStore({ ...stateOptions, provider: 'google' }),
    },
    googleLogin,
  );
};

/**
 * Builds the Google admin login strategy (existing users only, admin callback).
 * @returns {Promise<GoogleStrategy | null>}
 */
const googleAdminStrategy = async () => {
  const { clientID, clientSecret } = await resolveGoogleCredentials();
  if (!clientID || !clientSecret) {
    return null;
  }
  const callbackURL = `${process.env.DOMAIN_SERVER}/api/admin/oauth/google/callback`;
  return new GoogleStrategy(
    buildGoogleConfig(clientID, clientSecret, callbackURL),
    googleAdminLogin,
  );
};

module.exports = googleStrategy;
module.exports.googleAdminLogin = googleAdminStrategy;
