/**
 * Coverage for `useFreshFileUrl` — keeps stored images renderable after the
 * signed URL persisted in the message expires (S3 presigned URLs live 120 s).
 *
 * The server call is the only mock: React Query dedupe/caching and the hook's
 * own state machine run for real, because that is where the bug lived.
 */
import { useState } from 'react';
import { FileSources } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import type { RefreshableFile } from '../useFreshFileUrl';
import useFreshFileUrl, { isExpiredSignedUrl } from '../useFreshFileUrl';
import { ShareContext } from '~/Providers/ShareContext';

const mockGetFileDownloadURL = jest.fn();
const mockGetSharedFileURL = jest.fn();
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getFileDownloadURL: (...args: unknown[]) => mockGetFileDownloadURL(...args),
      getSharedFileURL: (...args: unknown[]) => mockGetSharedFileURL(...args),
    },
  };
});

/** `YYYYMMDDTHHMMSSZ`, the `X-Amz-Date` format. */
const amzDate = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

const signedUrl = (signedAtMs: number, signature = 'persisted', expiresIn = 120) =>
  'https://bucket.s3.us-east-1.amazonaws.com/t/tenantA/images/user-1/file-1.webp' +
  `?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=${amzDate(signedAtMs)}` +
  `&X-Amz-Expires=${expiresIn}&X-Amz-SignedHeaders=host&X-Amz-Signature=${signature}`;

const s3File: RefreshableFile = { file_id: 'file-1', user: 'user-1', source: FileSources.s3 };

function Harness({ url, file }: { url: string; file?: RefreshableFile | null }) {
  const { src, onError, unavailable, getFreshUrl } = useFreshFileUrl(url, file);
  const [resolved, setResolved] = useState<string>();
  const resolveButton = (
    <button
      type="button"
      data-testid="resolve"
      onClick={async () => setResolved((await getFreshUrl()) ?? 'none')}
    />
  );
  const resolvedOutput = resolved != null && <output data-testid="resolved">{resolved}</output>;
  if (unavailable) {
    return <div data-testid="unavailable" />;
  }
  if (src == null) {
    return <div data-testid="pending" />;
  }
  return (
    <>
      <img alt="" data-testid="img" src={src} onError={onError} />
      {resolveButton}
      {resolvedOutput}
    </>
  );
}

let queryClient: QueryClient;
const Wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);
const renderWithClient = (ui: ReactElement) => render(ui, { wrapper: Wrapper });

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mockGetFileDownloadURL.mockReset();
  mockGetSharedFileURL.mockReset();
});

afterEach(() => {
  queryClient.clear();
});

describe('isExpiredSignedUrl', () => {
  const now = Date.UTC(2026, 8, 29, 18, 0, 0);

  it('ignores anything that is not an S3 presigned URL', () => {
    expect(isExpiredSignedUrl('/images/user-1/file-1.png', now)).toBe(false);
    expect(isExpiredSignedUrl('data:image/png;base64,abc', now)).toBe(false);
    expect(isExpiredSignedUrl('https://example.com/photo.png', now)).toBe(false);
    expect(
      isExpiredSignedUrl('https://b.s3.amazonaws.com/k.png?X-Amz-Date=bad&X-Amz-Expires=120', now),
    ).toBe(false);
  });

  it('keeps a URL that is still inside its validity', () => {
    expect(isExpiredSignedUrl(signedUrl(now - 60_000), now)).toBe(false);
  });

  it('flags a URL past X-Amz-Date + X-Amz-Expires', () => {
    expect(isExpiredSignedUrl(signedUrl(now - 121_000), now)).toBe(true);
  });

  it('treats a URL within 5 s of its expiry as already expired', () => {
    expect(isExpiredSignedUrl(signedUrl(now - 116_000), now)).toBe(true);
  });
});

