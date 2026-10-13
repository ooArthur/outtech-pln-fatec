const rateLimit = require('express-rate-limit');
const { limiterCache, removePorts } = require('@librechat/api');

const { SCIM_WINDOW = 1, SCIM_MAX = 1000 } = process.env;
const windowMs = parseInt(SCIM_WINDOW, 10) * 60 * 1000;
const max = parseInt(SCIM_MAX, 10);

const SCIM_ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';

const handler = async (_req, res) => {
  return res
    .status(429)
    .set('Content-Type', 'application/scim+json')
    .json({
      schemas: [SCIM_ERROR_SCHEMA],
      status: '429',
      detail: 'Too many requests',
    });
};

const limiterOptions = {
  windowMs,
  max,
  handler,
  keyGenerator: removePorts,
  store: limiterCache('scim_limiter'),
  standardHeaders: true,
  legacyHeaders: false,
};

const scimLimiter = rateLimit(limiterOptions);

module.exports = scimLimiter;
