export function tableToMatrix(table: HTMLTableElement): string[][] {
  const matrix: string[][] = [];
  for (const row of Array.from(table.rows)) {
    /** rows/cells do HTMLTableElement incluem apenas a tabela externa */
    if (row.closest('table') !== table) {
      continue;
    }
    matrix.push(Array.from(row.cells).map((cell) => (cell.textContent ?? '').trim()));
  }
  return matrix;
}

export function matrixToTSV(matrix: string[][]): string {
  return matrix
    .map((row) => row.map((cell) => cell.replace(/[\t\n\r]+/g, ' ')).join('\t'))
    .join('\n');
}

export function sanitizeForSpreadsheet(cell: string): string {
  if (/^[=+\-@\t\r]/.test(cell)) {
    return `'${cell}`;
  }
  return cell;
}

function csvEscape(cell: string): string {
  if (/[";\n\r]/.test(cell)) {
    return `"${cell.replace(/"/g, '""')}"`;
  }
  return cell;
}

export function matrixToCSV(matrix: string[][]): string {
  return (
    '﻿' +
    matrix.map((row) => row.map((c) => csvEscape(sanitizeForSpreadsheet(c))).join(';')).join('\r\n')
  );
}

function htmlEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function matrixToHTML(matrix: string[][]): string {
  if (matrix.length === 0) {
    return '<table></table>';
  }
  const [header, ...body] = matrix;
  const head = `<thead><tr>${header.map((c) => `<th>${htmlEscape(c)}</th>`).join('')}</tr></thead>`;
  const rows = body
    .map((row) => `<tr>${row.map((c) => `<td>${htmlEscape(c)}</td>`).join('')}</tr>`)
    .join('');
  return `<table>${head}<tbody>${rows}</tbody></table>`;
}

export function exportFilename(ext: 'csv' | 'xlsx'): string {
  const date = new Date().toISOString().slice(0, 10);
  return `tabela-${date}.${ext}`;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
