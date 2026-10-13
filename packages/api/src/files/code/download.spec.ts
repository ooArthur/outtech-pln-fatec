import {
  CodeEnvDownloadError,
  withCodeEnvDownloadRetry,
  isRetryableCodeEnvDownloadError,
  CODE_ENV_DOWNLOAD_TIMEOUT_MS,
  CODE_ENV_DOWNLOAD_RETRY_DELAYS_MS,
} from './download';
import * as filesBarrel from '../index';

describe('contrato do pacote', () => {
  /* `api/server/services/Files/Code/process.js` (o `downloadCodeOutputBuffer`) usa o retry e o
   * timeout via `@librechat/api`; o `processCodeOutput` do pacote lê `CodeEnvDownloadError`
   * direto deste módulo. Sem o export, o download do api perderia a nova tentativa. */
  it('exporta o retry pelo barrel de files', () => {
    expect(filesBarrel.withCodeEnvDownloadRetry).toBe(withCodeEnvDownloadRetry);
    expect(filesBarrel.CodeEnvDownloadError).toBe(CodeEnvDownloadError);
    expect(filesBarrel.CODE_ENV_DOWNLOAD_TIMEOUT_MS).toBe(CODE_ENV_DOWNLOAD_TIMEOUT_MS);
  });

  it('dá 30 s a cada tentativa', () => {
    expect(CODE_ENV_DOWNLOAD_TIMEOUT_MS).toBe(30_000);
  });
});

const httpFailure = (status?: number) => ({
  isAxiosError: true,
  message: status ? `Request failed with status code ${status}` : 'timeout of 30000ms exceeded',
  ...(status ? { response: { status } } : {}),
});

describe('isRetryableCodeEnvDownloadError', () => {
  it('repete quando o serviço não respondeu (timeout, conexão derrubada)', () => {
    expect(isRetryableCodeEnvDownloadError(httpFailure())).toBe(true);
  });

  it.each([500, 502, 503, 504])('repete em %i', (status) => {
    expect(isRetryableCodeEnvDownloadError(httpFailure(status))).toBe(true);
  });

  it.each([400, 401, 403, 404, 408, 429])('não repete em %i', (status) => {
    expect(isRetryableCodeEnvDownloadError(httpFailure(status))).toBe(false);
  });

  it('não repete erro que não veio do HTTP', () => {
    expect(isRetryableCodeEnvDownloadError(new Error('boom'))).toBe(false);
    expect(isRetryableCodeEnvDownloadError(undefined)).toBe(false);
  });
});

describe('withCodeEnvDownloadRetry', () => {
  const sleep = jest.fn(async (_ms: number) => undefined);

  beforeEach(() => sleep.mockClear());

  it('devolve na 1ª tentativa sem esperar', async () => {
    const download = jest.fn(async () => 'ok');
    await expect(withCodeEnvDownloadRetry(download, { sleep })).resolves.toEqual({
      result: 'ok',
      attempts: 1,
    });
    expect(download).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('recupera de falha de rede na 1ª tentativa', async () => {
    const download = jest
      .fn<Promise<string>, [number]>()
      .mockRejectedValueOnce(httpFailure())
      .mockResolvedValueOnce('ok');
    await expect(withCodeEnvDownloadRetry(download, { sleep })).resolves.toEqual({
      result: 'ok',
      attempts: 2,
    });
    expect(sleep).toHaveBeenCalledWith(500);
  });

  it('faz no máximo 3 tentativas, esperando 500 ms e 1,5 s', async () => {
    const cause = httpFailure(503);
    const download = jest.fn(async () => {
      throw cause;
    });
    const error = await withCodeEnvDownloadRetry(download, { sleep }).catch((e) => e);
    expect(error).toBeInstanceOf(CodeEnvDownloadError);
    expect(error.attempts).toBe(3);
    expect(error.cause).toBe(cause);
    expect(download).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1500]);
    expect(CODE_ENV_DOWNLOAD_RETRY_DELAYS_MS).toEqual([500, 1500]);
  });

  it('não repete 404 (arquivo ausente)', async () => {
    const download = jest.fn(async () => {
      throw httpFailure(404);
    });
    const error = await withCodeEnvDownloadRetry(download, { sleep }).catch((e) => e);
    expect(error).toBeInstanceOf(CodeEnvDownloadError);
    expect(error.attempts).toBe(1);
    expect(download).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  /** A pré-checagem dos artefatos loga só `getSafeErrorMetadata(erro)`, que lê `status` do erro. */
  it('expõe o status da última resposta no próprio erro', async () => {
    const error = await withCodeEnvDownloadRetry(
      async () => {
        throw httpFailure(403);
      },
      { sleep },
    ).catch((e) => e);
    expect(error.status).toBe(403);

    const semResposta = await withCodeEnvDownloadRetry(
      async () => {
        throw httpFailure();
      },
      { sleep },
    ).catch((e) => e);
    expect(semResposta.status).toBeUndefined();
  });
});
