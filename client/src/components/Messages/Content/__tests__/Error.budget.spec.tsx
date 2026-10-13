import { render, screen } from '@testing-library/react';
import ptBR from '~/locales/pt-BR/translation.json';
import Error from '../Error';

/**
 * `localize` real o suficiente: resolve a chave no arquivo pt-BR e substitui
 * os placeholders. Usar chaves cruas aqui esconderia justamente o que estes
 * testes precisam ver — a FRASE que a pessoa bloqueada lê.
 */
const localize = (key: string, values?: Record<string, unknown>) => {
  const template = (ptBR as Record<string, string>)[key];
  if (!template) {
    return key;
  }
  return template.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(values?.[name] ?? ''));
};

let mockCostTracking: { currency: string; usdRate: number } | undefined;

jest.mock('~/hooks', () => ({
  useLocalize: () => localize,
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'pt-BR' } }),
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { costTracking: mockCostTracking } }),
}));

const violation = (extra: Record<string, unknown>) =>
  JSON.stringify({
    type: 'token_balance',
    balance: 0,
    tokenCost: 1200,
    promptTokens: 412,
    ...extra,
  });

const budgetViolation = (extra: Record<string, unknown> = {}) =>
  violation({
    budgetMode: true,
    periodLimitUsd: 25,
    usedUsd: 25,
    renewsAt: '2026-09-01T03:00:00.000Z',
    timezone: 'America/Sao_Paulo',
    ...extra,
  });

/* O despachante (`Error/index.tsx`) e o `BalanceError` usam hooks: renderiza como componente. */
const renderError = (text: string) => render(<Error text={text} />);

/** Mensagem nativa do Balance do upstream (créditos de token), em pt-BR. */
const nativeBalance = /Você não tem créditos de token suficientes para este pedido/;

beforeEach(() => {
  mockCostTracking = undefined;
});

