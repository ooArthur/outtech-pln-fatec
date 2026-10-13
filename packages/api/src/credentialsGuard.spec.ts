import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { CredentialRuntimeState } from './credentials';
import { bootstrapCredentials, credentialNames, getCredentialRuntimeState } from './credentials';
import { LEGACY_CREDENTIAL_PLACEHOLDER } from './credentialsGuard';

const credentialRuntimeKey = Symbol.for('librechat.credentials.runtime');

function resetCredentialRuntime(): void {
  const runtime = globalThis as typeof globalThis &
    Record<symbol, CredentialRuntimeState | undefined>;
  delete runtime[credentialRuntimeKey];
}

const validCredentials = {
  CREDS_KEY: 'a'.repeat(64),
  CREDS_IV: 'b'.repeat(32),
  JWT_SECRET: 'c'.repeat(64),
  JWT_REFRESH_SECRET: 'd'.repeat(64),
} as const;

/**
 * Decisão 37 (merge v0.8.8): em produção as quatro credenciais vêm do ambiente — o
 * `.env.temp` é de um processo só, e com várias réplicas cada pod teria as suas. O placeholder
 * do `.env.example` antigo do AI Hub é recusado em qualquer ambiente.
 */
describe('credentials guard (AI Hub)', () => {
  const originalEnv = process.env;
  let tempDirectory: string;
  let tempFile: string;

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation();
    tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'librechat-credentials-guard-'));
    tempFile = path.join(tempDirectory, '.env.temp');
    process.env = {
      ...originalEnv,
      LIBRECHAT_TEMP_CREDENTIALS_PATH: tempFile,
    };
    for (const name of credentialNames) {
      delete process.env[name];
    }
    resetCredentialRuntime();
  });

  afterEach(() => {
    resetCredentialRuntime();
    process.env = originalEnv;
    fs.rmSync(tempDirectory, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  describe('NODE_ENV=production', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
    });

    it('refuses startup naming every missing credential, before generating or writing .env.temp', () => {
      process.env.CREDS_KEY = validCredentials.CREDS_KEY;
      process.env.CREDS_IV = validCredentials.CREDS_IV;

      expect(() => bootstrapCredentials()).toThrow(
        '[credentials] Refusing to start in production without JWT_SECRET, JWT_REFRESH_SECRET.',
      );
      expect(() => bootstrapCredentials()).toThrow(
        '(JWT_SECRET: openssl rand -hex 32; JWT_REFRESH_SECRET: openssl rand -hex 32)',
      );
      expect(getCredentialRuntimeState()).toBeUndefined();
      expect(fs.existsSync(tempFile)).toBe(false);
      expect(process.env.JWT_SECRET).toBeUndefined();
      expect(process.env.JWT_REFRESH_SECRET).toBeUndefined();
    });

    it('lists all four, with how to generate each, when none is configured', () => {
      expect(() => bootstrapCredentials()).toThrow(
        '[credentials] Refusing to start in production without CREDS_KEY, CREDS_IV, JWT_SECRET, JWT_REFRESH_SECRET.',
      );
      expect(() => bootstrapCredentials()).toThrow(
        '(CREDS_KEY: openssl rand -hex 32; CREDS_IV: openssl rand -hex 16; ' +
          'JWT_SECRET: openssl rand -hex 32; JWT_REFRESH_SECRET: openssl rand -hex 32)',
      );
      expect(fs.existsSync(tempFile)).toBe(false);
    });

    it('does not adopt values from an existing .env.temp', () => {
      fs.writeFileSync(
        tempFile,
        credentialNames.map((name) => `${name}=${validCredentials[name]}`).join('\n'),
        { mode: 0o600 },
      );

      expect(() => bootstrapCredentials()).toThrow(
        '[credentials] Refusing to start in production without CREDS_KEY, CREDS_IV, JWT_SECRET, JWT_REFRESH_SECRET.',
      );
      for (const name of credentialNames) {
        expect(process.env[name]).toBeUndefined();
      }
      expect(getCredentialRuntimeState()).toBeUndefined();
    });

    it.each([
      ['empty', ''],
      ['whitespace', '   '],
    ])('treats an %s value as missing', (_case, value) => {
      Object.assign(process.env, validCredentials, { JWT_REFRESH_SECRET: value });

      expect(() => bootstrapCredentials()).toThrow(
        '[credentials] Refusing to start in production without JWT_REFRESH_SECRET.',
      );
      expect(fs.existsSync(tempFile)).toBe(false);
    });

    it('never echoes a configured credential in the error', () => {
      process.env.CREDS_KEY = validCredentials.CREDS_KEY;
      process.env.JWT_SECRET = validCredentials.JWT_SECRET;

      expect(() => bootstrapCredentials()).toThrow('CREDS_IV, JWT_REFRESH_SECRET');
      expect(() => bootstrapCredentials()).not.toThrow(validCredentials.CREDS_KEY);
      expect(() => bootstrapCredentials()).not.toThrow(validCredentials.JWT_SECRET);
    });

    it('starts with all four from the environment, without .env.temp', () => {
      Object.assign(process.env, validCredentials);

      const state = bootstrapCredentials();

      for (const name of credentialNames) {
        expect(state.sources[name]).toBe('environment');
        expect(process.env[name]).toBe(validCredentials[name]);
      }
      expect(state.generated).toEqual([]);
      expect(state.loadedFromFile).toEqual([]);
      expect(fs.existsSync(tempFile)).toBe(false);
    });
  });

  describe('placeholder from the old .env.example', () => {
    it.each(credentialNames)('refuses it for %s outside production', (name) => {
      process.env.NODE_ENV = 'development';
      process.env[name] = LEGACY_CREDENTIAL_PLACEHOLDER;

      expect(() => bootstrapCredentials()).toThrow(
        `[credentials] ${name} still uses the ${LEGACY_CREDENTIAL_PLACEHOLDER} placeholder from .env.example.`,
      );
      expect(getCredentialRuntimeState()).toBeUndefined();
      expect(fs.existsSync(tempFile)).toBe(false);
    });

    it('refuses it with surrounding whitespace', () => {
      process.env.NODE_ENV = 'test';
      Object.assign(process.env, validCredentials, {
        JWT_SECRET: `  ${LEGACY_CREDENTIAL_PLACEHOLDER} `,
      });

      expect(() => bootstrapCredentials()).toThrow(
        `[credentials] JWT_SECRET still uses the ${LEGACY_CREDENTIAL_PLACEHOLDER} placeholder`,
      );
    });

    it('reports the placeholder before missing values in production', () => {
      process.env.NODE_ENV = 'production';
      process.env.CREDS_KEY = LEGACY_CREDENTIAL_PLACEHOLDER;
      process.env.JWT_SECRET = LEGACY_CREDENTIAL_PLACEHOLDER;

      expect(() => bootstrapCredentials()).toThrow(
        `[credentials] CREDS_KEY, JWT_SECRET still use the ${LEGACY_CREDENTIAL_PLACEHOLDER} placeholder from .env.example. ` +
          'Generate a unique value for each (CREDS_KEY: openssl rand -hex 32; JWT_SECRET: openssl rand -hex 32)',
      );
    });
  });

  it('keeps generating temporary credentials outside production', () => {
    process.env.NODE_ENV = 'development';

    const state = bootstrapCredentials();

    expect(state.generated).toEqual(credentialNames);
    expect(state.persistenceFailed).toBe(false);
    expect(fs.existsSync(tempFile)).toBe(true);
  });
});
