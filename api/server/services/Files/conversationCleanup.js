const { logger } = require('@librechat/data-schemas');
const { collectMessageFileIds, deleteGeneratedConversationFiles } = require('@librechat/api');
const db = require('~/models');

const MESSAGE_FILE_FIELDS = 'conversationId files.file_id attachments.file_id';

/**
 * Prepares the removal of the files generated in the conversations matched by `filter`
 * (the same filter given to `deleteConvos`): code-execution output and generated images.
 * Uploads stay in the user's files. Call BEFORE deleting — the message references are read
 * here — and run the returned function AFTER the conversations are deleted.
 *
 * Best effort: neither step throws nor delays the deletion; a failure is only logged.
 *
 * @param {ServerRequest} req
 * @param {{ conversationId?: string }} filter
 * @returns {Promise<() => Promise<void>>} the runner resolves when the cleanup settles; callers
 *   do not await it.
 */
async function prepareConversationFileCleanup(req, filter) {
  const user = req.user?.id;
  try {
    const messages = (await db.getMessages({ ...filter, user }, MESSAGE_FILE_FIELDS)) ?? [];
    const conversationIds =
      typeof filter.conversationId === 'string'
        ? [filter.conversationId]
        : [...new Set(messages.map((message) => message.conversationId).filter(Boolean))];
    const messageFileIds = collectMessageFileIds(messages);

    /* `processDeleteRequest` reads agent/assistant parameters from `req.body`; the delete
     * request body is not about files, so hand it an empty one. */
    const deleteReq = Object.assign(Object.create(req), { body: {} });
    const deps = {
      getFiles: (fileFilter) => db.getFiles(fileFilter),
      getMessages: (messageFilter) =>
        db.getMessages(messageFilter, 'files.file_id attachments.file_id'),
      getAgents: (agentFilter) => db.getAgents(agentFilter),
      conversationExists: async (conversationId) =>
        Boolean(await db.getConvo(user, conversationId)),
      deleteFiles: (files) => {
        /* Lazy: the file-processing module pulls in image/audio/assistant services that the
         * conversations router (and its tests) should not load just to delete a chat. */
        const { processDeleteRequest } = require('~/server/services/Files/process');
        return processDeleteRequest({ req: deleteReq, files });
      },
    };

    return () =>
      deleteGeneratedConversationFiles({ user, conversationIds, messageFileIds }, deps)
        .then((result) => {
          if (result.failed > 0) {
            logger.warn('[conversationFileCleanup] Some generated files could not be removed', {
              user,
              conversations: conversationIds.length,
              ...result,
            });
          } else if (result.candidates > 0) {
            logger.info('[conversationFileCleanup] Generated files removed with conversation', {
              user,
              conversations: conversationIds.length,
              ...result,
            });
          }
        })
        .catch((error) => {
          logger.warn('[conversationFileCleanup] Failed to remove generated files', {
            user,
            conversations: conversationIds.length,
            error: error?.message,
          });
        });
  } catch (error) {
    logger.warn('[conversationFileCleanup] Could not read conversation files; skipping', {
      user,
      error: error?.message,
    });
    return async () => undefined;
  }
}

module.exports = { prepareConversationFileCleanup };
