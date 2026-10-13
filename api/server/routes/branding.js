const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { createAssetResourcePolicy } = require('@librechat/api');
/* Model de `~/db/models` (createModels), como o upstream faz com SharedLink/AclEntry.
 * Exportar um Model cru de `~/models` quebrava o automock (`jest.mock('~/models')`)
 * de todo teste que mocka os métodos. */
const { BrandingAsset } = require('~/db/models');

const router = express.Router();

/* Asset público por desenho (o `/api/config` o expõe antes do login) que o painel admin, em
 * outra origem, exibe na barra, no login e nas prévias de marca. */
const allowPanelEmbedding = createAssetResourcePolicy('cross-origin');

router.get('/asset/:key', allowPanelEmbedding, async (req, res) => {
  try {
    const asset = await BrandingAsset.findOne({ key: req.params.key }).lean();
    if (!asset) {
      return res.status(404).end();
    }
    res.set('Content-Type', asset.contentType);
    res.set('Cache-Control', 'public, max-age=300');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.set('Content-Disposition', 'inline');
    return res.status(200).send(Buffer.from(asset.data.buffer ?? asset.data));
  } catch (err) {
    logger.error('[branding] Error serving asset', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
