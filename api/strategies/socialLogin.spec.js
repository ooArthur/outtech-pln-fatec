const { ErrorTypes } = require('librechat-data-provider');
const { findUser, updateUser } = require('~/models');
const { handleExistingUser } = require('./process');
const socialLogin = require('./socialLogin');

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('@librechat/api', () => ({
  isEnabled: jest.fn(() => false),
  isEmailDomainAllowed: jest.fn(() => true),
  resolveAppConfigForUser: jest.fn(async () => ({})),
}));
jest.mock('./process', () => ({
  handleExistingUser: jest.fn(),
  createSocialUser: jest.fn(),
}));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(async () => ({})),
}));
jest.mock('~/models', () => ({
  findUser: jest.fn(),
  updateUser: jest.fn(),
}));

const getProfileDetails = ({ profile }) => ({
  email: profile.email,
  id: profile.id,
  avatarUrl: profile.avatarUrl,
  username: profile.username,
  name: profile.name,
  emailVerified: profile.emailVerified,
});

const googleProfile = (emailVerified) => ({
  email: 'arthur@example.com',
  id: 'google-123',
  avatarUrl: 'http://avatar',
  username: 'arthur',
  name: 'Arthur',
  emailVerified,
});

describe('socialLogin — account linking across providers', () => {
  const verify = socialLogin('google', getProfileDetails);
  let cb;

  beforeEach(() => {
    jest.clearAllMocks();
    cb = jest.fn();
  });

  it('links google to an existing openid account when the email is verified', async () => {
    const existing = { _id: 'u1', email: 'arthur@example.com', provider: 'openid' };
    findUser.mockResolvedValueOnce(null); // lookup by googleId
    findUser.mockResolvedValueOnce(existing); // lookup by email

    await verify('at', 'rt', 'it', googleProfile(true), cb);

    expect(updateUser).toHaveBeenCalledWith('u1', { googleId: 'google-123' });
    expect(cb).toHaveBeenCalledWith(null, existing);
  });

  it('blocks cross-provider login when the email is NOT verified', async () => {
    const existing = { _id: 'u1', email: 'arthur@example.com', provider: 'openid' };
    findUser.mockResolvedValueOnce(null);
    findUser.mockResolvedValueOnce(existing);

    await verify('at', 'rt', 'it', googleProfile(false), cb);

    expect(updateUser).not.toHaveBeenCalled();
    const errArg = cb.mock.calls[0][0];
    expect(errArg).toBeInstanceOf(Error);
    expect(errArg.code).toBe(ErrorTypes.AUTH_FAILED);
  });

  it('logs in normally (no re-link) when the provider already matches', async () => {
    const existing = {
      _id: 'u1',
      email: 'arthur@example.com',
      provider: 'google',
      googleId: 'google-123',
    };
    findUser.mockResolvedValueOnce(existing); // lookup by googleId

    await verify('at', 'rt', 'it', googleProfile(true), cb);

    expect(handleExistingUser).toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
    // Google com refresh token: o upstream repassa o token como terceiro argumento (v0.8.8).
    expect(cb).toHaveBeenCalledWith(null, existing, { refreshToken: 'rt' });
  });
});
