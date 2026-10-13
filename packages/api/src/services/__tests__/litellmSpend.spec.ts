import { fetchRealCostByRequestId, fetchSpendLogByRequestId } from '../litellmSpend';

const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

describe('fetchRealCostByRequestId', () => {
  const deps = { baseUrl: 'http://litellm:4000', masterKey: 'sk-test' };

  it('returns the spend from /spend/logs response array', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(ok([{ request_id: 'chatcmpl-1', spend: 0.0000539 }]));
    const cost = await fetchRealCostByRequestId('chatcmpl-1', { ...deps, fetchImpl });
    expect(cost).toBeCloseTo(0.0000539, 10);
    const url = fetchImpl.mock.calls[0][0] as string;
    expect(url).toContain('/spend/logs');
    expect(url).toContain('request_id=chatcmpl-1');
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
  });

  it('returns null when the log is not found (empty array)', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(ok([]));
    expect(await fetchRealCostByRequestId('nope', { ...deps, fetchImpl })).toBeNull();
  });

  it('returns null when misconfigured (no baseUrl/masterKey)', async () => {
    const fetchImpl = jest.fn();
    expect(await fetchRealCostByRequestId('x', { fetchImpl })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns null on non-ok HTTP without throwing', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    expect(await fetchRealCostByRequestId('x', { ...deps, fetchImpl })).toBeNull();
  });
});

describe('fetchSpendLogByRequestId', () => {
  const deps = { baseUrl: 'http://litellm:4000', masterKey: 'sk-test' };
  const asFetch = (impl: (...args: unknown[]) => Promise<unknown>) =>
    jest.fn(impl) as unknown as typeof fetch & jest.Mock;

  it('devolve custo, tokens e modelo — e nada de conteúdo da conversa', async () => {
    const fetchImpl = asFetch(async () =>
      ok([
        {
          request_id: 'chatcmpl-1',
          spend: 0.0123,
          prompt_tokens: 1200,
          completion_tokens: '340',
          model_group: 'tnb-claude-opus-5',
          model: 'bedrock/converse/arn:aws:bedrock:us-east-1:1:application-inference-profile/x',
          messages: [{ role: 'user', content: 'segredo do cliente' }],
          response: { choices: [] },
          metadata: { user_api_key: 'sk-vazada' },
          api_key: 'hash',
        },
      ]),
    );

    const entry = await fetchSpendLogByRequestId('chatcmpl-1', { ...deps, fetchImpl });

    expect(entry).toEqual({
      requestId: 'chatcmpl-1',
      spend: 0.0123,
      promptTokens: 1200,
      completionTokens: 340,
      model: 'tnb-claude-opus-5',
    });
    const serializado = JSON.stringify(entry);
    for (const proibido of ['segredo', 'sk-vazada', 'arn:aws', 'choices']) {
      expect(serializado).not.toContain(proibido);
    }
  });

  it('custo zero é um valor, não ausência — quem decide o que ele significa é o reconciliador', async () => {
    const fetchImpl = asFetch(async () =>
      ok([{ spend: 0, prompt_tokens: 10, completion_tokens: 5 }]),
    );

    await expect(fetchSpendLogByRequestId('x', { ...deps, fetchImpl })).resolves.toMatchObject({
      spend: 0,
      promptTokens: 10,
    });
  });

  it.each([
    ['custo não numérico', [{ spend: 'caro' }]],
    ['custo negativo', [{ spend: -1 }]],
    ['lista vazia', []],
  ])('%s → null', async (_label, body) => {
    const fetchImpl = asFetch(async () => ok(body));
    await expect(fetchSpendLogByRequestId('x', { ...deps, fetchImpl })).resolves.toBeNull();
  });

  it('desiste depois do timeout em vez de prender o ciclo', async () => {
    const fetchImpl = asFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          (init as RequestInit).signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );

    await expect(
      fetchSpendLogByRequestId('x', { ...deps, fetchImpl, timeoutMs: 20 }),
    ).resolves.toBeNull();
  });
});

/**
 * O custo vira débito no saldo de alguém. Uma LiteLLM que ignorasse o filtro
 * `request_id` devolveria o log inteiro; pegar `rows[0]` cobraria de um usuário
 * o custo de outro.
 */
describe('fetchSpendLogByRequestId — a linha tem que ser DESTE request', () => {
  const deps = { baseUrl: 'http://litellm:4000', masterKey: 'sk-test' };
  const asFetch = (body: unknown) =>
    jest.fn(async () => ok(body)) as unknown as typeof fetch & jest.Mock;

  it('escolhe a linha do request pedido, não a primeira', async () => {
    const fetchImpl = asFetch([
      { request_id: 'outro', spend: 9.99, prompt_tokens: 1, completion_tokens: 1 },
      { request_id: 'meu', spend: 0.01, prompt_tokens: 10, completion_tokens: 5 },
    ]);

    await expect(fetchSpendLogByRequestId('meu', { ...deps, fetchImpl })).resolves.toMatchObject({
      requestId: 'meu',
      spend: 0.01,
    });
  });

  it('nenhuma linha do request pedido → null', async () => {
    const fetchImpl = asFetch([
      { request_id: 'a', spend: 1 },
      { request_id: 'b', spend: 2 },
    ]);

    await expect(fetchSpendLogByRequestId('meu', { ...deps, fetchImpl })).resolves.toBeNull();
  });

  it('várias linhas sem request_id: não dá para saber qual é → null', async () => {
    const fetchImpl = asFetch([{ spend: 1 }, { spend: 2 }]);

    await expect(fetchSpendLogByRequestId('meu', { ...deps, fetchImpl })).resolves.toBeNull();
  });

  it('resposta do cache da LiteLLM é marcada', async () => {
    const fetchImpl = asFetch([
      { request_id: 'meu', spend: 0, prompt_tokens: 10, completion_tokens: 5, cache_hit: 'True' },
    ]);

    await expect(fetchSpendLogByRequestId('meu', { ...deps, fetchImpl })).resolves.toMatchObject({
      spend: 0,
      cacheHit: true,
    });
  });
});
