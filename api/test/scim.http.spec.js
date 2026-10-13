// api/test/scim.http.spec.js
// HTTP-level end-to-end tests through the real router + scimAuth middleware

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');

// Mock only the rate limiter to pass through
jest.mock('~/server/middleware/limiters/scimLimiter', () => (req, res, next) => next());

// Mock getAppConfig to return empty config (used in createUser for balance)
jest.mock('~/server/services/Config', () => ({
  getAppConfig: async () => ({}),
}));

let mongod;
let app;
let token;
let adminUser;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  const models = createModels(mongoose);
  Object.assign(mongoose.models, models);
  const db = createMethods(mongoose);

  // Create admin user and SCIM token
  adminUser = await mongoose.models.User.create({
    email: 'admin@aihub.local',
    emailVerified: true,
    provider: 'local',
    role: 'ADMIN',
  });
  const scimTokenResult = await db.createScimToken({
    name: 'IT-HTTP',
    createdBy: adminUser._id.toString(),
  });
  token = scimTokenResult.token;

  // Build express app with SCIM router
  app = express();
  const scimRouter = require('~/server/routes/scim');
  app.use('/scim/v2', scimRouter);
}, 30000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

describe('SCIM over HTTP', () => {
  let userId;

  describe('Authentication and error envelopes', () => {
    it('GET /scim/v2/Users without Authorization returns 401 with SCIM error schema', async () => {
      const res = await request(app).get('/scim/v2/Users');
      expect(res.status).toBe(401);
      expect(res.headers['content-type']).toMatch(/application\/scim\+json/);
      expect(res.body).toMatchObject({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
        status: '401',
        detail: 'Invalid or missing token',
      });
    });

    it('GET with invalid Bearer token returns 401 (anti-enumeration)', async () => {
      const res = await request(app)
        .get('/scim/v2/Users')
        .set('Authorization', 'Bearer scim_invalid_token_xyz');
      expect(res.status).toBe(401);
      expect(res.headers['content-type']).toMatch(/application\/scim\+json/);
      expect(res.body).toMatchObject({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
        status: '401',
        detail: 'Invalid or missing token',
      });
    });
  });

  describe('User provisioning through HTTP', () => {
    it('POST /scim/v2/Users with real token creates user with provider openid', async () => {
      const res = await request(app)
        .post('/scim/v2/Users')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/scim+json')
        .send({
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
          externalId: 'oid-http-100',
          userName: 'Ana@Empresa.com',
          displayName: 'Ana Silva',
          active: 'True',
          emails: [{ primary: true, value: 'Ana@Empresa.com' }],
        });

      expect(res.status).toBe(201);
      expect(res.headers['content-type']).toMatch(/application\/scim\+json/);
      expect(res.body.userName).toBe('ana@empresa.com');
      expect(res.body.id).toBeTruthy();
      userId = res.body.id;

      // Verify in database
      const dbUser = await mongoose.models.User.findById(userId).lean();
      expect(dbUser.provider).toBe('openid');
      expect(dbUser.idOnTheSource).toBe('oid-http-100');
      expect(dbUser.active).toBe(true);
    });

    it('PATCH /scim/v2/Users/:id with active=False deactivates and clears refreshToken', async () => {
      // Set up a live session
      await mongoose.models.User.updateOne(
        { _id: userId },
        { $set: { refreshToken: [{ refreshToken: 'live-session-http' }] } },
      );

      const res = await request(app)
        .patch(`/scim/v2/Users/${userId}`)
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/scim+json')
        .send({
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'Replace', path: 'active', value: 'False' }],
        });

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/application\/scim\+json/);
      expect(res.body.active).toBe(false);

      // Verify sessions cleared in database
      const dbUser = await mongoose.models.User.findById(userId).lean();
      expect(dbUser.active).toBe(false);
      expect(dbUser.refreshToken).toEqual([]);
    });
  });

  describe('Discovery endpoints', () => {
    it('GET /scim/v2/ServiceProviderConfig with token returns 200 scim+json', async () => {
      const res = await request(app)
        .get('/scim/v2/ServiceProviderConfig')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/application\/scim\+json/);
      expect(res.body.schemas).toContain(
        'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig',
      );
      expect(res.body.patch).toEqual({ supported: true });
    });
  });
});
