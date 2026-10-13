/**
 * One-off, idempotent migration: encrypt existing plaintext SSO secrets in the
 * config collection at rest, matching the app's encryptV3 envelope
 * (`v3:<iv-hex>:<ciphertext-hex>`, AES-256-CTR, key = hex-decoded CREDS_KEY).
 *
 * Safe to run repeatedly: values already prefixed with `v3:` are skipped.
 * Run AFTER deploying the code that decrypts at use (decryptSsoSecret),
 * so there is never a window where a running pod reads ciphertext as the
 * raw secret.
 *
 * Usage (from a shell with prod CREDS_KEY in env and Mongo reachable):
 *   MONGO_URI="mongodb://127.0.0.1:27099/AIHub" \
 *   CREDS_KEY="<64-hex>" \
 *   node scripts/migrate_encrypt_sso_secrets.js [--dry-run]
 */
const crypto = require('node:crypto');
const { MongoClient } = require('mongodb');

const SENSITIVE_PATHS = [
  'ssoProviders.openId.clientSecret',
  'ssoProviders.openId.sessionSecret',
  'ssoProviders.google.clientSecret',
  'ssoProviders.saml.sessionSecret',
];

function encryptV3(value, key) {
  if (key.length !== 32) {
    throw new Error(`Invalid CREDS_KEY length: expected 32 bytes, got ${key.length}`);
  }
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `v3:${iv.toString('hex')}:${encrypted.toString('hex')}`;
}

function getAtPath(obj, segments) {
  let node = obj;
  for (const seg of segments) {
    if (node == null || typeof node !== 'object') return undefined;
    node = node[seg];
  }
  return node;
}

function setAtPath(obj, segments, value) {
  let node = obj;
  for (let i = 0; i < segments.length - 1; i += 1) {
    node = node[segments[i]];
  }
  node[segments[segments.length - 1]] = value;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const uri = process.env.MONGO_URI;
  const credsKey = process.env.CREDS_KEY;
  if (!uri || !credsKey) {
    console.error('MONGO_URI and CREDS_KEY env vars are required.');
    process.exit(1);
  }
  const key = Buffer.from(credsKey, 'hex');

  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db();
  const configs = db.collection('configs');

  let scanned = 0;
  let encrypted = 0;
  const cursor = configs.find({});
  for await (const doc of cursor) {
    const overrides = doc.overrides;
    if (overrides == null || typeof overrides !== 'object') continue;
    scanned += 1;
    const updates = {};
    for (const path of SENSITIVE_PATHS) {
      const segments = path.split('.');
      const value = getAtPath(overrides, segments);
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('v3:')) {
        continue;
      }
      const clone = updates.overrides ?? JSON.parse(JSON.stringify(overrides));
      setAtPath(clone, segments, encryptV3(value, key));
      updates.overrides = clone;
      encrypted += 1;
      console.log(`  ${doc.principalType}/${doc.principalId ?? ''}: encrypted ${path}`);
    }
    if (updates.overrides && !dryRun) {
      await configs.updateOne({ _id: doc._id }, { $set: { overrides: updates.overrides } });
    }
  }

  console.log(
    `${dryRun ? '[dry-run] ' : ''}configs scanned: ${scanned} | secrets encrypted: ${encrypted}`,
  );
  await client.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
