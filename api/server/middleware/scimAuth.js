const { logger, hashScimToken } = require('@librechat/data-schemas');
const { buildTenantContext, runWithTenantContext } = require('@librechat/api');
const { findScimTokenByHash, touchScimTokenLastUsed } = require('~/models');

const SCIM_ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';

function unauthorized(res) {
  return res
    .status(401)
    .set('Content-Type', 'application/scim+json')
    .json({ schemas: [SCIM_ERROR_SCHEMA], status: '401', detail: 'Invalid or missing token' });
}

async function scimAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) {
      return unauthorized(res);
    }

    const record = await findScimTokenByHash(hashScimToken(token));
    if (!record) {
      return unauthorized(res);
    }

    req.scimToken = record;
    touchScimTokenLastUsed(record._id).catch((err) =>
      logger.warn('[scimAuth] failed to touch lastUsedAt', err),
    );

    // buildTenantContext signature: (req, tenantId?) => TenantContext
    // Passing record.tenantId as second param; if undefined, falls back to single-tenant context
    const context = buildTenantContext(req, record.tenantId);
    return runWithTenantContext(context, next);
  } catch (err) {
    logger.error('[scimAuth]', err);
    return unauthorized(res);
  }
}

module.exports = scimAuth;
