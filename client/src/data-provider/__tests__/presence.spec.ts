import { renderHook } from '@testing-library/react';
import { request } from 'librechat-data-provider';
import { usePresenceHeartbeat, PRESENCE_INTERVAL_MS } from '../presence';

/**
 * A autenticação deste chat é feita via header Authorization (Bearer) injetado
 * por um interceptor axios em `request`, não por cookie. Por isso o mock aqui é
 * do módulo `librechat-data-provider` (e do seu `request.post`), não de
 * `global.fetch` — um `fetch` cru chegaria ao backend sem o token e cairia em
 * 401 silenciosamente.
 */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    request: {
      ...actual.request,
      post: jest.fn(),
    },
  };
});

const mockPost = request.post as jest.Mock;

describe('usePresenceHeartbeat', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockPost.mockResolvedValue(undefined);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('não bate quando não está autenticado', () => {
    renderHook(() => usePresenceHeartbeat(false));
    jest.advanceTimersByTime(PRESENCE_INTERVAL_MS * 3);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('bate ao montar e a cada intervalo', () => {
    renderHook(() => usePresenceHeartbeat(true));
    expect(mockPost).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(PRESENCE_INTERVAL_MS);
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  /**
   * Nenhum teste acima checava PARA ONDE a batida é enviada — só que
   * `request.post` foi chamado. Renomear a rota ou errar o caminho deixaria
   * todos os testes verdes enquanto a presença nunca mais gravasse nada em
   * produção.
   */
  it('bate em /api/presence', () => {
    renderHook(() => usePresenceHeartbeat(true));
    expect(mockPost).toHaveBeenCalledWith(expect.stringContaining('/api/presence'));
  });

  /* Aba escondida não conta: senão uma aba esquecida no navegador aparece como
   * pessoa online por dias. */
  it('não bate com a aba escondida', () => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    renderHook(() => usePresenceHeartbeat(true));
    jest.advanceTimersByTime(PRESENCE_INTERVAL_MS * 2);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('para de bater ao desmontar', () => {
    const { unmount } = renderHook(() => usePresenceHeartbeat(true));
    unmount();
    const calls = mockPost.mock.calls.length;
    jest.advanceTimersByTime(PRESENCE_INTERVAL_MS * 2);
    expect(mockPost.mock.calls.length).toBe(calls);
  });

  it('engole erro de rede sem propagar', () => {
    mockPost.mockRejectedValue(new Error('offline'));
    expect(() => renderHook(() => usePresenceHeartbeat(true))).not.toThrow();
  });
});
