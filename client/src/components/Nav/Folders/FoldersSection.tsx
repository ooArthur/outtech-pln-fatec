import { memo, useState, useMemo } from 'react';
import { ChevronRight, ChevronDown, FolderOpen, Folder } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { useGetConversationTags, useConversationsInfiniteQuery } from '~/data-provider';
import Convo from '~/components/Conversations/Convo';
import { cn } from '~/utils';

interface FolderItemProps {
  tag: string;
  toggleNav: () => void;
}

const FolderItem = memo(({ tag, toggleNav }: FolderItemProps) => {
  const [isExpanded, setIsExpanded] = useState(false);

  const { data } = useConversationsInfiniteQuery(
    { tags: [tag] },
    { enabled: isExpanded, staleTime: 30000 },
  );

  const conversations = useMemo(
    () => (isExpanded && data ? data.pages.flatMap((p) => p.conversations).filter(Boolean) : []),
    [isExpanded, data],
  );

  return (
    <div>
      <button
        type="button"
        onClick={() => setIsExpanded((v) => !v)}
        className="group flex w-full items-center gap-1.5 rounded-lg px-1 py-1.5 text-sm text-text-primary outline-none hover:bg-surface-active-alt focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-black dark:focus-visible:ring-white"
      >
        {isExpanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-text-secondary" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-secondary" />
        )}
        {isExpanded ? (
          <FolderOpen className="h-4 w-4 shrink-0 text-text-secondary" />
        ) : (
          <Folder className="h-4 w-4 shrink-0 text-text-secondary" />
        )}
        <span className="flex-1 truncate text-left text-sm">{tag}</span>
      </button>

      {isExpanded && (
        <div className="ml-4">
          {conversations.length === 0 ? (
            <p className="px-2 py-1 text-xs text-text-secondary">—</p>
          ) : (
            conversations.map((convo) =>
              convo ? (
                <Convo
                  key={convo.conversationId}
                  conversation={convo}
                  retainView={() => {}}
                  toggleNav={toggleNav}
                  isGenerating={false}
                />
              ) : null,
            )
          )}
        </div>
      )}
    </div>
  );
});

FolderItem.displayName = 'FolderItem';

interface FoldersSectionProps {
  toggleNav: () => void;
}

const FoldersSection = memo(({ toggleNav }: FoldersSectionProps) => {
  const localize = useLocalize();
  const [isExpanded, setIsExpanded] = useState(true);
  const { data: tags } = useGetConversationTags();

  const folders = useMemo(() => (tags ?? []).filter((t) => t.count > 0), [tags]);

  if (folders.length === 0) {
    return null;
  }

  return (
    <div className="px-3 pb-1">
      <button
        type="button"
        onClick={() => setIsExpanded((v) => !v)}
        className={cn(
          'group flex w-full items-center justify-between rounded-lg px-1 py-2',
          'text-xs font-bold text-text-secondary outline-none',
          'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-black dark:focus-visible:ring-white',
        )}
      >
        <span className="select-none">{localize('com_ui_folders')}</span>
        <ChevronDown
          className={cn(
            'h-3 w-3 transition-transform duration-200',
            isExpanded ? 'rotate-180' : '',
          )}
        />
      </button>

      {isExpanded && (
        <div className="flex flex-col gap-0.5">
          {folders.map((t) => (
            <FolderItem key={t.tag} tag={t.tag} toggleNav={toggleNav} />
          ))}
        </div>
      )}
    </div>
  );
});

FoldersSection.displayName = 'FoldersSection';

export default FoldersSection;
