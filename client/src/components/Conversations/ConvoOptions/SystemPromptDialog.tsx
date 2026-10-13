import React, { useState } from 'react';
import {
  Button,
  Spinner,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
  useToastContext,
} from '@librechat/client';
import { useUpdateConversationMutation } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

type SystemPromptDialogProps = {
  conversationId: string;
  promptPrefix?: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  setMenuOpen?: (open: boolean) => void;
};

export default function SystemPromptDialog({
  conversationId,
  promptPrefix,
  open,
  onOpenChange,
  triggerRef,
  setMenuOpen,
}: SystemPromptDialogProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [value, setValue] = useState(promptPrefix ?? '');
  const updateConvo = useUpdateConversationMutation(conversationId);

  const handleSave = () => {
    updateConvo.mutate(
      { conversationId, promptPrefix: value.trim() || null },
      {
        onSuccess: () => {
          showToast({
            message: localize('com_ui_system_prompt_saved'),
            severity: NotificationSeverity.SUCCESS,
            showIcon: true,
          });
          setMenuOpen?.(false);
          onOpenChange(false);
        },
        onError: () => {
          showToast({
            message: localize('com_ui_system_prompt_error'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          });
        },
      },
    );
  };

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogContent className="w-11/12 max-w-lg" showCloseButton={false}>
        <OGDialogHeader>
          <OGDialogTitle>{localize('com_ui_system_prompt')}</OGDialogTitle>
        </OGDialogHeader>
        <p className="text-sm text-text-secondary">
          {localize('com_ui_system_prompt_description')}
        </p>
        {/* Sem `autoFocus`: o diálogo (Radix) já foca o primeiro campo ao abrir. */}
        <textarea
          aria-label={localize('com_ui_system_prompt')}
          className="mt-2 h-40 w-full resize-none rounded-md border border-border-medium bg-surface-secondary p-3 text-sm text-text-primary placeholder:text-text-tertiary focus:outline-none focus:ring-2 focus:ring-ring-primary"
          placeholder={localize('com_ui_system_prompt_placeholder')}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <div className="flex justify-end gap-3 pt-2">
          <OGDialogClose asChild>
            <Button variant="outline" aria-label={localize('com_ui_cancel')}>
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
          <Button onClick={handleSave} disabled={updateConvo.isLoading}>
            {updateConvo.isLoading ? <Spinner /> : localize('com_ui_save')}
          </Button>
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
