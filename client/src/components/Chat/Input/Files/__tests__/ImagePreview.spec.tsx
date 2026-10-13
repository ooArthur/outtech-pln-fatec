/**
 * Thumbnails (composer, "My files", side panel) paint the stored URL as a CSS background,
 * which has no error event. These tests run the real `useFreshFileUrl`; only the server
 * call is mocked.
 */
import { FileSources } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import ImagePreview from '../ImagePreview';

const mockGetFileDownloadURL = jest.fn();
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getFileDownloadURL: (...args: unknown[]) => mockGetFileDownloadURL(...args),
    },
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const amzDate = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

const signedUrl = (signedAtMs: number, signature = 'persisted') =>
  'https://bucket.s3.us-east-1.amazonaws.com/t/tA/images/user-1/file-1.webp' +
  `?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=${amzDate(signedAtMs)}` +
  `&X-Amz-Expires=120&X-Amz-SignedHeaders=host&X-Amz-Signature=${signature}`;

const s3File = { file_id: 'file-1', user: 'user-1', source: FileSources.s3 };

let queryClient: QueryClient;
const Wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);
const renderWithClient = (ui: ReactElement) => render(ui, { wrapper: Wrapper });
const trigger = () => screen.getByRole('button', { name: /full size/ });

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mockGetFileDownloadURL.mockReset();
});

afterEach(() => queryClient.clear());

describe('ImagePreview with a stored file', () => {
  it('paints a valid persisted URL without calling the server', () => {
    const url = signedUrl(Date.now());
    renderWithClient(<ImagePreview url={url} source={FileSources.s3} file={s3File} />);

    expect(trigger().style.backgroundImage).toContain(url);
    expect(mockGetFileDownloadURL).not.toHaveBeenCalled();
  });

  it('re-issues an already expired URL before painting it', async () => {
    const fresh = signedUrl(Date.now(), 'fresh');
    mockGetFileDownloadURL.mockResolvedValue({ url: fresh });
    renderWithClient(
      <ImagePreview
        url={signedUrl(Date.now() - 10 * 60_000)}
        source={FileSources.s3}
        file={s3File}
      />,
    );

    expect(screen.getByRole('img')).toHaveAttribute('aria-busy', 'true');
    await waitFor(() => expect(trigger().style.backgroundImage).toContain(fresh));
    expect(mockGetFileDownloadURL).toHaveBeenCalledWith('user-1', 'file-1');
  });

  it('re-issues the URL when the hidden probe fails to load it', async () => {
    const fresh = signedUrl(Date.now(), 'fresh');
    mockGetFileDownloadURL.mockResolvedValue({ url: fresh });
    renderWithClient(
      <ImagePreview url={signedUrl(Date.now())} source={FileSources.s3} file={s3File} />,
    );

    fireEvent.error(screen.getByTestId('image-preview-probe'));

    await waitFor(() => expect(trigger().style.backgroundImage).toContain(fresh));
    expect(mockGetFileDownloadURL).toHaveBeenCalledTimes(1);
  });

  it('shows an accessible placeholder when the fresh URL fails too', async () => {
    mockGetFileDownloadURL.mockResolvedValue({ url: signedUrl(Date.now(), 'fresh') });
    renderWithClient(
      <ImagePreview url={signedUrl(Date.now())} source={FileSources.s3} file={s3File} />,
    );

    fireEvent.error(screen.getByTestId('image-preview-probe'));
    await waitFor(() => expect(trigger().style.backgroundImage).toContain('fresh'));
    fireEvent.error(screen.getByTestId('image-preview-probe'));

    expect(await screen.findByRole('img', { name: 'com_ui_image_unavailable' })).toBeVisible();
    expect(mockGetFileDownloadURL).toHaveBeenCalledTimes(1);
  });
});

describe('ImagePreview dialog', () => {
  it('closes the dialog and releases the page scroll when its image fails', async () => {
    mockGetFileDownloadURL.mockReturnValue(new Promise(() => undefined));
    renderWithClient(
      <ImagePreview url={signedUrl(Date.now())} source={FileSources.s3} file={s3File} />,
    );
    fireEvent.click(trigger());
    expect(document.body.style.overflow).toBe('hidden');

    fireEvent.error(screen.getByRole('img', { name: 'Preview image' }));

    expect(await screen.findByRole('img', { name: 'com_ui_loading' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe('unset');
  });
});

describe('ImagePreview without a stored identity', () => {
  it('never calls the server, even for an expired URL', () => {
    const url = signedUrl(Date.now() - 10 * 60_000);
    renderWithClient(<ImagePreview url={url} source={FileSources.s3} />);

    expect(trigger().style.backgroundImage).toContain(url);
    fireEvent.error(screen.getByTestId('image-preview-probe'));
    expect(mockGetFileDownloadURL).not.toHaveBeenCalled();
  });

  it('uses a local base64 preview as is, with no probe', () => {
    renderWithClient(
      <ImagePreview imageBase64="data:image/png;base64,AAAA" url="/x.png" file={s3File} />,
    );

    expect(trigger().style.backgroundImage).toContain('data:image/png;base64,AAAA');
    expect(screen.queryByTestId('image-preview-probe')).not.toBeInTheDocument();
    expect(mockGetFileDownloadURL).not.toHaveBeenCalled();
  });
});

/**
 * The expand affordance is decorative (aria-hidden), so it is asserted through the
 * opacity utilities that actually drive its visibility.
 */
const getAffordance = (container: HTMLElement) =>
  container.querySelector('[aria-hidden="true"]') as HTMLElement;

describe('ImagePreview expand affordance', () => {
  const expandTrigger = () =>
    screen.getByRole('button', { name: 'View Preview image in full size' });

  test('is hidden at rest', () => {
    const { container } = renderWithClient(<ImagePreview url="/img.png" />);

    expect(getAffordance(container)).toHaveClass('opacity-0');
  });

  test('appears on hover', () => {
    const { container } = renderWithClient(<ImagePreview url="/img.png" />);

    fireEvent.mouseEnter(expandTrigger());

    expect(getAffordance(container)).toHaveClass('opacity-100');
  });

  test('appears on keyboard focus', () => {
    const { container } = renderWithClient(<ImagePreview url="/img.png" />);

    fireEvent.focus(expandTrigger());

    expect(getAffordance(container)).toHaveClass('opacity-100');
  });

  test('hides again on blur', () => {
    const { container } = renderWithClient(<ImagePreview url="/img.png" />);

    fireEvent.focus(expandTrigger());
    fireEvent.blur(expandTrigger());

    expect(getAffordance(container)).toHaveClass('opacity-0');
  });

  test('stays visible while focused after the pointer leaves', () => {
    const { container } = renderWithClient(<ImagePreview url="/img.png" />);

    fireEvent.focus(expandTrigger());
    fireEvent.mouseEnter(expandTrigger());
    fireEvent.mouseLeave(expandTrigger());

    expect(getAffordance(container)).toHaveClass('opacity-100');
  });

  test('keeps a visible focus ring on the trigger', () => {
    renderWithClient(<ImagePreview url="/img.png" />);

    expect(expandTrigger()).toHaveClass('focus-visible:ring-2');
  });
});
