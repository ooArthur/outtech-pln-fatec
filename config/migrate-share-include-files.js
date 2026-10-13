/**
 * AI Hub — one-off migration of the shared-link files option (v0.8.7 upgrade).
 *
 * Our `includeFiles` (v0.8.6 fork) was replaced by the upstream per-link `snapshotFiles`
 * (#13740). Upstream treats a link WITHOUT `snapshotFiles` as legacy = files included
 * (and backfills its snapshot on first view). Our promise was the opposite: a link
 * created before the option existed shares NO files. This script keeps that promise:
 *
 *   1. `includeFiles: true`  and no `snapshotFiles` → `snapshotFiles: true`
 *      (no `fileSnapshots`: upstream rebuilds it on first read, owner's files only);
 *   2. any other link without `snapshotFiles`        → `snapshotFiles: false`;
 *   3. `includeFiles` is removed from every touched document.
 *
 * Runs on the raw `sharedlinks` collection, i.e. across ALL tenants at once (the
 * tenant-isolation plugin does not apply to the driver; the filters do not depend on
 * the tenant and no document changes owner/tenant). Idempotent: links that already
 * have `snapshotFiles` (created by v0.8.7) are never touched.
 *
 * Must run BEFORE v0.8.7 receives traffic, and before
 * `migrate-shared-link-permissions.js` (or its lazy auto-migration).
 *
 * Usage:
 *   node config/migrate-share-include-files.js --dry-run   # only counts
 *   node config/migrate-share-include-files.js             # applies
 * Deploy check afterwards: `countDocuments({ snapshotFiles: { $exists: false } }) === 0`.
 */
const mongoose = require('mongoose');
const connect = require('./connect');

const COLLECTION_NAME = 'sharedlinks';
const MISSING = { snapshotFiles: { $exists: false } };
const ON_FILTER = { ...MISSING, includeFiles: true };

async function migrateShareIncludeFiles({ dryRun = false, db } = {}) {
  if (!db) {
    await connect();
    db = mongoose.connection.db;
  }
  if (!db) {
    throw new Error('MongoDB connection is not available');
  }

  const collection = db.collection(COLLECTION_NAME);
  const toOn = await collection.countDocuments(ON_FILTER);
  const missing = await collection.countDocuments(MISSING);
  const toOff = missing - toOn;

  if (dryRun) {
    return { dryRun: true, toOn, toOff, turnedOn: 0, turnedOff: 0, remaining: missing };
  }

  const on = await collection.updateMany(ON_FILTER, {
    $set: { snapshotFiles: true },
    $unset: { includeFiles: 1 },
  });
  const off = await collection.updateMany(MISSING, {
    $set: { snapshotFiles: false },
    $unset: { includeFiles: 1 },
  });
  const remaining = await collection.countDocuments(MISSING);
  if (remaining !== 0) {
    throw new Error(`Shared link files migration left ${remaining} links without snapshotFiles`);
  }

  return {
    dryRun: false,
    toOn,
    toOff,
    turnedOn: on.modifiedCount,
    turnedOff: off.modifiedCount,
    remaining,
  };
}

if (require.main === module) {
  migrateShareIncludeFiles({ dryRun: process.argv.includes('--dry-run') })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    })
    .catch((error) => {
      console.error('[migrate-share-include-files] failed', error);
      process.exit(1);
    });
}

module.exports = { COLLECTION_NAME, migrateShareIncludeFiles };
