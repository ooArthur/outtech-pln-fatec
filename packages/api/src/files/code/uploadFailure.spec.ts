import { ErrorTypes } from 'librechat-data-provider';
import {
  resetCodeEnvUploadGate,
  getCodeEnvUploadFailure,
  createCodeEnvUploadError,
  recordCodeEnvUploadSuccess,
  recordCodeEnvUploadFailure,
  assertCodeEnvUploadAvailable,
  classifyCodeEnvUploadFailure,
  CODE_ENV_UNAVAILABLE_COOLDOWN_MS,
} from './uploadFailure';

const httpFailure = (status?: number) => ({
  isAxiosError: true,
  message: status ? `Request failed with status code ${status}` : 'timeout of 120000ms exceeded',
  ...(status ? { response: { status } } : {}),
});

describe('classifyCodeEnvUploadFailure', () => {
  it.each([400, 413, 415, 422])('trata %i como recusa do arquivo', (status) => {
    expect(classifyCodeEnvUploadFailure(httpFailure(status))).toBe(ErrorTypes.CODE_ENV_REJECTED);
  });

  it.each([401, 403, 408, 429, 500, 502, 503])(
    'trata %i como indisponibilidade do ambiente',
    (status) => {
      expect(classifyCodeEnvUploadFailure(httpFailure(status))).toBe(
        ErrorTypes.CODE_ENV_UNAVAILABLE,
      );
    },
  );

  it('trata ausência de resposta (timeout, conexão recusada) como indisponibilidade', () => {
    expect(classifyCodeEnvUploadFailure(httpFailure())).toBe(ErrorTypes.CODE_ENV_UNAVAILABLE);
    expect(classifyCodeEnvUploadFailure(new Error('ECONNREFUSED'))).toBe(
      ErrorTypes.CODE_ENV_UNAVAILABLE,
    );
    expect(classifyCodeEnvUploadFailure(undefined)).toBe(ErrorTypes.CODE_ENV_UNAVAILABLE);
  });
});

describe('getCodeEnvUploadFailure', () => {
  it('reconhece só os tipos do ambiente de código', () => {
    const typed = createCodeEnvUploadError('detalhe interno', ErrorTypes.CODE_ENV_REJECTED);
    expect(getCodeEnvUploadFailure(typed)).toBe(ErrorTypes.CODE_ENV_REJECTED);

    /** `code` de erro de sistema do Node não pode ser confundido com o nosso. */
    expect(getCodeEnvUploadFailure(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe(
      undefined,
    );
    expect(getCodeEnvUploadFailure(new Error('Error processing file'))).toBeUndefined();
    expect(getCodeEnvUploadFailure(null)).toBeUndefined();
  });

  /**
   * Quando a espera do 429 não cabe no orçamento, a recuperação do upload troca o erro pelo
   * `CODE_API_RATE_LIMITED`. Sem este mapeamento o cliente perderia a mensagem do ambiente
   * indisponível e mostraria o erro genérico.
   */
  it('trata o limite de requisições esgotado na recuperação como indisponibilidade', () => {
    const rateLimited = Object.assign(new Error('Code API rate limit reached while uploading'), {
      code: 'CODE_API_RATE_LIMITED',
      status: 429,
    });
    expect(getCodeEnvUploadFailure(rateLimited)).toBe(ErrorTypes.CODE_ENV_UNAVAILABLE);
  });
});

describe('janela de indisponibilidade', () => {
  const t0 = 1_000_000;
  const tenant = 'tenant-a';

  beforeEach(resetCodeEnvUploadGate);

  const isOpen = (scope: string, now: number) => {
    try {
      assertCodeEnvUploadAvailable(scope, now);
      return false;
    } catch (error) {
      expect(getCodeEnvUploadFailure(error)).toBe(ErrorTypes.CODE_ENV_UNAVAILABLE);
      return true;
    }
  };

  it('deixa passar enquanto não houve falha', () => {
    expect(isOpen(tenant, t0)).toBe(false);
  });

  it.each([500, 502, 503, 504, undefined])(
    'abre depois de falha do serviço (%s) e falha na hora com o tipo certo',
    (status) => {
      recordCodeEnvUploadFailure(httpFailure(status), tenant, t0);
      expect(isOpen(tenant, t0 + 1)).toBe(true);
    },
  );

  it('fecha sozinha ao fim do intervalo', () => {
    recordCodeEnvUploadFailure(httpFailure(), tenant, t0);
    expect(isOpen(tenant, t0 + CODE_ENV_UNAVAILABLE_COOLDOWN_MS - 1)).toBe(true);
    expect(isOpen(tenant, t0 + CODE_ENV_UNAVAILABLE_COOLDOWN_MS)).toBe(false);
  });

  it('fecha no primeiro sucesso', () => {
    recordCodeEnvUploadFailure(httpFailure(503), tenant, t0);
    recordCodeEnvUploadSuccess(tenant);
    expect(isOpen(tenant, t0 + 1)).toBe(false);
  });

  /** A falha que um tenant viu não pode degradar o upload de outro. */
  it('é por tenant', () => {
    recordCodeEnvUploadFailure(httpFailure(503), tenant, t0);
    expect(isOpen(tenant, t0 + 1)).toBe(true);
    expect(isOpen('tenant-b', t0 + 1)).toBe(false);
    expect(isOpen('', t0 + 1)).toBe(false);
  });

  it('não abre quando o ambiente recusou o arquivo (o serviço está de pé)', () => {
    expect(recordCodeEnvUploadFailure(httpFailure(413), tenant, t0)).toBe(
      ErrorTypes.CODE_ENV_REJECTED,
    );
    expect(isOpen(tenant, t0 + 1)).toBe(false);
  });

  /**
   * 401/403/429 dizem respeito a um usuário (credencial, cota). O cliente ainda recebe
   * "indisponível", mas a janela vale para o tenant inteiro: não pode abrir por isso.
   */
  it.each([401, 403, 408, 429])(
    'não abre por %i, que é de um usuário e não do serviço',
    (status) => {
      expect(recordCodeEnvUploadFailure(httpFailure(status), tenant, t0)).toBe(
        ErrorTypes.CODE_ENV_UNAVAILABLE,
      );
      expect(isOpen(tenant, t0 + 1)).toBe(false);
    },
  );

  /**
   * Falha anterior à chamada HTTP (credencial de um usuário, validação local) é daquela
   * requisição. Se abrisse a janela, um usuário com problema derrubaria o upload de todos.
   */
  it('não abre por erro que não veio do transporte HTTP', () => {
    expect(
      recordCodeEnvUploadFailure(
        new Error('Code API JWT auth requires tenant context'),
        tenant,
        t0,
      ),
    ).toBe(ErrorTypes.CODE_ENV_UNAVAILABLE);
    expect(isOpen(tenant, t0 + 1)).toBe(false);
  });

  /**
   * O upload recebe o sinal do turno: parar a resposta, ou o turno terminar, cancela a chamada,
   * que chega como erro de transporte sem resposta. Abrir a janela por isso faria um usuário
   * que clicou em parar travar o ambiente de código do tenant por 30 s.
   */
  it('não abre quando o upload foi cancelado', () => {
    const canceled = { ...httpFailure(), name: 'CanceledError', code: 'ERR_CANCELED' };
    recordCodeEnvUploadFailure(canceled, tenant, t0);
    expect(isOpen(tenant, t0 + 1)).toBe(false);
  });
});
