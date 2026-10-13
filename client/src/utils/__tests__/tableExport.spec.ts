/** @jest-environment jsdom */
import {
  tableToMatrix,
  matrixToTSV,
  matrixToCSV,
  matrixToHTML,
  exportFilename,
  sanitizeForSpreadsheet,
} from '../tableExport';

function makeTable(html: string): HTMLTableElement {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div.querySelector('table') as HTMLTableElement;
}

describe('tableToMatrix', () => {
  it('extrai header e linhas como matriz de strings', () => {
    const table = makeTable(
      '<table><thead><tr><th>Nome</th><th>Cargo</th></tr></thead>' +
        '<tbody><tr><td>Ana</td><td>Analista</td></tr>' +
        '<tr><td>Bruno</td><td>Dev</td></tr></tbody></table>',
    );
    expect(tableToMatrix(table)).toEqual([
      ['Nome', 'Cargo'],
      ['Ana', 'Analista'],
      ['Bruno', 'Dev'],
    ]);
  });

  it('ignora tabelas aninhadas (usa só células da tabela externa)', () => {
    const table = makeTable(
      '<table><tbody><tr><td>fora<table><tbody><tr><td>dentro</td></tr></tbody></table></td>' +
        '<td>b</td></tr></tbody></table>',
    );
    const matrix = tableToMatrix(table);
    expect(matrix).toHaveLength(1);
    expect(matrix[0]).toHaveLength(2);
  });
});

describe('matrixToTSV', () => {
  it('separa por tab e junta linhas com \\n', () => {
    expect(
      matrixToTSV([
        ['a', 'b'],
        ['c', 'd'],
      ]),
    ).toBe('a\tb\nc\td');
  });

  it('substitui tabs e quebras de linha dentro da célula por espaço', () => {
    expect(matrixToTSV([['a\tx', 'b\ny']])).toBe('a x\tb y');
  });
});

describe('matrixToCSV', () => {
  it('começa com BOM e usa ; e CRLF', () => {
    const csv = matrixToCSV([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(csv).toBe('﻿a;b\r\nc;d');
  });

  it('NÃO inclui linha sep=;', () => {
    expect(matrixToCSV([['a']])).not.toContain('sep=');
  });

  it('quota células com ; aspas ou quebra de linha (RFC 4180)', () => {
    const csv = matrixToCSV([['a;1', 'diz "oi"', 'li\nnha', 'normal']]);
    expect(csv).toBe('﻿"a;1";"diz ""oi""";"li\nnha";normal');
  });
});

describe('matrixToHTML', () => {
  it('gera tabela com th na primeira linha e escapa HTML', () => {
    const html = matrixToHTML([
      ['Nome <b>', 'B'],
      ['a & c', 'd'],
    ]);
    expect(html).toBe(
      '<table><thead><tr><th>Nome &lt;b&gt;</th><th>B</th></tr></thead>' +
        '<tbody><tr><td>a &amp; c</td><td>d</td></tr></tbody></table>',
    );
  });
});

describe('exportFilename', () => {
  it('usa o padrão tabela-YYYY-MM-DD.ext', () => {
    expect(exportFilename('csv')).toMatch(/^tabela-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(exportFilename('xlsx')).toMatch(/^tabela-\d{4}-\d{2}-\d{2}\.xlsx$/);
  });
});

describe('sanitizeForSpreadsheet', () => {
  it('prefixa células iniciadas com =, +, -, @, tab, CR com apóstrofo', () => {
    expect(sanitizeForSpreadsheet('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(sanitizeForSpreadsheet('+1')).toBe("'+1");
    expect(sanitizeForSpreadsheet('-1')).toBe("'-1");
    expect(sanitizeForSpreadsheet('@x')).toBe("'@x");
    expect(sanitizeForSpreadsheet('\t123')).toBe("'\t123");
    expect(sanitizeForSpreadsheet('\r456')).toBe("'\r456");
  });

  it('NÃO modifica células normais', () => {
    expect(sanitizeForSpreadsheet('normal')).toBe('normal');
    expect(sanitizeForSpreadsheet('123')).toBe('123');
    expect(sanitizeForSpreadsheet('a=b')).toBe('a=b');
  });
});

describe('matrixToCSV com sanitização', () => {
  it('prefixa células perigosas com apóstrofo no CSV', () => {
    const csv = matrixToCSV([['=SUM(A1)', '+1', '-1', '@x', 'normal']]);
    expect(csv).toContain("'=SUM(A1)");
    expect(csv).toContain("'+1");
    expect(csv).toContain("'-1");
    expect(csv).toContain("'@x");
    expect(csv).toContain(';normal'); // 'normal' SEM apóstrofo
    expect(csv).not.toContain(";'normal"); // garante que 'normal' não tem apóstrofo
  });
});

describe('matrixToTSV sem sanitização', () => {
  it('NÃO prefixa células perigosas no TSV', () => {
    const tsv = matrixToTSV([['=SUM(A1)', 'normal']]);
    expect(tsv).toBe('=SUM(A1)\tnormal');
    expect(tsv).not.toContain("'=");
  });
});
