const fs = require('fs');
const path = require('path');
const parser = require('@babel/parser');

/**
 * Guarda estática de fiação: TODO call site de `checkBalance` precisa montar
 * suas deps com `syncBudget`.
 *
 * Por que estática, e não só comportamental: os testes unitários de
 * `checkBalance` injetam deps falsas, então passam verdes mesmo quando
 * produção não constrói nada — foi exatamente assim que o bug original
 * atravessou um review completo. `chatV1`/`chatV2` (endpoint assistants) não
 * têm harness de integração barato: dirigi-los exigiria subir o cliente OpenAI
 * e a thread inteira. Esta varredura de AST cobre os três chokepoints de forma
 * uniforme e falha se qualquer um perder o `syncBudget`.
 *
 * O que ela NÃO prova (ver `BaseClient.syncBudget.test.js` para o runtime):
 * que o `syncBudget` construído realmente funciona, nem que ele roda antes da
 * leitura de saldo. Prova só que a dep está presente em cada call site.
 */

const API_ROOT = path.resolve(__dirname, '../..');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', '__tests__', 'specs']);

function collectJsFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }
      collectJsFiles(path.join(dir, entry.name), acc);
    } else if (entry.isFile() && entry.name.endsWith('.js') && !entry.name.includes('.spec.')) {
      acc.push(path.join(dir, entry.name));
    }
  }
  return acc;
}

/** Percorre o AST procurando `CallExpression` cujo callee se chame `checkBalance`. */
function findCheckBalanceCalls(node, acc = []) {
  if (node === null || typeof node !== 'object') {
    return acc;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      findCheckBalanceCalls(child, acc);
    }
    return acc;
  }
  if (node.type === 'CallExpression') {
    const callee = node.callee;
    const name =
      callee?.type === 'Identifier'
        ? callee.name
        : callee?.type === 'MemberExpression' && callee.property?.type === 'Identifier'
          ? callee.property.name
          : null;
    if (name === 'checkBalance') {
      acc.push(node);
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments') {
      continue;
    }
    findCheckBalanceCalls(node[key], acc);
  }
  return acc;
}

function depsHaveSyncBudget(call) {
  return depsHaveKeys(call, ['syncBudget']);
}

/** As deps do call site têm todas estas chaves (literais, sem spread)? */
function depsHaveKeys(call, keys) {
  const deps = call.arguments?.[1];
  if (deps?.type !== 'ObjectExpression') {
    return false;
  }
  const names = new Set(
    deps.properties
      .filter((prop) => prop.type === 'ObjectProperty' || prop.type === 'Property')
      .map((prop) =>
        prop.key?.type === 'Identifier'
          ? prop.key.name
          : prop.key?.type === 'StringLiteral'
            ? prop.key.value
            : null,
      ),
  );
  return keys.every((key) => names.has(key));
}

describe('checkBalance — guarda de fiação do syncBudget', () => {
  const callSites = [];

  beforeAll(() => {
    for (const file of collectJsFiles(API_ROOT)) {
      const source = fs.readFileSync(file, 'utf8');
      if (!source.includes('checkBalance(')) {
        continue;
      }
      const ast = parser.parse(source, {
        sourceType: 'unambiguous',
        allowReturnOutsideFunction: true,
        errorRecovery: true,
      });
      for (const call of findCheckBalanceCalls(ast.program)) {
        callSites.push({ file: path.relative(API_ROOT, file), call });
      }
    }
  });

  test('os chokepoints conhecidos continuam existindo', () => {
    /* Se um call site sumir (renomeado/movido), o teste abaixo passaria vazio
     * e a guarda viraria decoração. Esta âncora impede isso. A geração de imagem
     * (D8) é chokepoint próprio: roda por fora do run e tem pré-checagem própria. */
    const files = [...new Set(callSites.map((site) => site.file))].sort();
    expect(files).toEqual([
      'app/clients/BaseClient.js',
      'app/clients/tools/structured/imageBudget.js',
      'server/controllers/assistants/chatV1.js',
      'server/controllers/assistants/chatV2.js',
    ]);
  });

  test('todo call site de checkBalance passa syncBudget nas deps', () => {
    const missing = callSites
      .filter((site) => !depsHaveSyncBudget(site.call))
      .map((site) => `${site.file}:${site.call.loc?.start.line}`);
    expect(missing).toEqual([]);
  });

  /* Desde a v0.8.8 a admissão RESERVA crédito. Sem as três funções do store, o
   * call site quebra em tempo de execução — e na imagem o erro é engolido pela
   * falha fechada: a geração seria barrada para todo mundo, sem aviso. */
  test('todo call site de checkBalance passa as funções de reserva do store', () => {
    const missing = callSites
      .filter(
        (site) =>
          !depsHaveKeys(site.call, [
            'reserveBalance',
            'renewBalanceReservation',
            'releaseBalanceReservation',
          ]),
      )
      .map((site) => `${site.file}:${site.call.loc?.start.line}`);
    expect(missing).toEqual([]);
  });
});
