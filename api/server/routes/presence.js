const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { recordHeartbeat, getPresenceDeps } = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');

const router = express.Router();

/**
 * POST /api/presence — batida de presença.
 *
 * O usuário sai SEMPRE do JWT, nunca do corpo: aceitar `userId` do cliente
 * deixaria qualquer um inflar a contagem de outra empresa.
 *
 * Responde 204 mesmo em falha. É telemetria: nunca pode aparecer como erro para
 * quem está conversando.
 */
router.post('/', requireJwtAuth, async (req, res) => {
  res.status(204).end();

  try {
    const userId = (req.user?._id ?? req.user?.id ?? '').toString();
    if (!userId) {
      return;
    }
    await recordHeartbeat(getPresenceDeps(), {
      userId,
      tenantId: req.user?.tenantId ?? null,
      now: Date.now(),
    });
  } catch (error) {
    logger.debug('[presence] heartbeat descartado', error);
  }
});

module.exports = router;
