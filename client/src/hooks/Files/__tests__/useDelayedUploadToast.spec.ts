import { renderHook, act } from '@testing-library/react';
import { EToolResources } from 'librechat-data-provider';
import { useDelayedUploadToast } from '../useDelayedUploadToast';

const mockShowToast = jest.fn();

jest.mock('@librechat/client', () => ({
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

describe('useDelayedUploadToast', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockShowToast.mockClear();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  /**
   * Quem limpa o timer são os callbacks da mutação de upload, capturados no render em que o
   * upload começou — antes de o timer existir. O aviso não pode disparar depois de o upload
   * terminar por causa dessa closure antiga.
   */
  it('limpa o timer mesmo por uma closure anterior ao timer', () => {
    const { result } = renderHook(() => useDelayedUploadToast());
    const { startUploadTimer, clearUploadTimer } = result.current;

    act(() => startUploadTimer('file-1', 'planilha.xlsx', 10, EToolResources.execute_code));
    act(() => clearUploadTimer('file-1'));
    act(() => {
      jest.advanceTimersByTime(60_000);
    });

    expect(mockShowToast).not.toHaveBeenCalled();
  });

  it.each([
    [EToolResources.execute_code, 'com_ui_upload_delay_code'],
    [EToolResources.file_search, 'com_ui_upload_delay'],
    [EToolResources.context, 'com_ui_upload_delay_processing'],
    [undefined, 'com_ui_upload_delay_processing'],
  ])('upload lento para %s mostra o aviso do destino certo', (toolResource, expectedKey) => {
    const { result } = renderHook(() => useDelayedUploadToast());

    act(() => result.current.startUploadTimer('file-1', 'arquivo', 10, toolResource));
    act(() => {
      jest.advanceTimersByTime(5_000);
    });

    expect(mockShowToast).toHaveBeenCalledTimes(1);
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: expectedKey, status: 'warning' }),
    );
  });
});