describe('useFreshFileUrl', () => {
  it('renders the persisted URL while it is valid, without calling the server', () => {
    const url = signedUrl(Date.now());
    renderWithClient(<Harness url={url} file={s3File} />);

    expect(screen.getByTestId('img')).toHaveAttribute('src', url);
    expect(mockGetFileDownloadURL).not.toHaveBeenCalled();
  });

  it('on <img> error, fetches a fresh URL through download-url and swaps it in', async () => {
    const fresh = signedUrl(Date.now(), 'fresh');
    mockGetFileDownloadURL.mockResolvedValue({ url: fresh });
    renderWithClient(<Harness url={signedUrl(Date.now())} file={s3File} />);

    fireEvent.error(screen.getByTestId('img'));

    await waitFor(() => expect(screen.getByTestId('img')).toHaveAttribute('src', fresh));
    expect(mockGetFileDownloadURL).toHaveBeenCalledTimes(1);
    expect(mockGetFileDownloadURL).toHaveBeenCalledWith('user-1', 'file-1');
  });

  it('gives up with a single request when the fresh URL fails too', async () => {
    const fresh = signedUrl(Date.now(), 'fresh');
    mockGetFileDownloadURL.mockResolvedValue({ url: fresh });
    renderWithClient(<Harness url={signedUrl(Date.now())} file={s3File} />);

    fireEvent.error(screen.getByTestId('img'));
    await waitFor(() => expect(screen.getByTestId('img')).toHaveAttribute('src', fresh));
    fireEvent.error(screen.getByTestId('img'));

    expect(await screen.findByTestId('unavailable')).toBeInTheDocument();
    expect(mockGetFileDownloadURL).toHaveBeenCalledTimes(1);
  });

  it('refreshes up front when the persisted URL is already expired', async () => {
    const stale = signedUrl(Date.now() - 10 * 60_000);
    const fresh = signedUrl(Date.now(), 'fresh');
    mockGetFileDownloadURL.mockResolvedValue({ url: fresh });
    renderWithClient(<Harness url={stale} file={s3File} />);

    // The expired URL is never handed to the browser.
    expect(screen.queryByTestId('img')).not.toBeInTheDocument();
    expect(screen.getByTestId('pending')).toBeInTheDocument();

    expect(await screen.findByTestId('img')).toHaveAttribute('src', fresh);
    expect(mockGetFileDownloadURL).toHaveBeenCalledTimes(1);
  });

  it('does not call the server without a complete identity or for non-signed sources', () => {
    const url = signedUrl(Date.now());
    const cases: Array<RefreshableFile | null> = [
      null,
      { file_id: 'file-1', source: FileSources.s3 },
      { user: 'user-1', source: FileSources.s3 },
      { file_id: 'file-1', user: 'user-1', source: FileSources.local },
    ];

    for (const file of cases) {
      const { unmount } = renderWithClient(<Harness url={url} file={file} />);
      fireEvent.error(screen.getByTestId('img'));
      expect(screen.getByTestId('unavailable')).toBeInTheDocument();
      unmount();
    }
    expect(mockGetFileDownloadURL).not.toHaveBeenCalled();
  });

  it('shows unavailable when the server denies the refresh', async () => {
    mockGetFileDownloadURL.mockRejectedValue(new Error('403'));
    renderWithClient(<Harness url={signedUrl(Date.now())} file={s3File} />);

    fireEvent.error(screen.getByTestId('img'));

    expect(await screen.findByTestId('unavailable')).toBeInTheDocument();
    expect(mockGetFileDownloadURL).toHaveBeenCalledTimes(1);
  });

  it('shares one request between images of the same file and reuses it on remount', async () => {
    const stale = signedUrl(Date.now() - 10 * 60_000);
    const fresh = signedUrl(Date.now(), 'fresh');
    mockGetFileDownloadURL.mockResolvedValue({ url: fresh });

    const { unmount } = renderWithClient(
      <>
        <Harness url={stale} file={s3File} />
        <Harness url={stale} file={s3File} />
      </>,
    );
    await waitFor(() => expect(screen.getAllByTestId('img')).toHaveLength(2));
    screen.getAllByTestId('img').forEach((img) => expect(img).toHaveAttribute('src', fresh));
    unmount();

    renderWithClient(<Harness url={stale} file={s3File} />);
    // Within the reuse window the fresh URL is rendered straight away.
    expect(screen.getByTestId('img')).toHaveAttribute('src', fresh);
    expect(mockGetFileDownloadURL).toHaveBeenCalledTimes(1);
  });

  it('does not reuse a cached URL once it failed', async () => {
    const stale = signedUrl(Date.now() - 10 * 60_000);
    const first = signedUrl(Date.now(), 'first');
    const second = signedUrl(Date.now(), 'second');
    mockGetFileDownloadURL.mockResolvedValueOnce({ url: first }).mockResolvedValueOnce({
      url: second,
    });

    const { unmount } = renderWithClient(<Harness url={stale} file={s3File} />);
    expect(await screen.findByTestId('img')).toHaveAttribute('src', first);
    unmount();

    renderWithClient(<Harness url={stale} file={s3File} />);
    expect(screen.getByTestId('img')).toHaveAttribute('src', first);
    fireEvent.error(screen.getByTestId('img'));

    await waitFor(() => expect(screen.getByTestId('img')).toHaveAttribute('src', second));
    expect(mockGetFileDownloadURL).toHaveBeenCalledTimes(2);
  });

  it('inside a shared conversation, renews through the share route (never the owner route)', async () => {
    const fresh = signedUrl(Date.now(), 'shared-fresh');
    mockGetSharedFileURL.mockResolvedValue({ url: fresh });
    renderWithClient(
      <ShareContext.Provider value={{ isSharedConvo: true, shareId: 'share-1' }}>
        <Harness url={signedUrl(Date.now() - 10 * 60_000)} file={{ ...s3File, user: undefined }} />
      </ShareContext.Provider>,
    );

    await waitFor(() => expect(screen.getByTestId('img')).toHaveAttribute('src', fresh));
    expect(mockGetSharedFileURL).toHaveBeenCalledWith('share-1', 'file-1');
    expect(mockGetFileDownloadURL).not.toHaveBeenCalled();
  });

  it('a shared view renews on <img> error once, then shows the placeholder', async () => {
    const fresh = signedUrl(Date.now(), 'shared-fresh');
    mockGetSharedFileURL.mockResolvedValue({ url: fresh });
    renderWithClient(
      <ShareContext.Provider value={{ isSharedConvo: true, shareId: 'share-1' }}>
        <Harness url={signedUrl(Date.now())} file={s3File} />
      </ShareContext.Provider>,
    );

    fireEvent.error(screen.getByTestId('img'));
    await waitFor(() => expect(screen.getByTestId('img')).toHaveAttribute('src', fresh));
    fireEvent.error(screen.getByTestId('img'));

    expect(await screen.findByTestId('unavailable')).toBeInTheDocument();
    expect(mockGetSharedFileURL).toHaveBeenCalledTimes(1);
  });

  it('a shared view without a shareId never refreshes', () => {
    const stale = signedUrl(Date.now() - 10 * 60_000);
    renderWithClient(
      <ShareContext.Provider value={{ isSharedConvo: true }}>
        <Harness url={stale} file={s3File} />
      </ShareContext.Provider>,
    );

    // Rendered as-is (no up-front refresh) and, on error, straight to the placeholder.
    expect(screen.getByTestId('img')).toHaveAttribute('src', stale);
    fireEvent.error(screen.getByTestId('img'));
    expect(screen.getByTestId('unavailable')).toBeInTheDocument();
    expect(mockGetFileDownloadURL).not.toHaveBeenCalled();
    expect(mockGetSharedFileURL).not.toHaveBeenCalled();
  });

  it('getFreshUrl re-issues the URL at call time for a refreshable file', async () => {
    const fresh = signedUrl(Date.now(), 'fresh');
    mockGetFileDownloadURL.mockResolvedValue({ url: fresh });
    renderWithClient(<Harness url={signedUrl(Date.now())} file={s3File} />);

    fireEvent.click(screen.getByTestId('resolve'));

    expect(await screen.findByTestId('resolved')).toHaveTextContent(fresh);
    expect(mockGetFileDownloadURL).toHaveBeenCalledWith('user-1', 'file-1');
  });

  it('getFreshUrl falls back to the rendered URL when it cannot re-issue', async () => {
    const url = signedUrl(Date.now());
    mockGetFileDownloadURL.mockRejectedValue(new Error('403'));
    const { unmount } = renderWithClient(<Harness url={url} file={s3File} />);
    fireEvent.click(screen.getByTestId('resolve'));
    expect(await screen.findByTestId('resolved')).toHaveTextContent(url);
    unmount();

    mockGetFileDownloadURL.mockClear();
    renderWithClient(
      <Harness url={url} file={{ file_id: 'file-1', user: 'user-1', source: FileSources.local }} />,
    );
    fireEvent.click(screen.getByTestId('resolve'));
    expect(await screen.findByTestId('resolved')).toHaveTextContent(url);
    expect(mockGetFileDownloadURL).not.toHaveBeenCalled();
  });
});