describe('Error — bloqueio por orçamento', () => {
  it('diz o percentual utilizado, o valor do orçamento e que as mensagens foram pausadas', () => {
    renderError(budgetViolation());
    expect(
      screen.getByText(/Você utilizou 100% do seu orçamento de US\$ ?25,00 este mês/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Suas mensagens foram pausadas até a renovação ou ampliação do limite/),
    ).toBeInTheDocument();
  });

  /**
   * Os `X,XX` do texto aprovado são ilustrativos. Publicá-los literalmente é
   * um modo de falha real — a mensagem pareceria um placeholder esquecido.
   */
  it('interpola o valor real, nunca o placeholder US$ X,XX do texto aprovado', () => {
    renderError(budgetViolation());
    const text = document.body.textContent ?? '';
    expect(text).toContain('25,00');
    expect(text).not.toMatch(/X,XX/);
    expect(text).not.toMatch(/Y,YY/);
    expect(text).not.toMatch(/\{\{\d\}\}/);
  });

  /**
   * O bloqueio NÃO implica 100%: `checkBalance` barra quando o saldo não cobre
   * o custo estimado da mensagem. Quem está em 82% com um prompt grande chega
   * aqui, e não pode ler que gastou tudo.
   */
  it.each([
    [20.5, '82'],
    [12.5, '50'],
    [24.75, '99'],
  ])('mostra o percentual real (%p USD gastos)', (usedUsd, expected) => {
    renderError(budgetViolation({ usedUsd }));
    expect(
      screen.getByText(new RegExp(`Você utilizou ${expected}% do seu orçamento`)),
    ).toBeInTheDocument();
  });

  /* 99,6% arredondado para cima diria a quem ainda tem saldo que ele gastou
   * tudo. Trunca, nunca sobe. */
  it('quem está em 99,6% não lê 100%', () => {
    renderError(budgetViolation({ usedUsd: 24.9 }));
    expect(screen.getByText(/Você utilizou 99,6% do seu orçamento/)).toBeInTheDocument();
    expect(screen.queryByText(/Você utilizou 100%/)).not.toBeInTheDocument();
  });

  it('quem consumiu o orçamento inteiro lê exatamente 100%', () => {
    renderError(budgetViolation({ usedUsd: 25 }));
    expect(screen.getByText(/Você utilizou 100% do seu orçamento/)).toBeInTheDocument();
  });

  /* Orçamento reduzido depois do gasto: 112% não é um número para mostrar. */
  it('gasto acima do orçamento ainda lê 100%, não 112%', () => {
    renderError(budgetViolation({ usedUsd: 28 }));
    expect(screen.getByText(/Você utilizou 100% do seu orçamento/)).toBeInTheDocument();
    expect(screen.queryByText(/112/)).not.toBeInTheDocument();
  });

  /* Backend anterior a este payload não manda `usedUsd`. Melhor a frase sem
   * percentual do que um percentual inventado. */
  it('sem usedUsd no payload, cai no texto sem percentual', () => {
    renderError(budgetViolation({ usedUsd: undefined }));
    expect(
      screen.getByText(/O saldo do seu orçamento de US\$ ?25,00 não cobre esta mensagem/),
    ).toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(/%/);
  });

  it('não vaza tokenCredits na mensagem de orçamento', () => {
    renderError(budgetViolation());
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(nativeBalance);
    expect(text).not.toMatch(/créditos|tokens/);
    expect(text).not.toMatch(/1[.,]?200/);
    expect(text).not.toMatch(/412/);
  });

  /**
   * O caso de hoje em produção: 3.653 pessoas com teto US$ 0. "Você usou
   * US$ 0,00 do seu limite de US$ 0,00" é absurdo — e acusa alguém que não
   * gastou nada. A frase precisa dizer que não há verba alocada.
   */
  it('orçamento zero diz que ainda não foi configurado e o que fazer', () => {
    renderError(budgetViolation({ periodLimitUsd: 0, usedUsd: 0 }));
    expect(
      screen.getByText(/Seu orçamento mensal ainda não foi configurado pelo administrador/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/solicite a liberação de um valor no setor responsável/),
    ).toBeInTheDocument();
  });

  /**
   * O ponto inteiro desta mudança. `0 / 0` não é 100%, e nenhuma das formas
   * de errar isso pode chegar à tela.
   */
  it('orçamento zero NÃO afirma percentual nenhum', () => {
    renderError(budgetViolation({ periodLimitUsd: 0, usedUsd: 0 }));
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/%/);
    expect(text).not.toMatch(/NaN/);
    expect(text).not.toMatch(/Infinity/);
    expect(text).not.toMatch(/100/);
    /* E também não exibe "US$ 0,00": o texto aprovado não cita valor nenhum
     * neste caso, o que evita a leitura de "seu orçamento é zero reais". */
    expect(text).not.toMatch(/0,00/);
  });

  it('orçamento zero com gasto residual ainda não vira Infinity%', () => {
    renderError(budgetViolation({ periodLimitUsd: 0, usedUsd: 3 }));
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/Infinity/);
    expect(text).not.toMatch(/NaN/);
    expect(text).toMatch(/ainda não foi configurado pelo administrador/);
  });

  /**
   * Sem o marcador `budgetMode`, um deploy no Balance nativo do upstream tem
   * que continuar vendo a mensagem original — é o outro dos dois caminhos.
   */
  it('sem o marcador budgetMode, renderiza a mensagem nativa do Balance', () => {
    renderError(violation({}));
    expect(screen.getByText(nativeBalance)).toBeInTheDocument();
    expect(screen.getByText(/Tamanho do prompt: 412 tokens/)).toBeInTheDocument();
    expect(screen.queryByText(/orçamento/)).not.toBeInTheDocument();
  });

  /**
   * O marcador é a ÚNICA coisa que separa os dois caminhos — não a presença
   * dos campos monetários. Um payload com teto numérico mas sem marcador
   * continua sendo Balance nativo e tem que renderizar como tal; se o
   * renderizador passar a inferir o modo pelos campos, deploys upstream
   * começam a receber uma mensagem que não é deles.
   */
  it('teto numérico SEM o marcador continua no caminho nativo', () => {
    renderError(
      violation({
        periodLimitUsd: 25,
        renewsAt: '2026-09-01T03:00:00.000Z',
        timezone: 'America/Sao_Paulo',
      }),
    );
    expect(screen.getByText(nativeBalance)).toBeInTheDocument();
    expect(screen.queryByText(/orçamento/)).not.toBeInTheDocument();
  });

  it('marcador presente mas sem teto numérico volta à mensagem nativa', () => {
    renderError(violation({ budgetMode: true }));
    expect(screen.getByText(nativeBalance)).toBeInTheDocument();
  });

  /* O texto aprovado não cita data ("até a renovação ou ampliação do
   * limite"), então o payload pode vir com ou sem `renewsAt` sem mudar nada. */
  it('não promete data de renovação, com ou sem renewsAt no payload', () => {
    renderError(budgetViolation({ renewsAt: undefined, timezone: undefined }));
    expect(
      screen.getByText(/Você utilizou 100% do seu orçamento de US\$ ?25,00/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/setembro/)).not.toBeInTheDocument();
  });

  /**
   * Moeda de exibição do deploy, com a taxa do servidor. Taxa 1 implícita
   * produziria "R$ 25,00" para um teto de US$ 25 — número errado, símbolo
   * certo, ninguém percebe.
   */
  it('exibe o teto na moeda configurada, convertido pela taxa do servidor', () => {
    mockCostTracking = { currency: 'BRL', usdRate: 5.18 };
    renderError(budgetViolation());
    expect(screen.getByText(/R\$ ?129,50/)).toBeInTheDocument();
    expect(screen.queryByText(/R\$ ?25,00/)).not.toBeInTheDocument();
  });
});

