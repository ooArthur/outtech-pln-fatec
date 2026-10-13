import React, { memo } from 'react';
import { ImagePlus } from 'lucide-react';
import { CheckboxButton } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { useBadgeRowContext } from '~/Providers';

/** Badge for the image-generation shortcut: switches the conversation to the
 *  admin-designated imageGen modelSpec and back to the previous selection. */
function ImageGen() {
  const localize = useLocalize();
  const context = useBadgeRowContext();
  if (!context) {
    return null;
  }
  const { imageGen } = context;
  const { imageGenSpec, isActive, toggle, isPinned } = imageGen;

  if (imageGenSpec == null) {
    return null;
  }

  return (
    (isPinned || isActive) && (
      <CheckboxButton
        className="max-w-fit"
        checked={isActive}
        setValue={() => toggle()}
        label={localize('com_ui_create_image')}
        isCheckedClassName="border-purple-600/40 bg-purple-500/10 hover:bg-purple-700/10"
        icon={<ImagePlus className="icon-md" aria-hidden="true" />}
      />
    )
  );
}

export default memo(ImageGen);
