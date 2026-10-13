import React, { useRef, useState, useCallback, useEffect } from 'react';
import { Download, FileSpreadsheet } from 'lucide-react';
import { TooltipAnchor } from '@librechat/client';
import CopyButton from '~/components/Messages/Content/CopyButton';
import {
  tableToMatrix,
  matrixToTSV,
  matrixToCSV,
  matrixToHTML,
  downloadBlob,
  exportFilename,
  sanitizeForSpreadsheet,
} from '~/utils/tableExport';
import { useLocalize } from '~/hooks';

const XLSX_MAX_COL_WIDTH = 60;

interface ExportableTableProps extends React.TableHTMLAttributes<HTMLTableElement> {
  node?: unknown;
}

const ExportableTable: React.FC<ExportableTableProps> = ({ children, node: _node, ...props }) => {
  const localize = useLocalize();
  const tableRef = useRef<HTMLTableElement>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isCopied, setIsCopied] = useState(false);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    };
  }, []);

  const getMatrix = useCallback(() => {
    if (!tableRef.current) {
      return [];
    }
    return tableToMatrix(tableRef.current);
  }, []);

  const handleCopy = useCallback(async () => {
    const matrix = getMatrix();
    if (matrix.length === 0) {
      return;
    }
    const tsv = matrixToTSV(matrix);
    try {
      if (typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/plain': new Blob([tsv], { type: 'text/plain' }),
            'text/html': new Blob([matrixToHTML(matrix)], { type: 'text/html' }),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(tsv);
      }
      setIsCopied(true);
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
      timeoutRef.current = setTimeout(() => setIsCopied(false), 2000);
    } catch {
      /** clipboard indisponível (permissão/contexto) — sem feedback de sucesso */
    }
  }, [getMatrix]);

  const handleCSV = useCallback(() => {
    const matrix = getMatrix();
    if (matrix.length === 0) {
      return;
    }
    downloadBlob(
      new Blob([matrixToCSV(matrix)], { type: 'text/csv;charset=utf-8' }),
      exportFilename('csv'),
    );
  }, [getMatrix]);

  const handleXLSX = useCallback(async () => {
    const matrix = getMatrix();
    if (matrix.length === 0) {
      return;
    }

    const { default: writeXlsxFile } = (await import('write-excel-file/browser')) as any;
    const rows = matrix.map((row, rowIndex) =>
      row.map((cell) => ({
        value: sanitizeForSpreadsheet(cell),
        ...(rowIndex === 0 ? { fontWeight: 'bold' as const } : {}),
      })),
    );
    const columns = (matrix[0] ?? []).map((_, colIndex) => ({
      width: Math.min(
        XLSX_MAX_COL_WIDTH,
        Math.max(10, ...matrix.map((row) => (row[colIndex] ?? '').length)),
      ),
    }));
    await writeXlsxFile(rows, { columns }).toFile(exportFilename('xlsx'));
  }, [getMatrix]);

  const csvLabel = localize('com_ui_download_csv');
  const xlsxLabel = localize('com_ui_download_xlsx');

  return (
    <div className="group relative">
      <div className="invisible absolute -top-1 right-0 z-10 flex items-center gap-1 rounded-md bg-surface-primary-alt p-0.5 opacity-0 transition-opacity duration-150 focus-within:visible focus-within:opacity-100 group-hover:visible group-hover:opacity-100">
        <CopyButton
          iconOnly
          isCopied={isCopied}
          onClick={handleCopy}
          label={localize('com_ui_copy_table')}
        />
        <TooltipAnchor
          description={csvLabel}
          render={
            <button
              type="button"
              onClick={handleCSV}
              aria-label={csvLabel}
              className="rounded-lg p-1.5 text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            >
              <Download size={18} aria-hidden="true" />
            </button>
          }
        />
        <TooltipAnchor
          description={xlsxLabel}
          render={
            <button
              type="button"
              onClick={handleXLSX}
              aria-label={xlsxLabel}
              className="rounded-lg p-1.5 text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            >
              <FileSpreadsheet size={18} aria-hidden="true" />
            </button>
          }
        />
      </div>
      {/* Contêiner rolável horizontal do upstream (`.markdown-table-wrapper`) envolvendo só
       * a `<table>`: a barra de ações fica fora dele, então o `overflow-x: auto` não a corta
       * e ela não rola junto com a tabela. */}
      <div className="markdown-table-wrapper w-full max-w-full">
        <table ref={tableRef} {...props}>
          {children}
        </table>
      </div>
    </div>
  );
};

export default ExportableTable;
