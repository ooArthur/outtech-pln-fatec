const { logger, getTenantId } = require('@librechat/data-schemas');
const {
  checkBalance,
  getBalanceConfig,
  resolveImagePrice,
  ensureBillingRates,
  isImageChargeEnabled,
} = require('@librechat/api');
const db = require('~/models');

/** Resposta à ferramenta quando o orçamento não cobre a imagem. O modelo repassa ao usuário. */
const INSUFFICIENT_BUDGET_MESSAGE =
  'Não foi possível gerar a imagem: o saldo do orçamento deste usuário não cobre o custo da ' +
  'geração. Informe ao usuário que o limite do orçamento foi atingido; não tente de novo.';

/**
 * Pré-checagem de saldo da geração de imagem (D8), comum às ferramentas de
 * imagem: mesma regra da mensagem — orçamento sincronizado, ilimitado passa —,
 * com o custo sendo o preço por imagem do catálogo × imagens pedidas. Sem preço
 * de catálogo, `fallbackPriceUsd` — o preço de segurança que o DÉBITO da
 * ferramenta usa, para a checagem não liberar o que o débito vai cobrar. Quem
 * debita por tokens (Gemini) não passa: aí basta haver saldo.
 *
 * As ferramentas chamam o provedor por fora do run do agente: a pré-checagem da
 * mensagem não as alcança, e sem isto quem estava sem saldo gerava imagem.
 *
 * A admissão é contra o saldo que nenhum pedido em andamento reserva — inclusive
 * a própria mensagem que chamou a ferramenta. Ela só admite: a reserva volta logo
 * em seguida, porque o custo da imagem é debitado assim que ela é gerada
 * (`recordImageCost`); presa, a reserva seguraria o crédito enquanto o processo
 * vivesse.
 *
 * Falha fechada: se a checagem não puder ser feita, não gera. Sem violação
 * registrada — faltar saldo não é abuso. `BUDGET_IMAGE_CHARGE=off` desliga.
 *
 * @param {{ req?: ServerRequest, model: string, images: number, fallbackPriceUsd?: number }} params
 * @returns {Promise<boolean>} `true` quando pode gerar
 */
async function precheckImageBudget({ req, model, images, fallbackPriceUsd }) {
  const balanceConfig = getBalanceConfig(req?.config);
  const userId = req?.user?.id;
  if (!balanceConfig?.enabled || !userId || !isImageChargeEnabled()) {
    return true;
  }
  await ensureBillingRates();
  const perImageUsd = resolveImagePrice(model) ?? fallbackPriceUsd;
  const perImageCredits = perImageUsd != null ? Math.max(1, Math.round(perImageUsd * 1e6)) : 1;
  try {
    const admission = await checkBalance(
      {
        req,
        res: {},
        txData: { user: userId, model, tokenType: 'prompt', amount: Math.max(1, images) },
      },
      {
        logViolation: async () => {},
        getMultiplier: () => perImageCredits,
        reserveBalance: db.reserveBalance,
        renewBalanceReservation: db.renewBalanceReservation,
        releaseBalanceReservation: db.releaseBalanceReservation,
        balanceConfig,
        syncBudget: db.createSyncBudget({
          userId,
          tenantId: getTenantId(),
          findBalance: db.findBalanceByUser,
          upsertBalance: db.upsertBalanceFields,
        }),
      },
    );
    await admission.release();
    return true;
  } catch (error) {
    const semSaldo = typeof error?.message === 'string' && error.message.includes('token_balance');
    if (semSaldo) {
      logger.info('[imageBudget] geração de imagem barrada pelo orçamento', { user: userId });
    } else {
      logger.warn('[imageBudget] pré-checagem de orçamento falhou; geração barrada', error);
    }
    return false;
  }
}

module.exports = { precheckImageBudget, INSUFFICIENT_BUDGET_MESSAGE };
