const { logger } = require('@librechat/data-schemas');
const { recordAdminAudit } = require('./AdminAuditLog');

/**
 * Destino das recomendações de revisão de preço (D12): Audit Log com escopo
 * GLOBAL + linha `[PricingReview]` no log.
 *
 * Escopo global de propósito — a entrada vai sem `tenantId`, então só o Admin
 * Global a vê (`listAdminAudit` filtra o admin de empresa pela própria empresa).
 * Preço é configuração da plataforma, não da empresa, e a mensagem cita nomes de
 * modelo de todas elas.
 *
 * Uma recomendação por modelo e problema a cada 24 h: a mesma incoerência
 * aparece em toda mensagem daquele modelo, e o Audit Log não pode virar ruído.
 * A deduplicação consulta o próprio Audit Log (sobrevive a reinício e à troca de
 * líder) e guarda um atalho em memória para não consultar a cada ocorrência.
 */

const ACTION = 'pricing_review';
const DEDUPE_MS = 24 * 60 * 60 * 1000;
const recent = new Map();

function getAuditModel() {
  return require('~/models/AdminAuditLog');
}

/**
 * @param {{ kind: string, model: string, detail: string, observed?: object, suggested?: object }} finding
 * @param {{ now?: Date }} [opts]
 * @returns {Promise<boolean>} `true` quando gravou
 */
async function recordPricingFinding(finding, { now = new Date() } = {}) {
  if (!finding?.kind || !finding?.model) {
    return false;
  }
  const key = `${finding.kind}:${finding.model}`;
  const last = recent.get(key);
  if (last && now.getTime() - last < DEDUPE_MS) {
    return false;
  }
  recent.set(key, now.getTime());

  try {
    const since = new Date(now.getTime() - DEDUPE_MS);
    const exists = await getAuditModel().exists({
      action: ACTION,
      capability: key,
      createdAt: { $gte: since },
    });
    if (exists) {
      return false;
    }
    await recordAdminAudit({
      action: ACTION,
      actorName: 'Sistema',
      capability: key,
      targetName: finding.model,
      metadata: {
        kind: finding.kind,
        detail: finding.detail,
        ...(finding.observed ? { observed: finding.observed } : {}),
        ...(finding.suggested ? { suggested: finding.suggested } : {}),
      },
      createdAt: now,
    });
    logger.warn(`[PricingReview] ${finding.detail}`);
    return true;
  } catch (err) {
    /* Recomendação é aviso, não requisito: falhar aqui não pode derrubar o
     * reconciliador. Libera o atalho para tentar de novo no próximo ciclo. */
    recent.delete(key);
    logger.warn('[PricingReview] falha ao registrar recomendação', err);
    return false;
  }
}

/** Só para testes. */
function _resetPricingReview() {
  recent.clear();
}

module.exports = { recordPricingFinding, _resetPricingReview, PRICING_REVIEW_ACTION: ACTION };
