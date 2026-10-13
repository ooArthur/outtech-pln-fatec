const fs = require('fs');
const path = require('path');

/**
 * AI Hub — guarda contra `jest.mock(<pacote real>, factory, { virtual: true })`.
 *
 * O resolvedor do Jest é compartilhado pelos arquivos de teste de um mesmo worker e
 * guarda o id de cada módulo por (arquivo que importa, nome importado). Um mock virtual
 * de um pacote que EXISTE envenena esse cache, e num arquivo seguinte do mesmo worker o
 * código recebe o módulo real enquanto o teste espera o mock — falha que só aparece na
 * rodada completa e depende da ordem (ver client/src/__tests__/noVirtualMocks.spec.ts).
 *
 * Exceção legítima: o helper `mockOptionalModule`, que só usa `virtual` quando o
 * `require.resolve` do módulo falha (módulo realmente ausente).
 */
const ROOT = path.resolve(__dirname, '..');
const TEST_FILE = /\.(spec|test)\.[jt]sx?$/;
const IGNORED_DIRS = new Set(['node_modules', 'coverage', 'data', 'logs', 'uploads']);

function listTestFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        out.push(...listTestFiles(full));
      }
    } else if (TEST_FILE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('mocks virtuais', () => {
  it('nenhum teste da api usa jest.mock virtual de módulo que existe', () => {
    const offenders = listTestFiles(ROOT)
      .filter((file) => path.resolve(file) !== path.resolve(__filename))
      .filter((file) => {
        const source = fs.readFileSync(file, 'utf8');
        if (!/virtual\s*:\s*true/.test(source)) {
          return false;
        }
        /* Só `virtual` dentro do caminho de "módulo ausente" do helper. */
        return !/function mockOptionalModule[\s\S]*require\.resolve\(/.test(source);
      })
      .map((file) => path.relative(ROOT, file));

    expect(offenders).toEqual([]);
  });
});
