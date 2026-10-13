import React, { useState, useCallback, useMemo } from 'react';
import { FolderIcon } from 'lucide-react';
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
import {
  useGetConversationTags,
  useTagConversationMutation,
  useConversationTagMutation,
} from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

type FolderDialogProps = {
  conversationId: string;
  currentTags: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  setMenuOpen?: (open: boolean) => void;
};

export default function FolderDialog({
  conversationId,
  currentTags,
  open,
  onOpenChange,
  triggerRef,
  setMenuOpen,
}: FolderDialogProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [selectedTags, setSelectedTags] = useState<string[]>(currentTags);
  const [newFolderName, setNewFolderName] = useState('');

  const { data: allTags = [] } = useGetConversationTags();


  const createTagMutation = useConversationTagMutation({ context: 'folder-dialog' });

  const tagConvoMutation = useTagConversationMutation(conversationId, {
    onSuccess: () => {
      showToast({
        message: localize('com_ui_folder_updated'),
        severity: NotificationSeverity.SUCCESS,
        showIcon: true,
      });
      setMenuOpen?.(false);
      onOpenChange(false);
    },
    onError: () => {
      showToast({
        message: localize('com_ui_folder_error'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      });
    },
  });

  const toggleTag = useCallback((tag: string) => {
    setSelectedTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
    );
  }, []);

  const handleCreateFolder = useCallback(() => {
    const name = newFolderName.trim();
    if (!name) {
      return;
    }
    createTagMutation.mutate(
      { tag: name },
      {
        onSuccess: () => {
          setSelectedTags((prev) => (prev.includes(name) ? prev : [...prev, name]));
          setNewFolderName('');
        },
        onError: () => {
          showToast({
            message: localize('com_ui_folder_create_error'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          });
        },
      },
    );
  }, [newFolderName, createTagMutation, showToast, localize]);

  const handleSave = useCallback(() => {
    tagConvoMutation.mutate({ tags: selectedTags } as Parameters<
      typeof tagConvoMutation.mutate
    >[0]);
  }, [selectedTags, tagConvoMutation]);

  const existingFolderNames = useMemo(() => allTags.map((t) => t.tag), [allTags]);

  const isNewNameDuplicate = useMemo(
    () => existingFolderNames.includes(newFolderName.trim()),
    [existingFolderNames, newFolderName],
  );

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogContent className="w-11/12 max-w-sm" showCloseButton={false}>
        <OGDialogHeader>
          <OGDialogTitle>{localize('com_ui_move_to_folder')}</OGDialogTitle>
        </OGDialogHeader>

        <div className="max-h-52 overflow-y-auto rounded-md border border-border-light">
          {allTags.length === 0 ? (
            <p className="py-6 text-center text-sm text-text-secondary">
              {localize('com_ui_no_folders')}
            </p>
          ) : (
            <ul>
              {allTags.map((tag) => {
                const isSelected = selectedTags.includes(tag.tag);
                return (
                  <li key={tag.tag}>
                    <button
                      type="button"
                      className={cn(
                        'flex w-full items-center gap-3 px-3 py-2 text-sm transition-colors hover:bg-surface-active-alt',
                        isSelected && 'bg-surface-active-alt',
                      )}
                      onClick={() => toggleTag(tag.tag)}
                    >
                      <FolderIcon
                        className={cn(
                          'size-4 shrink-0',
                          isSelected ? 'text-blue-500' : 'text-text-secondary',
                        )}
                      />
                      <span className="flex-1 truncate text-left">{tag.tag}</span>
                      {isSelected && (
                        <span className="text-xs font-medium text-blue-500">✓</span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex gap-2 pt-1">
          <input
            type="text"
            className="flex-1 rounded-md border border-border-medium bg-surface-secondary px-3 py-1.5 text-sm text-text-primary placeholder:text-text-tertiary focus:outline-none focus:ring-2 focus:ring-ring-primary"
            placeholder={localize('com_ui_new_folder')}
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleCreateFolder();
              }
            }}
          />
          <Button
            size="sm"
            variant="outline"
            onClick={handleCreateFolder}
            disabled={!newFolderName.trim() || isNewNameDuplicate || createTagMutation.isLoading}
          >
            {createTagMutation.isLoading ? <Spinner className="size-3" /> : localize('com_ui_create')}
          </Button>
        </div>
        {isNewNameDuplicate && newFolderName.trim() && (
          <p className="text-xs text-red-500">{localize('com_ui_folder_exists')}</p>
        )}

        <div className="flex justify-end gap-3 pt-1">
          <OGDialogClose asChild>
            <Button variant="outline">{localize('com_ui_cancel')}</Button>
          </OGDialogClose>
          <Button onClick={handleSave} disabled={tagConvoMutation.isLoading}>
            {tagConvoMutation.isLoading ? <Spinner /> : localize('com_ui_save')}
          </Button>
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
