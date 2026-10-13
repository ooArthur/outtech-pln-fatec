const express = require('express');
const {
  ScimError,
  getServiceProviderConfig,
  getResourceTypes,
  getSchemas,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { scimAuth, scimLimiter } = require('~/server/middleware');
const { getScimServices } = require('./services');

const router = express.Router();

router.use(scimLimiter, scimAuth);
router.use(express.json({ type: ['application/json', 'application/scim+json'], limit: '1mb' }));

const baseUrlOf = (req) => `${req.protocol}://${req.get('host')}/scim/v2`;

const scimJson = (res, status, body) =>
  res.status(status).set('Content-Type', 'application/scim+json').json(body);

const wrap = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    if (err instanceof ScimError) {
      return scimJson(res, err.status, err.toBody());
    }
    logger.error('[scim] unexpected error', err);
    return scimJson(res, 500, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      status: '500',
      detail: 'Internal server error',
    });
  }
};

const listParams = (req) => ({
  filter: req.query.filter,
  startIndex: req.query.startIndex ? parseInt(req.query.startIndex, 10) : undefined,
  count: req.query.count ? parseInt(req.query.count, 10) : undefined,
  baseUrl: baseUrlOf(req),
  excludeMembers: req.query.excludedAttributes === 'members',
});

// Discovery
router.get('/ServiceProviderConfig', (req, res) =>
  scimJson(res, 200, getServiceProviderConfig(baseUrlOf(req))),
);
router.get('/ResourceTypes', (req, res) => scimJson(res, 200, getResourceTypes(baseUrlOf(req))));
router.get('/Schemas', (req, res) => scimJson(res, 200, getSchemas()));

// Users
router.get(
  '/Users',
  wrap(async (req, res) => {
    const { users } = getScimServices();
    scimJson(res, 200, await users.list(listParams(req)));
  }),
);
router.post(
  '/Users',
  wrap(async (req, res) => {
    const { users } = getScimServices();
    const { status, resource } = await users.create(req.body, baseUrlOf(req));
    scimJson(res, status, resource);
  }),
);
router.get(
  '/Users/:id',
  wrap(async (req, res) => {
    const { users } = getScimServices();
    scimJson(res, 200, await users.get(req.params.id, baseUrlOf(req)));
  }),
);
router.put(
  '/Users/:id',
  wrap(async (req, res) => {
    const { users } = getScimServices();
    scimJson(res, 200, await users.replace(req.params.id, req.body, baseUrlOf(req)));
  }),
);
router.patch(
  '/Users/:id',
  wrap(async (req, res) => {
    const { users } = getScimServices();
    scimJson(
      res,
      200,
      await users.patch(req.params.id, req.body?.Operations ?? [], baseUrlOf(req)),
    );
  }),
);
router.delete(
  '/Users/:id',
  wrap(async (req, res) => {
    const { users } = getScimServices();
    await users.deactivate(req.params.id);
    res.status(204).end();
  }),
);

// Groups
router.get(
  '/Groups',
  wrap(async (req, res) => {
    const { groups } = getScimServices();
    scimJson(res, 200, await groups.list(listParams(req)));
  }),
);
router.post(
  '/Groups',
  wrap(async (req, res) => {
    const { groups } = getScimServices();
    const { status, resource } = await groups.create(req.body, baseUrlOf(req));
    scimJson(res, status, resource);
  }),
);
router.get(
  '/Groups/:id',
  wrap(async (req, res) => {
    const { groups } = getScimServices();
    scimJson(
      res,
      200,
      await groups.get(req.params.id, baseUrlOf(req), {
        excludeMembers: req.query.excludedAttributes === 'members',
      }),
    );
  }),
);
router.put(
  '/Groups/:id',
  wrap(async (req, res) => {
    const { groups } = getScimServices();
    scimJson(res, 200, await groups.replace(req.params.id, req.body, baseUrlOf(req)));
  }),
);
router.patch(
  '/Groups/:id',
  wrap(async (req, res) => {
    const { groups } = getScimServices();
    scimJson(
      res,
      200,
      await groups.patch(req.params.id, req.body?.Operations ?? [], baseUrlOf(req)),
    );
  }),
);
router.delete(
  '/Groups/:id',
  wrap(async (req, res) => {
    const { groups } = getScimServices();
    await groups.remove(req.params.id);
    res.status(204).end();
  }),
);

module.exports = router;
