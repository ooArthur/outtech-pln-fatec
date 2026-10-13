import fs from 'fs';
import path from 'path';

/**
 * AI Hub — guarda contra `jest.mock(<pacote real>, factory, { virtual: true })`.
 *
 * O resolvedor do Jest é compartilhado pelos arquivos de teste de um mesmo worker e
 * guarda o id de cada módulo por (arquivo que importa, nome importado). Um mock virtual
 * de um pacote que EXISTE envenena esse cache: num arquivo seguinte do mesmo worker o
 * código recebe o módulo real enquanto o teste espera o mock. A falha só aparece na
 * rodada completa e depende da ordem. `virtual` só serve para módulo que não existe.
 */
const SRC = path.resolve(__dirname, '..');
const TEST_FILE = /\.(spec|test)\.[jt]sx?$/;

function listTestFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') {
        out.push(...listTestFiles(full));
      }
    } else if (TEST_FILE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('mocks virtuais', () => {
  it('nenhum teste do packages/api usa jest.mock virtual', () => {
    const self = path.resolve(__filename);
    const offenders = listTestFiles(SRC)
      .filter((file) => path.resolve(file) !== self)
      .filter((file) => /virtual\s*:\s*true/.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC, file));

    expect(offenders).toEqual([]);
  });
});
