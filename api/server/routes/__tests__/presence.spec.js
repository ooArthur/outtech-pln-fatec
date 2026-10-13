const express = require('express');
const request = require('supertest');

/* Mock explícito de recordHeartbeat (em vez de deixar rodar a implementação
 * real) para conseguir OBSERVAR qual userId chega até ela — é isso que prova
 * a propriedade de segurança, não só o 204 de resposta.
 * Nome prefixado com "mock" porque jest.mock() é hoisted e só permite
 * referenciar variáveis de fora do escopo com esse prefixo. */
const mockRecordHeartbeat = jest.fn().mockResolvedValue(undefined);

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  recordHeartbeat: mockRecordHeartbeat,
  getPresenceDeps: () => ({ client: null, keyPrefix: '' }),
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { _id: 'user-1', id: 'user-1', tenantId: 'tnb' };
    next();
  },
}));

describe('POST /api/presence', () => {
  let app;

  beforeEach(() => {
    jest.resetModules();
    mockRecordHeartbeat.mockClear();
    app = express();
    app.use(express.json());
    app.use('/api/presence', require('../presence'));
  });

  it('devolve 204 mesmo sem Redis configurado', async () => {
    const response = await request(app).post('/api/presence');
    expect(response.status).toBe(204);
  });

  /* O usuário vem do JWT, nunca do corpo — senão qualquer cliente infla a
   * contagem alheia. Observa diretamente o argumento recebido por
   * recordHeartbeat: precisa ser o userId do JWT ('user-1'), nunca o do
   * corpo ('outro'). */
  it('ignora userId enviado no corpo e usa o usuário do JWT', async () => {
    await request(app).post('/api/presence').send({ userId: 'outro' }).expect(204);

    // dá uma volta no event loop para o trabalho assíncrono pós-resposta terminar
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockRecordHeartbeat).toHaveBeenCalledTimes(1);
    const [, params] = mockRecordHeartbeat.mock.calls[0];
    expect(params.userId).toBe('user-1');
    expect(params.userId).not.toBe('outro');
    expect(params.tenantId).toBe('tnb');
  });
});
