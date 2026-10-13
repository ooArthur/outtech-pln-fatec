#!/usr/bin/env node
/**
 * Compara o resultado do jest (`--json --outputFile`) com a lista de falhas conhecidas.
 *
 *   node .github/scripts/falhas-conhecidas.mjs <suite> <resultado.json> [lista.json]
 *
 * A régua do CI é "nada novo falhando em relação à base", não "tudo verde": a base
 * herdou falhas que ainda não foram corrigidas.
 *
 * - falha fora da lista → erro (sai com 1);
 * - falha da lista que passou → aviso, para tirar da lista no mesmo PR;
 * - resultado sem nenhum teste executado → erro (o jest caiu antes de rodar).
 *
 * Identificador de uma falha: `<arquivo relativo à raiz> › <describe> › <teste>`; se a
 * suíte nem chegou a rodar os testes (erro de carga ou de hook), só `<arquivo>`. Na lista,
 * `<arquivo> › *` aceita qualquer teste daquele arquivo.
 * Rode a partir da raiz do repositório.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const [suite, resultadoPath, listaPath = '.github/falhas-conhecidas.json'] = process.argv.slice(2);
if (!suite || !resultadoPath) {
  console.error('uso: falhas-conhecidas.mjs <suite> <resultado.json> [lista.json]');
  process.exit(2);
}
if (!existsSync(resultadoPath)) {
  console.log(
    `::error title=${suite}::o jest não gerou ${resultadoPath} (caiu antes de terminar?)`,
  );
  process.exit(1);
}

const resultado = JSON.parse(readFileSync(resultadoPath, 'utf8'));
const listas = JSON.parse(readFileSync(listaPath, 'utf8'));
const conhecidas = new Set(listas[suite] ?? []);
/* `<arquivo> › *` cobre qualquer teste daquele arquivo (um arquivo inteiro que trava, por
 * exemplo). Use com parcimônia: o curinga também esconde falha nova no mesmo arquivo. */
const curingas = [...conhecidas].filter((e) => e.endsWith(' › *')).map((e) => e.slice(0, -1));
const ehConhecida = (f) => conhecidas.has(f) || curingas.some((prefixo) => f.startsWith(prefixo));

if (!resultado.numTotalTests) {
  console.log(`::error title=${suite}::o jest não executou nenhum teste (${resultadoPath})`);
  process.exit(1);
}

const raiz = process.cwd();
const falhas = new Set();
for (const arquivo of resultado.testResults ?? []) {
  const rel = path.relative(raiz, arquivo.name).split(path.sep).join('/');
  const falhos = (arquivo.assertionResults ?? []).filter((t) => t.status === 'failed');
  if (falhos.length > 0) {
    for (const t of falhos) {
      falhas.add([rel, ...(t.ancestorTitles ?? []), t.title].join(' › '));
    }
  } else if (arquivo.status === 'failed') {
    falhas.add(rel);
  }
}

const novas = [...falhas].filter((f) => !ehConhecida(f)).sort();
const resolvidas = [...conhecidas]
  .filter((e) =>
    e.endsWith(' › *') ? ![...falhas].some((f) => f.startsWith(e.slice(0, -1))) : !falhas.has(e),
  )
  .sort();

for (const f of novas) {
  console.log(`::error title=Falha nova (${suite})::${f}`);
}
for (const f of resolvidas) {
  console.log(
    `::notice title=Falha conhecida passou (${suite})::${f} — tire da lista em ${listaPath}`,
  );
}

console.log(
  `${suite}: ${resultado.numPassedTests} passaram, ${resultado.numFailedTests} falharam ` +
    `(${falhas.size} falhas distintas: ${falhas.size - novas.length} conhecidas, ${novas.length} novas; ` +
    `${resolvidas.length} conhecidas passaram).`,
);
process.exit(novas.length > 0 ? 1 : 0);
