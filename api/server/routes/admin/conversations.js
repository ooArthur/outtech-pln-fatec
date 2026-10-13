const express = require('express');
const mongoose = require('mongoose');
const { SystemCapabilities } = require('@librechat/data-schemas');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { requireJwtAuth } = require('~/server/middleware');
const { recordAdminAudit } = require('~/server/services/AdminAuditLog');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { resolveTenantScope } = require('~/server/utils/tenantScope');
const { resolveRollingWindow } = require('~/server/utils/analyticsWindow');

const router = express.Router();

/** Resolve a human-friendly actor name from req.user. */
function actorNameFor(user) {
  return (user && (user.name || user.username || user.email)) || '';
}

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);
const requireReadConversations = requireCapability(SystemCapabilities.READ_CONVERSATIONS);

router.use(requireJwtAuth, requireAdminAccess, requireReadConversations);

/**
 * Resolve a message's display text. AI replies store their content as an array
 * of structured blocks (`content: [{ type: 'text', text }]`) and leave the flat
 * `text` field empty, so fall back to concatenating the text blocks.
 */
function resolveMessageText(m) {
  if (m.text && m.text.trim()) {
    return m.text;
  }
  if (Array.isArray(m.content)) {
    return m.content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n\n')
      .trim();
  }
  return '';
}

/** Limit a message's attachments to the safe admin shape (no filepath/secrets). */
function mapMessageAttachments(m) {
  if (!Array.isArray(m.attachments)) {
    return [];
  }
  return m.attachments
    .filter((a) => a && a.file_id)
    .map((a) => ({
      file_id: a.file_id,
      filename: a.filename || 'arquivo',
      type: a.type || 'application/octet-stream',
      width: a.width,
      height: a.height,
    }));
}

