/**
 * Download de arquivo gerado no ambiente de código, com nova tentativa para falha transitória.
 *
 * Sem isto, um soluço de rede no único download fazia o anexo cair no link da sessão do
 * ambiente de código (que expira) em vez de ser copiado para o armazenamento do chat.
 */

/** Timeout de cada tentativa. */
export const CODE_ENV_DOWNLOAD_TIMEOUT_MS = 30_000;

/** Espera antes da 2ª e da 3ª tentativa; o número de tentativas é `length + 1`. */
export const CODE_ENV_DOWNLOAD_RETRY_DELAYS_MS: readonly number[] = [500, 1500];

type HttpFailureShape = {
  isAxiosError?: unknown;
  response?: { status?: unknown };
};

/**
 * Vale repetir só quando o serviço não respondeu (timeout, conexão recusada/derrubada) ou
 * respondeu 5xx. 4xx diz que o arquivo não está lá ou que a credencial foi recusada: repetir
 * não muda o resultado. Mesma regra de `recordCodeEnvUploadFailure`.
 */
export function isRetryableCodeEnvDownloadError(error: unknown): boolean {
  const failure = error as HttpFailureShape | null | undefined;
  if (failure?.isAxiosError !== true) {
    return false;
  }
  const status = failure.response?.status;
  return typeof status !== 'number' || status >= 500;
}

export class CodeEnvDownloadError extends Error {
  readonly attempts: number;
  readonly cause: unknown;
  /**
   * Status HTTP da última tentativa, quando houve resposta. Exposto no próprio erro porque o
   * diagnóstico seguro do upstream (`getSafeErrorMetadata`, usado na pré-checagem dos
   * artefatos) lê `status` do erro que recebe, sem descer até a causa.
   */
  readonly status?: number;

  constructor(cause: unknown, attempts: number) {
    super(cause instanceof Error ? cause.message : 'Code environment download failed');
    this.name = 'CodeEnvDownloadError';
    this.attempts = attempts;
    this.cause = cause;
    const status = (cause as HttpFailureShape | null | undefined)?.response?.status;
    if (typeof status === 'number') {
      this.status = status;
    }
  }
}

export interface CodeEnvDownloadRetryOptions {
  delays?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Executa `download` até dar certo ou até a falha não ser transitória.
 * Falha final vira `CodeEnvDownloadError`, com `attempts` e a causa original em `cause`.
 */
export async function withCodeEnvDownloadRetry<T>(
  download: (attempt: number) => Promise<T>,
  {
    delays = CODE_ENV_DOWNLOAD_RETRY_DELAYS_MS,
    sleep = defaultSleep,
  }: CodeEnvDownloadRetryOptions = {},
): Promise<{ result: T; attempts: number }> {
  const maxAttempts = delays.length + 1;
  for (let attempt = 1; ; attempt++) {
    try {
      return { result: await download(attempt), attempts: attempt };
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryableCodeEnvDownloadError(error)) {
        throw new CodeEnvDownloadError(error, attempt);
      }
      await sleep(delays[attempt - 1]);
    }
  }
}
