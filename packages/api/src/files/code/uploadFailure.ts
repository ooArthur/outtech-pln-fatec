import { ErrorTypes } from 'librechat-data-provider';
import { isCodeApiRateLimitError } from '~/utils/code';
import { isAbortError } from '~/utils/errors';

/** Falhas de upload ao ambiente de código que o cliente sabe tratar. */
export type CodeEnvUploadFailure = ErrorTypes.CODE_ENV_UNAVAILABLE | ErrorTypes.CODE_ENV_REJECTED;

export type CodeEnvUploadError = Error & { code: CodeEnvUploadFailure };

/**
 * Status em que o ambiente de código respondeu e recusou o arquivo em si.
 *
 * Qualquer outro desfecho — sem resposta, timeout, 5xx, 401/403 (credencial), 408/429 — diz
 * respeito ao ambiente, não ao arquivo, e tende a afetar qualquer upload.
 */
const FILE_REJECTION_STATUSES = new Set([400, 413, 415, 422]);

/**
 * Janela em que, depois de uma falha de disponibilidade, novos uploads falham na hora.
 *
 * Numa queda do ambiente de código o upload pode esperar o timeout inteiro (120 s) antes de
 * falhar, e cada anexo seguinte esperaria de novo — no upload explícito e no provisionamento
 * do turno, que passam pelo mesmo `uploadCodeEnvFile`. Com a janela, só o primeiro espera; os
 * demais falham na hora. É por processo e por tenant, curta, e fecha no primeiro sucesso: um
 * falso positivo custa no máximo esta janela, e só para o tenant que falhou.
 */
export const CODE_ENV_UNAVAILABLE_COOLDOWN_MS = 30_000;

/** Por tenant (`''` = sem tenant): a falha vista por um tenant não mexe no upload de outro. */
const unavailableUntil = new Map<string, number>();

type HttpFailureShape = {
  isAxiosError?: unknown;
  response?: { status?: unknown };
};

/** Classifica a falha de uma chamada HTTP ao ambiente de código. */
export function classifyCodeEnvUploadFailure(cause: unknown): CodeEnvUploadFailure {
  const status = (cause as HttpFailureShape | null | undefined)?.response?.status;
  if (typeof status === 'number' && FILE_REJECTION_STATUSES.has(status)) {
    return ErrorTypes.CODE_ENV_REJECTED;
  }
  return ErrorTypes.CODE_ENV_UNAVAILABLE;
}

/**
 * Erro com tipo estável. A mensagem pode conter detalhe interno (URL, resposta do serviço)
 * e serve só ao log: a rota devolve ao cliente a mensagem genérica mais o `code`.
 */
export function createCodeEnvUploadError(
  message: string,
  code: CodeEnvUploadFailure,
): CodeEnvUploadError {
  return Object.assign(new Error(message), { code });
}

/**
 * Tipo da falha, se `error` veio do upload ao ambiente de código; senão `undefined`.
 *
 * A recuperação de 429 do upstream (`withCodeApiUploadRecovery`) troca o erro do upload pelo
 * `CODE_API_RATE_LIMITED` quando a espera não cabe no orçamento: para o cliente é o ambiente
 * indisponível agora, a mesma leitura que o 429 já tinha aqui.
 */
export function getCodeEnvUploadFailure(error: unknown): CodeEnvUploadFailure | undefined {
  if (isCodeApiRateLimitError(error)) {
    return ErrorTypes.CODE_ENV_UNAVAILABLE;
  }
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (code === ErrorTypes.CODE_ENV_UNAVAILABLE || code === ErrorTypes.CODE_ENV_REJECTED) {
    return code;
  }
  return undefined;
}

/**
 * Falha na hora enquanto a janela do tenant estiver aberta, sem chamar o serviço.
 * Chamar depois da validação local da requisição e antes da chamada HTTP.
 */
export function assertCodeEnvUploadAvailable(scope = '', now: number = Date.now()): void {
  const until = unavailableUntil.get(scope);
  if (until == null) {
    return;
  }
  if (now >= until) {
    unavailableUntil.delete(scope);
    return;
  }
  throw createCodeEnvUploadError(
    'Code environment upload skipped: the service failed moments ago',
    ErrorTypes.CODE_ENV_UNAVAILABLE,
  );
}

/**
 * Registra a falha de uma chamada HTTP ao ambiente e devolve a classificação.
 *
 * Só abre a janela o que indica o serviço fora do ar: sem resposta (timeout, conexão recusada)
 * ou 5xx. Erro anterior à chamada — montar credencial de um usuário, validar identidade — e
 * 4xx (401/403/429 incluídos) são daquela requisição ou daquele usuário: se abrissem a janela,
 * um usuário estourando a própria cota derrubaria o upload de todo mundo. Cancelamento (o
 * usuário parou, o turno acabou) também não diz nada sobre o serviço, embora chegue como erro
 * de transporte sem resposta.
 */
export function recordCodeEnvUploadFailure(
  cause: unknown,
  scope = '',
  now: number = Date.now(),
): CodeEnvUploadFailure {
  const code = classifyCodeEnvUploadFailure(cause);
  const failure = cause as HttpFailureShape | null | undefined;
  const status = failure?.response?.status;
  const serviceDown = typeof status !== 'number' || status >= 500;
  if (failure?.isAxiosError === true && serviceDown && !isAbortError(cause)) {
    unavailableUntil.set(scope, now + CODE_ENV_UNAVAILABLE_COOLDOWN_MS);
  }
  return code;
}

/** O ambiente respondeu para o tenant: fecha a janela dele. */
export function recordCodeEnvUploadSuccess(scope = ''): void {
  unavailableUntil.delete(scope);
}

/** Fecha todas as janelas. Só para testes. */
export function resetCodeEnvUploadGate(): void {
  unavailableUntil.clear();
}
