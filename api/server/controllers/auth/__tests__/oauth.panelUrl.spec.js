/**
 * Segunda trava do `createOAuthHandler`: destino que não é o chat é o painel, e sem URL
 * do painel não pode cair no fluxo padrão (cookies do chat + redirect para o default de
 * desenvolvimento). O login do próprio chat (destino = DOMAIN_CLIENT) não muda.
 */
let mockPanelUrl;
jest.mock('@librechat/api', () => ({
  isEnabled: jest.fn(() => false),
  resolveAdminPanelUrl: jest.fn(() => mockPanelUrl),
  isAdminPanelRedirect: jest.requireActual('@librechat/api').isAdminPanelRedirect,
  generateAdminExchangeCode: jest.fn(async () => 'codigo'),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  DEFAULT_SESSION_EXPIRY: 60000,
}));
jest.mock('~/server/services/PermissionService', () => ({
  syncUserEntraGroupMemberships: jest.fn(),
}));
jest.mock('~/server/services/AuthService', () => ({
  setAuthTokens: jest.fn(async () => 'token'),
  setOpenIDAuthTokens: jest.fn(),
}));
jest.mock('~/server/services/OpenIDRefreshRecovery', () => ({
  sendOpenIDAuthResponse: jest.fn(),
}));
jest.mock('~/cache/getLogStores', () => jest.fn(() => ({})));
jest.mock('~/server/middleware', () => ({
  checkBan: jest.fn(async () => undefined),
}));
jest.mock('~/models', () => ({
  generateToken: jest.fn(async () => 'jwt'),
}));

const CLIENT = 'https://chat.example.com';
const originalClient = process.env.DOMAIN_CLIENT;
/** `oauth.js` lê DOMAIN_CLIENT no carregamento. */
process.env.DOMAIN_CLIENT = CLIENT;
const { createOAuthHandler } = require('../oauth');
const { setAuthTokens } = require('~/server/services/AuthService');
const { generateAdminExchangeCode } = require('@librechat/api');

describe('createOAuthHandler sem URL do painel', () => {
  afterAll(() => {
    if (originalClient === undefined) {
      delete process.env.DOMAIN_CLIENT;
    } else {
      process.env.DOMAIN_CLIENT = originalClient;
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const run = async (handler) => {
    const req = { user: { _id: 'u1', email: 'a@example.com', provider: 'google' } };
    const res = { headersSent: false, redirect: jest.fn() };
    const next = jest.fn();
    await handler(req, res, next);
    return { res, next };
  };

  it('destino do painel sem URL: recusa, sem cookies e sem redirect', async () => {
    mockPanelUrl = undefined;

    const { res, next } = await run(
      createOAuthHandler('http://localhost:3000/auth/google/callback'),
    );

    expect(next).toHaveBeenCalledWith(expect.any(Error));
    expect(setAuthTokens).not.toHaveBeenCalled();
    expect(generateAdminExchangeCode).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it('login do próprio chat sem URL do painel segue normal', async () => {
    mockPanelUrl = undefined;

    const { res, next } = await run(createOAuthHandler());

    expect(next).not.toHaveBeenCalled();
    expect(setAuthTokens).toHaveBeenCalledTimes(1);
    expect(res.redirect).toHaveBeenCalledWith(CLIENT);
  });

  it('com URL do painel, emite o código e redireciona para o painel', async () => {
    mockPanelUrl = 'https://painel.example.com';

    const { res, next } = await run(
      createOAuthHandler('https://painel.example.com/auth/google/callback'),
    );

    expect(next).not.toHaveBeenCalled();
    expect(generateAdminExchangeCode).toHaveBeenCalledTimes(1);
    expect(setAuthTokens).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(
      'https://painel.example.com/auth/google/callback?code=codigo',
    );
  });
});
