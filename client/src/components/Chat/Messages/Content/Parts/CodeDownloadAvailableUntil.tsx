import { useRecoilValue } from 'recoil';
import { formatCodeDownloadExpiry } from './attachmentTypes';
import { useLocalize } from '~/hooks';
import store from '~/store';

/** "Available until <date>" for a code-output file that only lives in the code environment. */
export default function CodeDownloadAvailableUntil({ expiresAt }: { expiresAt: Date }) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  return (
    <span className="text-xs text-text-secondary">
      {localize('com_ui_code_file_available_until', {
        0: formatCodeDownloadExpiry(expiresAt, lang),
      })}
    </span>
  );
}
