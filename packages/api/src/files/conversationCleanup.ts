import { FileContext } from 'librechat-data-provider';
import type { FilterQuery } from 'mongoose';
import type { IMongoFile } from '@librechat/data-schemas';

/**
 * Files the assistant produced inside a conversation. Uploads (`message_attachment`, agent
 * resources, etc.) belong to the user's file library and outlive the conversation.
 */
export const CONVERSATION_GENERATED_FILE_CONTEXTS: readonly string[] = [
  FileContext.execute_code,
  FileContext.image_generation,
];

/** Agent tool resources that can hold a file (same set `fileAccess` checks). */
const AGENT_FILE_PATHS = [
  'tool_resources.execute_code.file_ids',
  'tool_resources.file_search.file_ids',
  'tool_resources.image_edit.file_ids',
  'tool_resources.context.file_ids',
  'tool_resources.ocr.file_ids',
] as const;

type FileRef = { file_id?: unknown } | null | undefined;
type MessageFileRefs = { files?: FileRef[] | null; attachments?: FileRef[] | null };

export interface ConversationFileCleanupDeps {
  getFiles: (filter: FilterQuery<IMongoFile>) => Promise<IMongoFile[] | null>;
  /** Messages matching `filter`, projected to `files.file_id` / `attachments.file_id`. */
  getMessages: (filter: Record<string, unknown>) => Promise<MessageFileRefs[] | null>;
  getAgents: (filter: Record<string, unknown>) => Promise<Array<Record<string, unknown>> | null>;
  /** Removes storage objects and `File` documents (the "My files" delete path). */
  deleteFiles: (files: IMongoFile[]) => Promise<void>;
  /** Whether the user still has this conversation. */
  conversationExists: (conversationId: string) => Promise<boolean>;
}

export interface ConversationFileCleanupResult {
  candidates: number;
  deleted: number;
  /** Still used by an agent or by a message in another conversation. */
  kept: number;
  /** Selected for deletion but still present (storage delete failed). */
  failed: number;
}

/** `file_id`s referenced by messages (`files[]` and `attachments[]`), deduplicated. */
export function collectMessageFileIds(messages: MessageFileRefs[] | null | undefined): string[] {
  const ids = new Set<string>();
  for (const message of messages ?? []) {
    for (const ref of [...(message?.files ?? []), ...(message?.attachments ?? [])]) {
      if (typeof ref?.file_id === 'string' && ref.file_id !== '') {
        ids.add(ref.file_id);
      }
    }
  }
  return [...ids];
}

function collectAgentFileIds(agents: Array<Record<string, unknown>> | null): Set<string> {
  const ids = new Set<string>();
  for (const agent of agents ?? []) {
    const resources = (agent.tool_resources ?? {}) as Record<string, { file_ids?: unknown }>;
    for (const resource of Object.values(resources)) {
      if (Array.isArray(resource?.file_ids)) {
        for (const id of resource.file_ids) {
          if (typeof id === 'string') {
            ids.add(id);
          }
        }
      }
    }
  }
  return ids;
}

/**
 * Deletes the files a set of just-deleted conversations generated (code execution output and
 * generated images), keeping anything the user reused elsewhere.
 *
 * Call it AFTER the conversations and their messages are gone, with the message `file_id`s
 * collected before deletion. Image-generation files do not always record `conversationId`,
 * so message references are the second way to find them. A message is client-writable, so
 * it only nominates candidates: ownership (`user`) and origin (`context`) come from the
 * `File` document. Idempotent: a second run finds nothing to delete.
 */
export async function deleteGeneratedConversationFiles(
  {
    user,
    conversationIds,
    messageFileIds,
  }: { user: string; conversationIds: string[]; messageFileIds: string[] },
  deps: ConversationFileCleanupDeps,
): Promise<ConversationFileCleanupResult> {
  const empty = { candidates: 0, deleted: 0, kept: 0, failed: 0 };
  if (!user || (conversationIds.length === 0 && messageFileIds.length === 0)) {
    return empty;
  }

  const origin: FilterQuery<IMongoFile>[] = [];
  if (conversationIds.length > 0) {
    origin.push({ conversationId: { $in: conversationIds } });
  }
  if (messageFileIds.length > 0) {
    origin.push({ file_id: { $in: messageFileIds } });
  }

  const found =
    (await deps.getFiles({
      user,
      context: { $in: [...CONVERSATION_GENERATED_FILE_CONTEXTS] },
      $or: origin,
    })) ?? [];

  /* A message ref (client-writable) must not reach a file the server ties to a conversation
   * that still exists. Files of a conversation that is gone (e.g. the original of a fork)
   * follow the last chat that referenced them. */
  const deleted = new Set(conversationIds);
  const owners = [
    ...new Set(
      found
        .map((file) => file.conversationId)
        .filter((id): id is string => typeof id === 'string' && id !== '' && !deleted.has(id)),
    ),
  ];
  const live = new Set<string>();
  await Promise.all(
    owners.map(async (id) => {
      if (await deps.conversationExists(id)) {
        live.add(id);
      }
    }),
  );
  const candidates = found.filter((file) => !file.conversationId || !live.has(file.conversationId));
  if (candidates.length === 0) {
    return empty;
  }

  const candidateIds = candidates.map((file) => file.file_id);
  const [agents, otherMessages] = await Promise.all([
    deps.getAgents({ $or: AGENT_FILE_PATHS.map((path) => ({ [path]: { $in: candidateIds } })) }),
    deps.getMessages({
      user,
      $or: [
        { 'files.file_id': { $in: candidateIds } },
        { 'attachments.file_id': { $in: candidateIds } },
      ],
    }),
  ]);

  const reused = collectAgentFileIds(agents);
  for (const id of collectMessageFileIds(otherMessages)) {
    reused.add(id);
  }

  const toDelete = candidates.filter((file) => !reused.has(file.file_id));
  if (toDelete.length === 0) {
    return { candidates: candidates.length, deleted: 0, kept: candidates.length, failed: 0 };
  }

  await deps.deleteFiles(toDelete);
  /* The delete path keeps the record when the storage delete fails: count what is gone. */
  const left =
    (await deps.getFiles({ file_id: { $in: toDelete.map((file) => file.file_id) } })) ?? [];

  return {
    candidates: candidates.length,
    deleted: toDelete.length - left.length,
    kept: candidates.length - toDelete.length,
    failed: left.length,
  };
}
