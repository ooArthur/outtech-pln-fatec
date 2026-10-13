const mongoose = require('mongoose');

const retentionDays = parseInt(process.env.ADMIN_AUDIT_RETENTION_DAYS, 10) || 365;

const adminAuditLogSchema = new mongoose.Schema(
  {
    action: { type: String, required: true, index: true },
    actorId: { type: String, index: true },
    actorName: { type: String },
    targetPrincipalType: { type: String },
    targetPrincipalId: { type: String },
    targetName: { type: String },
    capability: { type: String },
    conversationId: { type: String },
    // Tenant that produced the audit entry. Stamped from req.user.tenantId at
    // write time so listAdminAudit can scope reads per tenant. Absent on entries
    // written by single-tenant deployments (tenantId undefined) — those remain
    // visible to a single-tenant admin (undefined tenantId => no read filter).
    tenantId: { type: String, index: true },
    metadata: { type: mongoose.Schema.Types.Mixed },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

adminAuditLogSchema.index({ action: 1, createdAt: -1 });
// Retention / TTL: documents expire after ADMIN_AUDIT_RETENTION_DAYS (default 365).
adminAuditLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: retentionDays * 86400 });

module.exports =
  mongoose.models.AdminAuditLog || mongoose.model('AdminAuditLog', adminAuditLogSchema);