/**
 * D7. A trava do agente interrompe um run NO MEIO. Com a mensagem de envio, a
 * pessoa leria "utilizou 100%" enquanto o extrato mostrava outro número.
 */
describe('Error — agente interrompido pelo orçamento', () => {
  it('diz que a execução foi interrompida e que a resposta pode estar incompleta', () => {
    renderError(budgetViolation({ runStopped: true, usedUsd: 3, modelCalls: 4 }));

    expect(
      screen.getByText(
        /A execução do agente foi interrompida para não ultrapassar o seu orçamento/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/A resposta pode estar incompleta/)).toBeInTheDocument();
    expect(screen.queryByText(/Você utilizou/)).not.toBeInTheDocument();
  });

  it('sem o marcador, continua a mensagem do bloqueio no envio', () => {
    renderError(budgetViolation());

    expect(screen.queryByText(/A execução do agente foi interrompida/)).not.toBeInTheDocument();
  });
});

/**
 * D13. Cada envio é julgado pelo custo DELE: numa conversa longa o histórico é
 * reenviado a cada mensagem, e quem ainda tem saldo para um chat novo não pode
 * ler "você atingiu o limite".
 */
describe('Error — conversa grande demais para o saldo', () => {
  it('orienta a abrir um chat novo, sem dizer que o limite acabou', () => {
    renderError(budgetViolation({ usedUsd: 24.5, blockReason: 'conversation_too_long' }));

    expect(screen.getByText(/Esta conversa ficou grande demais/)).toBeInTheDocument();
    expect(screen.getByText(/Abra um chat novo para continuar/)).toBeInTheDocument();
    expect(screen.queryByText(/Você utilizou/)).not.toBeInTheDocument();
    expect(screen.queryByText(/pausadas/)).not.toBeInTheDocument();
  });

  it('sem o motivo, é o bloqueio de limite de sempre', () => {
    renderError(budgetViolation());

    expect(screen.queryByText(/Abra um chat novo/)).not.toBeInTheDocument();
    expect(screen.getByText(/Você utilizou 100% do seu orçamento/)).toBeInTheDocument();
  });
});

describe('Error — resposta encurtada pelo saldo', () => {
  it('avisa que a resposta atingiu o limite aplicado pelo orçamento', () => {
    renderError(JSON.stringify({ type: 'budget_output_capped' }));

    expect(
      screen.getByText(
        /A resposta atingiu o limite de tamanho aplicado para não ultrapassar o saldo do seu orçamento e pode estar incompleta/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Something went wrong/)).not.toBeInTheDocument();
  });
});
