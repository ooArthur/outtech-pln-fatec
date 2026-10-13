const mockGetUserById = jest.fn();
jest.mock('~/models', () => ({
  getUserById: (...a) => mockGetUserById(...a),
  updateUser: jest.fn(),
}));

const jwtLogin = require('./jwtStrategy');

/* v0.8.8: a estratégia passou a receber a requisição (`passReqToCallback`, para o escopo de
 * gatilho de agente), então o verify é `(req, payload, done)`. */
const request = { method: 'GET', originalUrl: '/api/user', headers: {} };

function verify(payload) {
  return new Promise((resolve) => {
    const strategy = jwtLogin();
    // passport-jwt Strategy expõe o verify callback como _verify
    strategy._verify(request, payload, (err, user) => resolve({ err, user }));
  });
}

describe('jwtStrategy active enforcement', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret';
    jest.clearAllMocks();
  });

  it('rejects deactivated user even with valid JWT', async () => {
    mockGetUserById.mockResolvedValue({ _id: 'u1', role: 'USER', active: false });
    const { user } = await verify({ id: 'u1' });
    expect(user).toBe(false);
  });

  it('accepts user without active field (legacy)', async () => {
    mockGetUserById.mockResolvedValue({ _id: { toString: () => 'u1' }, role: 'USER' });
    const { user } = await verify({ id: 'u1' });
    expect(user).toBeTruthy();
  });

  it('pins the accepted algorithm to HS256', () => {
    const strategy = jwtLogin();
    expect(strategy._verifOpts.algorithms).toEqual(['HS256']);
  });
});
