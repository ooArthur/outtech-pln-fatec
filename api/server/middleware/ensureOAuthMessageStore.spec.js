const express = require('express');
const request = require('supertest');
const { Passport } = require('passport');
const Strategy = require('passport-strategy');
const ensureOAuthMessageStore = require('./ensureOAuthMessageStore');

/** Estratégia que recusa como o `googleAdmin` recusa conta inexistente. */
class RecusaStrategy extends Strategy {
  constructor() {
    super();
    this.name = 'recusa';
  }
  authenticate() {
    this.fail({ message: 'User does not exist' });
  }
}

function buildApp({ withStore, sessionMiddleware } = {}) {
  const passport = new Passport();
  passport.use(new RecusaStrategy());
  const app = express();
  if (sessionMiddleware) {
    app.use(sessionMiddleware);
  }
  const chain = [
    passport.authenticate('recusa', {
      failureRedirect: '/login?error=auth_failed',
      failureMessage: true,
      session: false,
    }),
  ];
  if (withStore) {
    chain.unshift(ensureOAuthMessageStore);
  }
  app.get('/oauth/teste/callback', ...chain);
  app.use((err, req, res, _next) => res.status(500).send('An unknown error occurred.'));
  return app;
}

describe('ensureOAuthMessageStore', () => {
  it('reproduz o defeito: sem sessão, o failureMessage do passport vira 500', async () => {
    const res = await request(buildApp({ withStore: false })).get('/oauth/teste/callback');
    expect(res.status).toBe(500);
    expect(res.text).toBe('An unknown error occurred.');
  });

  it('sem sessão, a falha segue para o failureRedirect', async () => {
    const res = await request(buildApp({ withStore: true })).get('/oauth/teste/callback');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login?error=auth_failed');
  });

  it('com sessão de verdade, não troca o objeto: a mensagem vai para ela', async () => {
    const realSession = { messages: [] };
    const sessionMiddleware = (req, _res, next) => {
      req.session = realSession;
      next();
    };
    const res = await request(buildApp({ withStore: true, sessionMiddleware })).get(
      '/oauth/teste/callback',
    );
    expect(res.status).toBe(302);
    expect(realSession.messages).toEqual(['User does not exist']);
  });
});
