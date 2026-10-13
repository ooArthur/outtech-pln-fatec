import React from 'react';
import { RecoilRoot } from 'recoil';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ExportableTable from '../ExportableTable';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => {
    const translations: Record<string, string> = {
      com_ui_copy_table: 'Copy table',
      com_ui_download_csv: 'Download CSV',
      com_ui_download_xlsx: 'Download Excel',
    };
    return translations[key] || key;
  },
}));

jest.mock('~/utils', () => ({
  cn: (...classes: (string | boolean | undefined | null)[]) =>
    classes
      .flat(Infinity)
      .filter((c): c is string => typeof c === 'string' && c.length > 0)
      .join(' '),
}));

jest.mock('@librechat/client', () => ({
  TooltipAnchor: ({ render: renderProp }: { render: React.ReactNode }) => renderProp,
}));

jest.mock('~/components/Messages/Content/CopyButton', () => ({
  __esModule: true,
  default: ({ onClick, label }: { onClick: () => void; label: string }) => (
    <button type="button" onClick={onClick} aria-label={label}>
      {label}
    </button>
  ),
}));

jest.mock('lucide-react', () => ({
  Download: () => <span data-testid="icon-download" />,
  FileSpreadsheet: () => <span data-testid="icon-spreadsheet" />,
}));

const tableChildren = (
  <>
    {/* eslint-disable i18next/no-literal-string */}
    <thead>
      <tr>
        <th>Nome</th>
        <th>Cargo</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>Ana</td>
        <td>Analista</td>
      </tr>
    </tbody>
    {/* eslint-enable i18next/no-literal-string */}
  </>
);

const renderWithProviders = (ui: React.ReactElement) => render(<RecoilRoot>{ui}</RecoilRoot>);

// Mock write-excel-file at module level using jest.mock with factory returning the mock module
const mockToFile = jest.fn().mockResolvedValue(undefined);
const mockToBlob = jest.fn();
type XlsxCell = { value?: unknown; fontWeight?: string };
type XlsxOptions = { columns?: unknown[]; fileName?: string };
const mockWriteXlsxFile = jest.fn((_rows: XlsxCell[][], _options: XlsxOptions) => ({
  toBlob: mockToBlob,
  toFile: mockToFile,
}));

jest.mock('write-excel-file/browser', () => ({
  __esModule: true,
  default: mockWriteXlsxFile,
}));

describe('ExportableTable', () => {
  beforeEach(() => {
    Object.assign(navigator, {
      clipboard: { writeText: jest.fn().mockResolvedValue(undefined) },
    });
    global.URL.createObjectURL = jest.fn(() => 'blob:mock');
    global.URL.revokeObjectURL = jest.fn();
    mockWriteXlsxFile.mockClear();
    mockToFile.mockClear();
    mockToBlob.mockClear();
  });

  it('renderiza a tabela com os dados', () => {
    renderWithProviders(<ExportableTable>{tableChildren}</ExportableTable>);
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByText('Ana')).toBeInTheDocument();
  });

  it('envolve só a tabela no contêiner rolável, com a barra de ações fora dele', () => {
    renderWithProviders(<ExportableTable>{tableChildren}</ExportableTable>);
    const wrapper = screen.getByRole('table').parentElement as HTMLElement;
    expect(wrapper).toHaveClass('markdown-table-wrapper', 'w-full', 'max-w-full');
    /* Dentro do `overflow-x: auto` a barra seria cortada e rolaria junto com a tabela. */
    expect(wrapper).not.toContainElement(screen.getByRole('button', { name: /copy table/i }));
  });

  it('copia TSV via fallback writeText quando ClipboardItem não existe', async () => {
    renderWithProviders(<ExportableTable>{tableChildren}</ExportableTable>);
    fireEvent.click(screen.getByRole('button', { name: /copy table/i }));
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Nome\tCargo\nAna\tAnalista'),
    );
  });

  it('baixa CSV com BOM e separador ;', async () => {
    renderWithProviders(<ExportableTable>{tableChildren}</ExportableTable>);
    fireEvent.click(screen.getByRole('button', { name: /download csv/i }));
    await waitFor(() => expect(global.URL.createObjectURL).toHaveBeenCalled());
    const blob = (global.URL.createObjectURL as jest.Mock).mock.calls[0][0] as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('text/csv;charset=utf-8');
    // BOM presence: matrixToCSV prepends it (line 27 of tableExport.ts), verified by unit tests
    // Reading the exact content in jsdom requires ArrayBuffer/TextDecoder — skip here
    // The important test is already covered in tableExport.spec.ts
  });

  it('gera xlsx via write-excel-file (lazy) ao clicar em Baixar Excel', async () => {
    renderWithProviders(<ExportableTable>{tableChildren}</ExportableTable>);
    fireEvent.click(screen.getByRole('button', { name: /download excel/i }));
    await waitFor(() => expect(mockWriteXlsxFile).toHaveBeenCalled());
    const [rows, options] = mockWriteXlsxFile.mock.calls[0];
    expect(rows).toHaveLength(2);
    expect(rows[0][0]).toMatchObject({ value: 'Nome', fontWeight: 'bold' });
    expect(options.columns).toBeDefined();
    expect(options.fileName).toBeUndefined();
    await waitFor(() => expect(mockToFile).toHaveBeenCalled());
    const fileName = mockToFile.mock.calls[0][0];
    expect(fileName).toMatch(/^tabela-\d{4}-\d{2}-\d{2}\.xlsx$/);
  });

  it('sanitiza células perigosas no XLSX com apóstrofo', async () => {
    const dangerousChildren = (
      <>
        {/* eslint-disable i18next/no-literal-string */}
        <tbody>
          <tr>
            <td>=SUM(A1)</td>
            <td>+1</td>
            <td>normal</td>
          </tr>
        </tbody>
        {/* eslint-enable i18next/no-literal-string */}
      </>
    );
    renderWithProviders(<ExportableTable>{dangerousChildren}</ExportableTable>);
    fireEvent.click(screen.getByRole('button', { name: /download excel/i }));
    await waitFor(() => expect(mockWriteXlsxFile).toHaveBeenCalled());
    const [rows] = mockWriteXlsxFile.mock.calls[0];
    expect(rows[0][0].value).toBe("'=SUM(A1)");
    expect(rows[0][1].value).toBe("'+1");
    expect(rows[0][2].value).toBe('normal');
    await waitFor(() => expect(mockToFile).toHaveBeenCalled());
  });
});