/** Stream a File's bytes to an admin. Authorized by the router's admin guard. */
async function streamAdminFile(req, res) {
  const { file_id } = req.params;
  const File = mongoose.models.File;
  // Tenant scoping: prevents an admin from streaming another tenant's file.
  // Conditional spread preserves single-tenant (undefined tenantId) behavior.
  const tenantId = req.user?.tenantId;
  const file = await File.findOne({ file_id, ...(tenantId && { tenantId }) }).lean();
  if (!file || !file.filepath) {
    return res.status(404).json({ message: 'File not found' });
  }
  const { getDownloadStream } = getStrategyFunctions(file.source);
  if (!getDownloadStream) {
    return res.status(501).json({ message: 'Download not supported for this storage source' });
  }
  const disposition = req.query.download === '1' ? 'attachment' : 'inline';
  const filename = file.filename || 'file';
  res.setHeader('Content-Type', file.type || 'application/octet-stream');
  res.setHeader(
    'Content-Disposition',
    `${disposition}; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
  );
  res.setHeader('Cache-Control', 'private, max-age=300');
  const stream = await getDownloadStream(req, file.storageKey || file.filepath);
  stream.on('error', (err) => {
    req.log?.error('[admin/conversations] file stream', err);
    if (!res.headersSent) {
      res.status(500).json({ message: 'Stream error' });
    } else {
      res.end();
    }
  });
  stream.pipe(res);
}

/** GET /api/admin/conversations/users/:userId — list a user's conversations. */
router.get('/users/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: 'Invalid userId' });
    }
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    const Conversation = mongoose.models.Conversation;
    const Transaction = mongoose.models.Transaction;
    // Tenant scoping: an admin only sees their own tenant's conversations.
    // Conditional spread => when tenantId is undefined (single-tenant deploy)
    // no filter is applied and the original behavior is preserved.
    const tenantId = req.user?.tenantId;
    const rows = await Conversation.find({ user: userId, ...(tenantId && { tenantId }) })
      .select('conversationId title createdAt updatedAt model endpoint isArchived tags')
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();

    // Tokens consumed per conversation, so an admin triaging an outlier can spot
    // the heavy conversation at a glance. Transactions store `user` as ObjectId
    // (conversations store it as a string), so convert for the match.
    const txRows = await Transaction.aggregate([
      {
        $match: {
          user: new mongoose.Types.ObjectId(userId),
          conversationId: { $ne: null },
          ...(tenantId && { tenantId }),
        },
      },
      { $group: { _id: '$conversationId', tokens: { $sum: { $abs: '$rawAmount' } } } },
    ]);
    const tokensByConv = new Map(txRows.map((r) => [r._id, r.tokens]));

    const conversations = rows
      .map((c) => ({
        conversationId: c.conversationId,
        title: c.title || 'Sem título',
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        model: c.model || null,
        endpoint: c.endpoint || null,
        isArchived: !!c.isArchived,
        tags: c.tags || [],
        totalTokens: tokensByConv.get(c.conversationId) || 0,
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens);
    await recordAdminAudit({
      action: 'conversations_listed',
      actorId: req.user.id,
      actorName: actorNameFor(req.user),
      targetPrincipalType: 'user',
      targetPrincipalId: userId,
      tenantId: req.user?.tenantId,
      metadata: { count: conversations.length },
    });
    res.json({ conversations });
  } catch (err) {
    req.log?.error('[admin/conversations] list', err);
    res.status(500).json({ message: 'Failed to fetch conversations' });
  }
});

/**
 * GET /api/admin/conversations/models/:model — list every conversation that used
 * a given model, across users, within the caller's tenant scope.
 *
 * Tenant scoping uses `resolveTenantScope` (not `req.user.tenantId` directly) so
 * the drill-down matches the "Uso por modelo" ranking it is opened from: a
 * tenant-pinned admin only ever sees their own tenant's chats (the query param
 * is ignored for them), while a global admin sees everything — or one company
 * when `?tenantId=` is supplied. Because a model is shared across tenants, each
 * row also carries its owner so the admin knows whose chat it is.
 */
router.get('/models/:model', async (req, res) => {
  try {
    const model = decodeURIComponent(req.params.model || '').trim();
    if (!model) {
      return res.status(400).json({ message: 'Invalid model' });
    }
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    const Conversation = mongoose.models.Conversation;
    const Transaction = mongoose.models.Transaction;
    const User = mongoose.models.User;
    // Tenant scoping: pinned admin -> own tenant wins (query param ignored);
    // global admin -> all tenants, or one via ?tenantId=. Conditional spread
    // preserves single-tenant (undefined tenantId) behavior.
    const tenantId = resolveTenantScope(req);

    // Analytics period window: the drill-down is opened from the "Uso por modelo"
    // ranking, which is scoped to a period. Without this filter the drill-down
    // showed the whole history regardless of the selected period. Janela rolante
    // compartilhada com `/overview` e `/users` — ver `resolveRollingWindow`.
    const { since } = resolveRollingWindow(req.query.period);

    const rows = await Conversation.find({
      model,
      updatedAt: { $gte: since },
      ...(tenantId && { tenantId }),
    })
      .select('conversationId title createdAt updatedAt model endpoint isArchived tags user')
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();

    // Tokens consumed per conversation, scoped to the same model + tenant.
    // Transaction.user is an ObjectId; Conversation.user is a string — only used
    // here to key the token map, so no cast is needed.
    //
    // This sum drives the ranking, so it carries the SAME period window as the
    // list above — otherwise the rows respect the period while the ordering
    // reflects each conversation's whole lifetime, and a long-running chat with
    // barely any spend inside the window is shown as the period's top consumer.
    //
    // The date field differs from the list's on purpose: a Transaction is an
    // immutable, write-once spend record, so `createdAt` is when the spend
    // actually happened. `Conversation` is filtered by `updatedAt` because there
    // the question is "was this chat active in the period", not "when was it
    // opened".
    //
    // Restricting to the conversations already returned also keeps the
    // aggregation from summing rows that cannot appear in the response.
    const listedIds = rows.map((c) => c.conversationId).filter(Boolean);
    const txRows = listedIds.length
      ? await Transaction.aggregate([
          {
            $match: {
              model,
              conversationId: { $in: listedIds },
              createdAt: { $gte: since },
              ...(tenantId && { tenantId }),
            },
          },
          { $group: { _id: '$conversationId', tokens: { $sum: { $abs: '$rawAmount' } } } },
        ])
      : [];
    const tokensByConv = new Map(txRows.map((r) => [r._id, r.tokens]));

    // Resolve owners in one query (no N+1). Conversation.user is a string id; the
    // owner read is tenant-scoped too so a global admin filtering by company
    // cannot surface a name from outside it.
    const ownerIds = [...new Set(rows.map((c) => c.user).filter(Boolean))];
    const owners = ownerIds.length
      ? await User.find(
          { _id: { $in: ownerIds }, ...(tenantId && { tenantId }) },
          'name email',
        ).lean()
      : [];
    const ownerById = new Map(owners.map((u) => [String(u._id), u]));

    const conversations = rows
      .map((c) => {
        const owner = ownerById.get(String(c.user));
        return {
          conversationId: c.conversationId,
          title: c.title || 'Sem título',
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
          model: c.model || null,
          endpoint: c.endpoint || null,
          isArchived: !!c.isArchived,
          tags: c.tags || [],
          totalTokens: tokensByConv.get(c.conversationId) || 0,
          owner: owner
            ? { id: String(c.user), name: owner.name || '', email: owner.email || '' }
            : null,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);
    await recordAdminAudit({
      action: 'conversations_listed',
      actorId: req.user.id,
      actorName: actorNameFor(req.user),
      targetPrincipalType: 'model',
      targetPrincipalId: model,
      tenantId: req.user?.tenantId,
      metadata: { count: conversations.length },
    });
    res.json({ conversations });
  } catch (err) {
    req.log?.error('[admin/conversations] list by model', err);
    res.status(500).json({ message: 'Failed to fetch conversations' });
  }
});

/** GET /api/admin/conversations/files/:file_id — stream a message attachment's bytes. */
router.get('/files/:file_id', async (req, res) => {
  try {
    await streamAdminFile(req, res);
  } catch (err) {
    req.log?.error('[admin/conversations] file', err);
    if (!res.headersSent) {
      res.status(500).json({ message: 'Failed to fetch file' });
    }
  }
});

/** GET /api/admin/conversations/:conversationId/messages — read one thread. */
router.get('/:conversationId/messages', async (req, res) => {
  try {
    const { conversationId } = req.params;
    const Conversation = mongoose.models.Conversation;
    const Message = mongoose.models.Message;
    // Tenant scoping: prevents reading another tenant's thread/messages.
    // Conditional spread preserves single-tenant (undefined tenantId) behavior.
    const tenantId = req.user?.tenantId;
    const convo = await Conversation.findOne({ conversationId, ...(tenantId && { tenantId }) })
      .select('conversationId title user')
      .lean();
    if (!convo) {
      return res.status(404).json({ message: 'Conversation not found' });
    }
    const rows = await Message.find({ conversationId, ...(tenantId && { tenantId }) })
      .select('messageId isCreatedByUser sender text content model createdAt attachments')
      .sort({ createdAt: 1 })
      .lean();
    const messages = rows.map((m) => ({
      messageId: m.messageId,
      isCreatedByUser: !!m.isCreatedByUser,
      sender: m.sender || (m.isCreatedByUser ? 'Usuário' : 'IA'),
      text: resolveMessageText(m),
      model: m.model || null,
      createdAt: m.createdAt,
      attachments: mapMessageAttachments(m),
    }));
    const audited = await recordAdminAudit({
      action: 'conversation_viewed',
      actorId: req.user.id,
      actorName: actorNameFor(req.user),
      targetPrincipalType: 'user',
      targetPrincipalId: String(convo.user),
      conversationId,
      tenantId: req.user?.tenantId,
      metadata: { messages: messages.length },
    });
    /* Falha fechado: o conteúdo só sai com a visualização gravada na trilha. */
    if (audited === false) {
      return res.status(503).json({ message: 'Audit trail unavailable' });
    }
    res.json({
      conversation: {
        conversationId: convo.conversationId,
        title: convo.title || 'Sem título',
        user: String(convo.user),
      },
      messages,
    });
  } catch (err) {
    req.log?.error('[admin/conversations] messages', err);
    res.status(500).json({ message: 'Failed to fetch messages' });
  }
});

module.exports = router;
module.exports.mapMessageAttachments = mapMessageAttachments;
module.exports.streamAdminFile = streamAdminFile;
