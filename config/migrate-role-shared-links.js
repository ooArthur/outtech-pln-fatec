/**
 * AI Hub — one-off backfill of the `SHARED_LINKS` role permission (v0.8.7 upgrade).
 *
 * v0.8.7 gates `POST /api/share/:conversationId` on `SHARED_LINKS.CREATE` of the
 * user's role. The boot backfill (`updateInterfacePermissions`) only touches the
 * system roles it looks up by name (ADMIN/USER) in the system context. Roles created
 * in the admin panel — and tenant copies of the system roles — never get the field,
 * so their users would start getting 403 creating a link they could create before
 * the upgrade.
 *
 * This script keeps the pre-upgrade behavior: every role WITHOUT `SHARED_LINKS` gets
 * the upstream schema defaults (CREATE/SHARE/SHARE_PUBLIC = true, same as USER).
 * Public links are still gated by `ALLOW_SHARED_LINKS_PUBLIC`, exactly as before.
 * Roles that already have the field (backfilled at boot, or edited in the panel)
 * are never touched, so an admin's restriction is never undone. Idempotent.
 *
 * Runs on the raw `roles` collection, i.e. across ALL tenants at once (the
 * tenant-isolation plugin does not apply to the driver; the filter does not depend
 * on the tenant and no document changes tenant).
 *
 * Run BEFORE v0.8.7 receives traffic. The role cache is per process: restart the
 * pods afterwards (the deploy already does).
 *
 * Usage:
 *   node config/migrate-role-shared-links.js --dry-run   # only counts
 *   node config/migrate-role-shared-links.js             # applies
 */
const mongoose = require('mongoose');
const connect = require('./connect');

const COLLECTION_NAME = 'roles';
/** String literals of `PermissionTypes.SHARED_LINKS` / `Permissions.*`, so the script
 * runs without a built data-provider. */
const FIELD = 'permissions.SHARED_LINKS';
const DEFAULTS = { CREATE: true, SHARE: true, SHARE_PUBLIC: true };
/* `null` also counts as missing: the access check reads `|| {}` and denies. */
const MISSING = { $or: [{ [FIELD]: { $exists: false } }, { [FIELD]: null }] };

async function migrateRoleSharedLinks({ dryRun = false, db } = {}) {
  if (!db) {
    await connect();
    db = mongoose.connection.db;
  }
  if (!db) {
    throw new Error('MongoDB connection is not available');
  }

  const collection = db.collection(COLLECTION_NAME);
  const pending = await collection
    .find(MISSING, { projection: { name: 1, tenantId: 1 } })
    .toArray();
  const roles = pending.map((r) => ({ name: r.name, tenantId: r.tenantId ?? null }));

  if (dryRun) {
    return { dryRun: true, toUpdate: roles.length, updated: 0, remaining: roles.length, roles };
  }

  const result = await collection.updateMany(MISSING, { $set: { [FIELD]: DEFAULTS } });
  const remaining = await collection.countDocuments(MISSING);
  if (remaining !== 0) {
    throw new Error(`Role SHARED_LINKS backfill left ${remaining} roles without the permission`);
  }

  return { dryRun: false, toUpdate: roles.length, updated: result.modifiedCount, remaining, roles };
}

if (require.main === module) {
  migrateRoleSharedLinks({ dryRun: process.argv.includes('--dry-run') })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    })
    .catch((error) => {
      console.error('[migrate-role-shared-links] failed', error);
      process.exit(1);
    });
}

module.exports = { COLLECTION_NAME, DEFAULTS, migrateRoleSharedLinks };
