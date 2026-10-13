const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { logger, SystemCapabilities } = require('@librechat/data-schemas');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { requireAreaAllowed } = require('~/server/middleware/areaRestrictions');
const { requireJwtAuth } = require('~/server/middleware');
const { BrandingAsset } = require('~/db/models');

const ALLOWED = new Set(['image/png', 'image/jpeg', 'image/svg+xml', 'image/webp']);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024 } });

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);

router.use(requireJwtAuth, requireAdminAccess);

/* `requireAreaAllowed('branding')` ANTES do multer: sem isto o admin de empresa não
 * altera o texto da marca (bloqueado nos handlers de Config) mas trocaria o
 * LOGOTIPO da plataforma por aqui, que é o mesmo dano por outra porta. Barrar
 * antes do upload também evita gastar banda e memória com um arquivo que será
 * recusado. */
router.post('/asset', requireAreaAllowed('branding'), upload.single('file'), async (req, res) => {
  try {
    if (!req.file || !ALLOWED.has(req.file.mimetype)) {
      return res.status(400).json({ error: 'unsupported file type' });
    }
    const key = crypto.randomBytes(8).toString('hex');
    await BrandingAsset.findOneAndUpdate(
      { key },
      { key, contentType: req.file.mimetype, data: req.file.buffer },
      { upsert: true, new: true },
    );
    return res.status(200).json({ url: `/api/branding/asset/${key}` });
  } catch (err) {
    logger.error('[admin/branding] Error uploading asset', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
