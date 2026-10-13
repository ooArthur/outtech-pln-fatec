/**
 * "My files" (table) and the side panel must hand the stored file identity to
 * `ImagePreview`, otherwise an expired signed URL can never be re-issued.
 */
import { render, screen } from '@testing-library/react';
import { FileSources } from 'librechat-data-provider';
import type { Row } from '@tanstack/react-table';
import type { TFile } from 'librechat-data-provider';
import PanelFileCell from '~/components/SidePanel/Files/PanelFileCell';
import { columns } from '../Table/Columns';
import ComposerImage from '../Image';

jest.mock('~/components/Chat/Input/Files/ImagePreview', () => ({
  __esModule: true,
  default: ({ file }: { file?: unknown }) => (
    <div data-testid="preview-file">{JSON.stringify(file ?? null)}</div>
  ),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const file = {
  file_id: 'f-1',
  user: 'owner-1',
  source: FileSources.s3,
  type: 'image/webp',
  filename: 'plot.webp',
  filepath: 'https://bucket.s3.amazonaws.com/k.webp?X-Amz-Signature=x',
} as TFile;

const row = { original: file } as Row<TFile>;
const identity = () => JSON.parse(screen.getByTestId('preview-file').textContent ?? 'null');

it('My files table passes the stored file to the thumbnail', () => {
  const filenameColumn = columns.find(
    (column) => 'accessorKey' in column && column.accessorKey === 'filename',
  );
  const Cell = filenameColumn?.cell as (props: { row: Row<TFile> }) => JSX.Element;
  render(<Cell row={row} />);
  expect(identity()).toMatchObject({ file_id: 'f-1', user: 'owner-1', source: FileSources.s3 });
});

it('side panel cell passes the stored file to the thumbnail', () => {
  render(<PanelFileCell row={row as Row<TFile | undefined>} />);
  expect(identity()).toMatchObject({ file_id: 'f-1', user: 'owner-1', source: FileSources.s3 });
});

it('composer image forwards the identity it receives from FileRow', () => {
  render(
    <ComposerImage
      url={file.filepath}
      onDelete={() => undefined}
      progress={1}
      source={FileSources.s3}
      file={{ file_id: 'f-1', user: 'viewer-1', source: FileSources.s3 }}
    />,
  );
  expect(identity()).toEqual({ file_id: 'f-1', user: 'viewer-1', source: FileSources.s3 });
});
