import { useRef } from 'react';
import { useToastContext } from '@librechat/client';
import { EToolResources } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks/useLocalize';

/**
 * O aviso descreve o que de fato está acontecendo com o arquivo. Antes todo upload lento
 * falava em "indexação para recuperação" — inclusive o do ambiente de código, que não indexa
 * nada, o que fazia o usuário esperar pela coisa errada.
 */
const delayMessageFor = (toolResource?: string): TranslationKeys => {
  if (toolResource === EToolResources.file_search) {
    return 'com_ui_upload_delay';
  }
  if (toolResource === EToolResources.execute_code) {
    return 'com_ui_upload_delay_code';
  }
  return 'com_ui_upload_delay_processing';
};

export const useDelayedUploadToast = () => {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  /**
   * Ref, não estado. Quem limpa o timer são os callbacks da mutação de upload, que são a
   * closure do render em que o upload começou — anterior ao timer existir. Com estado, essa
   * closure lia o mapa antigo, não achava o timer e o aviso de demora disparava mesmo depois
   * de o upload ter terminado.
   */
  const uploadTimersRef = useRef<Record<string, NodeJS.Timeout>>({});

  const determineDelay = (fileSize: number): number => {
    const baseDelay = 5000;
    const additionalDelay = Math.floor(fileSize / 1000000) * 2000;
    return baseDelay + additionalDelay;
  };

  const clearUploadTimer = (fileId: string) => {
    const timer = uploadTimersRef.current[fileId];
    if (timer) {
      clearTimeout(timer);
      delete uploadTimersRef.current[fileId];
    }
  };

  const startUploadTimer = (
    fileId: string,
    fileName: string,
    fileSize: number,
    toolResource?: string,
  ) => {
    clearUploadTimer(fileId);

    uploadTimersRef.current[fileId] = setTimeout(() => {
      delete uploadTimersRef.current[fileId];
      showToast({
        message: localize(delayMessageFor(toolResource), { 0: fileName }),
        status: 'warning',
        duration: 10000,
      });
    }, determineDelay(fileSize));
  };

  return { startUploadTimer, clearUploadTimer };
};
