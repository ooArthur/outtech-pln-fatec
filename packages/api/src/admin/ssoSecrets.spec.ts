import {
  isSsoSecretPath,
  isEncryptedSsoSecret,
  encryptSsoSecret,
  decryptSsoSecret,
  encryptSsoSecretFields,
  encryptSsoSecrets,
  redactSsoSecrets,
} from './ssoSecrets';

describe('SSO config secrets', () => {
  describe('isSsoSecretPath', () => {
    it('flags SSO secret paths', () => {
      expect(isSsoSecretPath('ssoProviders.openId.clientSecret')).toBe(true);
      expect(isSsoSecretPath('ssoProviders.openId.sessionSecret')).toBe(true);
      expect(isSsoSecretPath('ssoProviders.google.clientSecret')).toBe(true);
      expect(isSsoSecretPath('ssoProviders.saml.sessionSecret')).toBe(true);
    });

    it('ignores non-secret paths', () => {
      expect(isSsoSecretPath('ssoProviders.openId.clientId')).toBe(false);
      expect(isSsoSecretPath('ssoProviders.openId.issuer')).toBe(false);
      expect(isSsoSecretPath('interface.modelSelect')).toBe(false);
    });
  });

  describe('encrypt/decrypt round-trip', () => {
    it('encrypts to a v3 envelope and decrypts back', () => {
      const plaintext = 'super-secret~value.123';
      const encrypted = encryptSsoSecret(plaintext);
      expect(typeof encrypted).toBe('string');
      expect(encrypted).not.toBe(plaintext);
      expect(isEncryptedSsoSecret(encrypted)).toBe(true);
      expect(decryptSsoSecret(encrypted)).toBe(plaintext);
    });

    it('is idempotent — does not double-encrypt', () => {
      const once = encryptSsoSecret('abc');
      const twice = encryptSsoSecret(once);
      expect(twice).toBe(once);
      expect(decryptSsoSecret(twice)).toBe('abc');
    });

    it('passes through empty and non-string values on encrypt', () => {
      expect(encryptSsoSecret('')).toBe('');
      expect(encryptSsoSecret(undefined)).toBeUndefined();
      expect(encryptSsoSecret(null)).toBeNull();
      expect(encryptSsoSecret(42)).toBe(42);
    });

    it('returns legacy cleartext unchanged on decrypt (pre-migration)', () => {
      expect(decryptSsoSecret('plain-legacy-secret')).toBe('plain-legacy-secret');
      expect(decryptSsoSecret('')).toBe('');
      expect(decryptSsoSecret(undefined)).toBeUndefined();
    });

    /* Diferença deliberada para o `resolveConfigSecret` do upstream: segredo de SSO não
     * resolve `${VAR}`, senão quem controla o emissor recebe a variável de ambiente na
     * troca do código. */
    it('does not resolve ${ENV_VAR} placeholders', () => {
      process.env.SSO_SECRET_PLACEHOLDER_SPEC = 'do-not-leak';
      expect(decryptSsoSecret('${SSO_SECRET_PLACEHOLDER_SPEC}')).toBe(
        '${SSO_SECRET_PLACEHOLDER_SPEC}',
      );
      delete process.env.SSO_SECRET_PLACEHOLDER_SPEC;
    });
  });

  describe('encryptSsoSecretFields', () => {
    it('encrypts only the sensitive dotted entries', () => {
      const out = encryptSsoSecretFields({
        'ssoProviders.openId.clientSecret': 'shhh',
        'ssoProviders.openId.clientId': 'public-id',
        'ssoProviders.openId.issuer': 'https://issuer/v2.0',
      });
      expect(isEncryptedSsoSecret(out['ssoProviders.openId.clientSecret'])).toBe(true);
      expect(decryptSsoSecret(out['ssoProviders.openId.clientSecret'])).toBe('shhh');
      expect(out['ssoProviders.openId.clientId']).toBe('public-id');
      expect(out['ssoProviders.openId.issuer']).toBe('https://issuer/v2.0');
    });
  });

  describe('encryptSsoSecrets', () => {
    it('encrypts nested secret leaves without mutating the input', () => {
      const input = {
        ssoProviders: {
          openId: { clientId: 'id', clientSecret: 'shhh', sessionSecret: 'sess' },
          google: { clientSecret: 'g-secret' },
        },
      };
      const out = encryptSsoSecrets(input);
      expect(input.ssoProviders.openId.clientSecret).toBe('shhh');
      expect(isEncryptedSsoSecret(out.ssoProviders.openId.clientSecret)).toBe(true);
      expect(isEncryptedSsoSecret(out.ssoProviders.openId.sessionSecret)).toBe(true);
      expect(isEncryptedSsoSecret(out.ssoProviders.google.clientSecret)).toBe(true);
      expect(out.ssoProviders.openId.clientId).toBe('id');
      expect(decryptSsoSecret(out.ssoProviders.openId.clientSecret)).toBe('shhh');
    });

    it('is a no-op when no sensitive paths are present', () => {
      const input = { interface: { modelSelect: true } };
      expect(encryptSsoSecrets(input)).toEqual(input);
    });
  });

  describe('redactSsoSecrets', () => {
    it('blanks configured secrets and leaves other fields intact', () => {
      const config = {
        ssoProviders: {
          openId: {
            clientId: 'id',
            clientSecret: encryptSsoSecret('shhh') as string,
            issuer: 'https://issuer/v2.0',
          },
        },
      };
      const out = redactSsoSecrets(config);
      expect(out.ssoProviders.openId.clientSecret).toBe('');
      expect(out.ssoProviders.openId.clientId).toBe('id');
      expect(out.ssoProviders.openId.issuer).toBe('https://issuer/v2.0');
    });

    it('leaves an unset secret empty and does not invent the field', () => {
      const config = { ssoProviders: { openId: { clientId: 'id' } } };
      const out = redactSsoSecrets(config) as typeof config;
      expect('clientSecret' in out.ssoProviders.openId).toBe(false);
      expect(out.ssoProviders.openId.clientId).toBe('id');
    });
  });

  describe('openIdProviders secret handling', () => {
    const providers = [
      { id: 'tnb', name: 'TNB', clientSecret: 'plain-secret-1' },
      { id: 'tenante', name: 'Tenante', clientSecret: 'plain-secret-2' },
    ];

    it('flags indexed provider clientSecret paths as sensitive', () => {
      expect(isSsoSecretPath('ssoProviders.openIdProviders.0.clientSecret')).toBe(true);
      expect(isSsoSecretPath('ssoProviders.openIdProviders.12.clientSecret')).toBe(true);
      expect(isSsoSecretPath('ssoProviders.openIdProviders.0.clientId')).toBe(false);
    });

    it('encrypts clientSecret of each item when the whole array is patched', () => {
      const out = encryptSsoSecretFields({
        'ssoProviders.openIdProviders': providers,
      });
      const list = out['ssoProviders.openIdProviders'] as Array<{ clientSecret: string }>;
      expect(isEncryptedSsoSecret(list[0].clientSecret)).toBe(true);
      expect(isEncryptedSsoSecret(list[1].clientSecret)).toBe(true);
    });

    it('encrypts provider secrets inside nested overrides (PUT/YAML import)', () => {
      const out = encryptSsoSecrets({
        ssoProviders: { openIdProviders: providers },
      });
      expect(isEncryptedSsoSecret(out.ssoProviders.openIdProviders[0].clientSecret)).toBe(true);
    });

    it('redacts provider secrets before returning config to the admin', () => {
      const encrypted = encryptSsoSecrets({
        ssoProviders: { openIdProviders: providers },
      });
      const redacted = redactSsoSecrets(encrypted);
      expect(redacted.ssoProviders.openIdProviders[0].clientSecret).toBe('');
      expect(redacted.ssoProviders.openIdProviders[0].id).toBe('tnb');
    });
  });
});
