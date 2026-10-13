/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import Files from '../Files';

jest.mock('~/Providers', () => ({
  useFileMapContext: () => ({}),
  useShareContext: () => ({}),
}));
jest.mock(
  '~/components/Chat/Input/Files/FileContainer',
  () =>
    ({ onClick }: { onClick: () => void }) => <button onClick={onClick}>file action</button>,
);
jest.mock(
  '../Image',
  () =>
    ({
      imagePath,
      alignRight,
      file,
    }: {
      imagePath: string;
      alignRight?: boolean;
      file?: { file_id?: string; user?: string; source?: string } | null;
    }) => (
      <div
        data-testid="image-preview"
        data-src={imagePath}
        data-aligned-right={String(alignRight)}
        data-file-id={file?.file_id}
        data-file-user={file?.user}
        data-file-source={file?.source}
      >
        image preview
      </div>
    ),
);
jest.mock(
  '../FilePreviewDialog',
  () =>
    ({ open, deliveryPath }: { open: boolean; deliveryPath?: string }) =>
      open ? <div>preview: {deliveryPath}</div> : null,
);

it('exposes extracted image text without changing ordinary image previews', () => {
  render(
    <Files
      message={
        {
          files: [
            { file_id: 'text-image', type: 'image/png', llmDeliveryPath: 'text' },
            { file_id: 'image', type: 'image/png' },
          ],
        } as TMessage
      }
    />,
  );
  expect(screen.getAllByText('image preview')).toHaveLength(1);
  expect(screen.getByTestId('image-preview')).toHaveAttribute('data-aligned-right', 'true');
  fireEvent.click(screen.getByText('file action'));
  expect(screen.getByText('preview: text')).toBeInTheDocument();
});

/* A identidade do arquivo é o que deixa a imagem renovar a URL assinada que já venceu. */
it('hands the stored file identity to Image so an expired signed URL can be re-issued', () => {
  const filepath = 'https://bucket.s3.amazonaws.com/t/tA/images/user-1/photo.png?X-Amz-Signature=x';
  const message = {
    messageId: 'msg-1',
    files: [
      {
        file_id: 'img-1',
        user: 'user-1',
        source: 's3',
        type: 'image/png',
        filename: 'photo.png',
        filepath,
      },
    ],
  } as unknown as TMessage;

  render(<Files message={message} />);

  const image = screen.getByTestId('image-preview');
  expect(image).toHaveAttribute('data-src', filepath);
  expect(image).toHaveAttribute('data-file-id', 'img-1');
  expect(image).toHaveAttribute('data-file-user', 'user-1');
  expect(image).toHaveAttribute('data-file-source', 's3');
});
