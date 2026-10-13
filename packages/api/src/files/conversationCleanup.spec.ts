import { FileContext } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { ConversationFileCleanupDeps } from './conversationCleanup';
import {
  collectMessageFileIds,
  deleteGeneratedConversationFiles,
  CONVERSATION_GENERATED_FILE_CONTEXTS,
} from './conversationCleanup';

const file = (file_id: string, extra: Partial<IMongoFile> = {}) =>
  ({ file_id, user: 'u1', context: FileContext.execute_code, ...extra }) as IMongoFile;

const makeDeps = (overrides: Partial<ConversationFileCleanupDeps> = {}) => {
  const deps: jest.Mocked<ConversationFileCleanupDeps> = {
    getFiles: jest.fn(async () => []),
    getMessages: jest.fn(async () => []),
    getAgents: jest.fn(async () => []),
    deleteFiles: jest.fn(async () => undefined),
    conversationExists: jest.fn(async () => false),
    ...overrides,
  } as jest.Mocked<ConversationFileCleanupDeps>;
  return deps;
};

describe('collectMessageFileIds', () => {
  it('reads files[] and attachments[], deduplicated, ignoring junk', () => {
    expect(
      collectMessageFileIds([
        { files: [{ file_id: 'a' }, { file_id: 'b' }], attachments: [{ file_id: 'a' }] },
        { attachments: [{ file_id: 'c' }, { file_id: 42 }, null, {}] },
        { files: null },
      ]),
    ).toEqual(['a', 'b', 'c']);
    expect(collectMessageFileIds(null)).toEqual([]);
  });
});

describe('deleteGeneratedConversationFiles', () => {
  it('only queries generated contexts of the same user, by conversation or message reference', async () => {
    const deps = makeDeps();

    await deleteGeneratedConversationFiles(
      { user: 'u1', conversationIds: ['c1'], messageFileIds: ['img-1'] },
      deps,
    );

    expect(deps.getFiles).toHaveBeenCalledWith({
      user: 'u1',
      context: { $in: [FileContext.execute_code, FileContext.image_generation] },
      $or: [{ conversationId: { $in: ['c1'] } }, { file_id: { $in: ['img-1'] } }],
    });
    expect(CONVERSATION_GENERATED_FILE_CONTEXTS).not.toContain(FileContext.message_attachment);
  });

  it('deletes the generated files nobody else uses', async () => {
    const generated = [
      file('code-1', { conversationId: 'c1' }),
      file('img-1', { context: FileContext.image_generation }),
    ];
    const deps = makeDeps({
      getFiles: jest.fn().mockResolvedValueOnce(generated).mockResolvedValueOnce([]),
    });

    const result = await deleteGeneratedConversationFiles(
      { user: 'u1', conversationIds: ['c1'], messageFileIds: ['img-1'] },
      deps,
    );

    expect(deps.deleteFiles).toHaveBeenCalledWith(generated);
    expect(result).toEqual({ candidates: 2, deleted: 2, kept: 0, failed: 0 });
  });

  it('a message ref cannot reach a file of a conversation that still exists', async () => {
    const forged = file('live-file', { conversationId: 'c-live' });
    const forkOrphan = file('fork-file', { conversationId: 'c-gone' });
    const deps = makeDeps({
      getFiles: jest.fn().mockResolvedValueOnce([forged, forkOrphan]).mockResolvedValueOnce([]),
      conversationExists: jest.fn(async (id: string) => id === 'c-live'),
    });

    const result = await deleteGeneratedConversationFiles(
      { user: 'u1', conversationIds: ['c-fork'], messageFileIds: ['live-file', 'fork-file'] },
      deps,
    );

    expect(deps.deleteFiles).toHaveBeenCalledWith([forkOrphan]);
    expect(result.candidates).toBe(1);
  });

  it('reports files whose storage delete failed (the record is still there)', async () => {
    const generated = [file('a'), file('b')];
    const deps = makeDeps({
      getFiles: jest.fn().mockResolvedValueOnce(generated).mockResolvedValueOnce([generated[1]]),
    });

    const result = await deleteGeneratedConversationFiles(
      { user: 'u1', conversationIds: ['c1'], messageFileIds: [] },
      deps,
    );

    expect(deps.getFiles).toHaveBeenLastCalledWith({ file_id: { $in: ['a', 'b'] } });
    expect(result).toEqual({ candidates: 2, deleted: 1, kept: 0, failed: 1 });
  });

  it('keeps a file still in an agent or in a message of another conversation', async () => {
    const generated = [file('in-agent'), file('in-other-chat'), file('gone')];
    const deps = makeDeps({
      getFiles: jest.fn().mockResolvedValueOnce(generated).mockResolvedValueOnce([]),
      getAgents: jest.fn(async () => [
        { id: 'agent_1', tool_resources: { execute_code: { file_ids: ['in-agent'] } } },
      ]),
      getMessages: jest.fn(async () => [{ attachments: [{ file_id: 'in-other-chat' }] }]),
    });

    const result = await deleteGeneratedConversationFiles(
      { user: 'u1', conversationIds: ['c1'], messageFileIds: [] },
      deps,
    );

    expect(deps.getMessages).toHaveBeenCalledWith({
      user: 'u1',
      $or: [
        { 'files.file_id': { $in: ['in-agent', 'in-other-chat', 'gone'] } },
        { 'attachments.file_id': { $in: ['in-agent', 'in-other-chat', 'gone'] } },
      ],
    });
    expect(deps.getAgents).toHaveBeenCalledWith({
      $or: expect.arrayContaining([
        { 'tool_resources.execute_code.file_ids': { $in: ['in-agent', 'in-other-chat', 'gone'] } },
        { 'tool_resources.file_search.file_ids': { $in: ['in-agent', 'in-other-chat', 'gone'] } },
      ]),
    });
    expect(deps.deleteFiles).toHaveBeenCalledWith([generated[2]]);
    expect(result).toEqual({ candidates: 3, deleted: 1, kept: 2, failed: 0 });
  });

  it('does nothing without input or candidates (idempotent second run)', async () => {
    const deps = makeDeps();

    await expect(
      deleteGeneratedConversationFiles(
        { user: 'u1', conversationIds: [], messageFileIds: [] },
        deps,
      ),
    ).resolves.toEqual({ candidates: 0, deleted: 0, kept: 0, failed: 0 });
    expect(deps.getFiles).not.toHaveBeenCalled();

    await deleteGeneratedConversationFiles(
      { user: 'u1', conversationIds: ['c1'], messageFileIds: [] },
      deps,
    );
    expect(deps.deleteFiles).not.toHaveBeenCalled();
  });

  it('never runs without a user', async () => {
    const deps = makeDeps();
    await deleteGeneratedConversationFiles(
      { user: '', conversationIds: ['c1'], messageFileIds: ['x'] },
      deps,
    );
    expect(deps.getFiles).not.toHaveBeenCalled();
  });
});
